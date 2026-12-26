/**
 * SyncEngine - Motor de sincronización bidireccional con la nube.
 * Se ejecuta cada hora automáticamente y puede invocarse manualmente.
 */

import { BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { ConflictResolver } from './ConflictResolver';
import { NetworkMonitor } from './NetworkMonitor';
import { BackendDaemon } from './BackendDaemon';

const db = require('../db');

const PUSH_CONCURRENCY = 5;
const MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000; // 1 hour max backoff

export interface SyncStats {
  lastSyncAt: number | null;
  itemsSynced: number;
  itemsPending: number;
  errors: number;
  isRunning: boolean;
}

class SessionChangedError extends Error {
  constructor() {
    super('Session changed during sync');
  }
}

export class SyncEngine {
  private static instance: SyncEngine;
  private conflictResolver: ConflictResolver;
  private networkMonitor: NetworkMonitor;
  private backendDaemon: BackendDaemon;
  private syncInterval: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  // Cambia al entrar, salir o cambiar de cuenta: un ciclo iniciado con otra
  // sesión se descarta en vez de escribir en la base de la cuenta nueva.
  private sessionEpoch: number = 0;
  private retryState: Map<string, { attempts: number; nextRetryAt: number; lastError: string }> = new Map();
  private stats: SyncStats = {
    lastSyncAt: null,
    itemsSynced: 0,
    itemsPending: 0,
    errors: 0,
    isRunning: false
  };

  private constructor() {
    this.conflictResolver = new ConflictResolver();
    this.networkMonitor = new NetworkMonitor();
    this.backendDaemon = BackendDaemon.getInstance();
    this.setupNetworkMonitoring();
  }

  public static getInstance(): SyncEngine {
    if (!SyncEngine.instance) {
      SyncEngine.instance = new SyncEngine();
    }
    return SyncEngine.instance;
  }

  public startScheduler() {
    if (this.syncInterval) {
      return;
    }

    console.log('[SyncEngine] Starting sync scheduler (every 30s fallback)');
    
    // Refresh pending count from DB on startup
    this.refreshPendingCount();

    this.performSync().catch(err => {
      console.error('[SyncEngine] Initial sync failed:', err);
    });

    // 30-second polling as fallback when Supabase Realtime is unavailable.
    // When realtime IS connected, syncs are triggered instantly by RealtimeClient
    // and this interval acts only as a safety net.
    this.syncInterval = setInterval(() => {
      this.performSync().catch(err => {
        console.error('[SyncEngine] Scheduled sync failed:', err);
      });
    }, 30000);
  }

  public stopScheduler() {
    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }
  }

  /** Detiene la sincronización y descarta lo que esté en curso (cambio de sesión). */
  public endSession() {
    this.stopScheduler();
    this.sessionEpoch++;
    this.retryState.clear();
    this.isRunning = false;
    this.stats = { lastSyncAt: null, itemsSynced: 0, itemsPending: 0, errors: 0, isRunning: false };
    this.broadcastStats();
  }

  private assertSession(epoch: number): void {
    if (epoch !== this.sessionEpoch) throw new SessionChangedError();
  }

  /** Petición que falla si la sesión cambió mientras se esperaba la respuesta. */
  private async request(config: any, epoch: number): Promise<any> {
    this.assertSession(epoch);
    const response = await this.backendDaemon.request(config);
    this.assertSession(epoch);
    return response;
  }

  /**
   * Borra el historial en el servidor con una sola petición. Si falla, los borrados
   * quedan pendientes y se envían uno a uno en el siguiente ciclo.
   */
  public async clearRemote(keepFavorites: boolean): Promise<void> {
    if (!db.getSettings().accessToken) return;
    const epoch = this.sessionEpoch;
    const before = new Date().toISOString();
    try {
      // Primero los cambios de favoritos: el servidor decide qué conservar con ellos
      await this.pushLocalChanges(epoch, (item) => !item.isDeleted);
      if (db.getPendingItems().some((item: any) => !item.isDeleted)) return;
      const response = await this.request({
        method: 'DELETE',
        url: '/clipboard',
        params: { keepFavorites }
      }, epoch);
      if (response.success) db.markDeletionsSynced(before);
    } catch (error: any) {
      if (!(error instanceof SessionChangedError)) {
        console.error('[SyncEngine] Clear remote history failed:', error.message);
      }
    }
    this.refreshPendingCount();
    this.broadcastStats();
  }

  public async syncNow(): Promise<SyncStats> {
    return this.performSync();
  }

  public getStats(): SyncStats {
    return { ...this.stats };
  }

  /**
   * Recalculate itemsPending from the actual DB state.
   * Ensures the displayed count is always accurate.
   */
  private refreshPendingCount(): void {
    try {
      this.stats.itemsPending = db.countPendingItems();
    } catch (e) {
      console.error('[SyncEngine] Error refreshing pending count:', e);
    }
  }

  public async enqueueItem(itemId: string, operation: 'CREATE' | 'UPDATE' | 'DELETE'): Promise<void> {
    this.refreshPendingCount();
    this.broadcastStats();
  }

  private async performSync(): Promise<SyncStats> {
    if (this.isRunning) {
      return this.stats;
    }

    if (!this.networkMonitor.isOnline()) {
      return this.stats;
    }

    const settings = db.getSettings();
    if (!settings.accessToken) {
      return this.stats;
    }

    const epoch = this.sessionEpoch;
    this.isRunning = true;
    this.stats.isRunning = true;
    this.broadcastStats();

    try {
      await this.pushLocalChanges(epoch);
      this.refreshPendingCount();
      const pullSuccess = await this.pullRemoteChanges(epoch);

      if (pullSuccess) {
        this.stats.lastSyncAt = Date.now();
      }

    } catch (error: any) {
      if (error instanceof SessionChangedError) return this.stats;
      console.error('[SyncEngine] Sync cycle failed:', error.message || error);
      this.stats.errors++;
    } finally {
      if (epoch === this.sessionEpoch) {
        this.isRunning = false;
        this.stats.isRunning = false;
        this.broadcastStats();
      }
    }

    return this.stats;
  }

  /**
   * PUSH: Enviar cambios locales con Pending=1 a la nube.
   * Procesa en batches paralelos de PUSH_CONCURRENCY.
   */
  private async pushLocalChanges(epoch: number, include: (item: any) => boolean = () => true): Promise<void> {
    const now = Date.now();
    // Todo lo pendiente, sin importar qué dispositivo se esté viendo
    const pendingItems = db.getPendingItems()
      .filter((item: any) => {
        if (!include(item)) return false;
        const state = this.retryState.get(item.id);
        return !state || state.nextRetryAt <= now;
      });
    
    if (pendingItems.length === 0) {
        return;
    }

    console.log(`[SyncEngine] Pushing ${pendingItems.length} pending items (concurrency: ${PUSH_CONCURRENCY})`);

    let processed = 0;

    // Procesar en batches paralelos
    for (let i = 0; i < pendingItems.length; i += PUSH_CONCURRENCY) {
      const batch = pendingItems.slice(i, i + PUSH_CONCURRENCY);
      
      const results = await Promise.allSettled(
        batch.map((item: any) => this.pushSingleItem(item, epoch))
      );
      this.assertSession(epoch);

      for (let j = 0; j < results.length; j++) {
        const result = results[j];
        const item = batch[j];

        if (result.status === 'fulfilled') {
          this.retryState.delete(item.id);
          if (result.value === 'synced') {
            this.stats.itemsSynced++;
            processed++;
          }
          // 'skipped' means image not found — already marked synced inside pushSingleItem
        } else {
          const err = result.reason;
          const prev = this.retryState.get(item.id);
          const attempts = (prev?.attempts || 0) + 1;
          const backoffMs = Math.min(30000 * Math.pow(2, attempts - 1), MAX_RETRY_BACKOFF_MS);
          this.retryState.set(item.id, {
            attempts,
            nextRetryAt: Date.now() + backoffMs,
            lastError: err?.message || 'Sync error'
          });
          console.error(`[SyncEngine] Sync failed for ${item.id} (attempt ${attempts}, retry in ${Math.round(backoffMs / 1000)}s): ${err?.message}`);
          this.stats.errors++;
        }
      }
    }

    // Solo notificar al renderer si PULL trajo cambios visibles (no el PUSH)
    // El PUSH solo cambia Pending de 1→0, que no afecta la UI
  }

  /**
   * Envía un solo item a la nube. Retorna 'synced' | 'skipped'.
   */
  private async pushSingleItem(item: any, epoch: number): Promise<'synced' | 'skipped'> {
    if (!item.deviceId) {
        item.deviceId = db.getSettings().localDeviceId;
    }
    const pushedAt = item.updatedAt;

    // Si el item fue eliminado localmente, eliminarlo en el backend
    if (item.isDeleted) {
      const delResponse = await this.request({
        method: 'DELETE',
        url: `/clipboard/${item.id}`
      }, epoch);
      // 404 = ya no existe en el backend, considerar éxito
      if (delResponse.success || delResponse.status === 404) {
        db.markItemAsSynced(item.id, { pushedAt });
        return 'synced';
      }
      throw this.createSyncError(delResponse);
    }

    let valueToSend = item.value;

    // Convertir imágenes locales a Base64 (lectura async)
    if (item.type === 'image' && typeof item.value === 'string' && item.value.startsWith('[LOCAL_IMAGE]:')) {
        const localPath = item.value.replace('[LOCAL_IMAGE]:', '');
        if (!fs.existsSync(localPath)) {
            db.markItemAsSynced(item.id);
            return 'skipped';
        }
        const imageBuffer = await fs.promises.readFile(localPath);
        this.assertSession(epoch);
        const fileExt = path.extname(localPath).slice(1).toLowerCase() || 'png';
        const ext = fileExt === 'svg' ? 'svg+xml' : fileExt;
        valueToSend = `data:image/${ext};base64,${imageBuffer.toString('base64')}`;
    }

    const payload: any = {
      id: item.id,
      type: item.type,
      value: valueToSend,
      deviceId: item.deviceId,
      clientId: item.deviceId,
      createdAt: item.createdAt || new Date().toISOString(),
      updatedAt: item.updatedAt || new Date().toISOString(),
      favorite: item.favorite === 1 || item.favorite === true,
      baseVersion: item.version || 1
    };

    // PUT upsert (DAT-08 & SEC-02)
    const put = () => this.request({
      method: 'PUT',
      url: `/clipboard/${item.id}`,
      data: payload
    }, epoch);
    let putResponse = await put();

    if (putResponse.status === 409) {
      // Otro equipo lo cambió antes: gana la última edición
      const remoteItem = putResponse.data?.errors?.currentItem;
      if (remoteItem) {
        if (this.conflictResolver.localWins(item, remoteItem)) {
          payload.baseVersion = remoteItem.version || 1;
          putResponse = await put();
        } else {
          await this.applyRemoteChange(remoteItem, epoch);
          this.backendDaemon.notifyClipboardUpdate();
          return 'synced';
        }
      }
    }

    if (putResponse.success) {
      const saved = putResponse.data?.data?.item || {};
      db.markItemAsSynced(item.id, { version: saved.version, updatedAt: saved.updatedAt, pushedAt });
      return 'synced';
    }

    if (putResponse.status === 410) {
      // Item was deleted on server — apply tombstone locally without re-queuing
      db.deleteItemRemote(item.id, new Date().toISOString());
      this.backendDaemon.notifyClipboardUpdate();
      return 'synced';
    }

    throw this.createSyncError(putResponse);
  }

  /**
   * PULL: Recibir cambios remotos con paginación por cursor (DAT-02 / DAT-09).
   */
  private async pullRemoteChanges(epoch: number): Promise<boolean> {
    const settings = db.getSettings();
    // Este equipo siempre, y además el que se esté viendo
    const deviceIds = [...new Set([settings.localDeviceId, settings.selectedDeviceId].filter(Boolean))];
    let success = deviceIds.length > 0;
    for (const deviceId of deviceIds) {
      if (!(await this.pullDeviceChanges(deviceId, epoch))) success = false;
    }
    return success;
  }

  private async pullDeviceChanges(deviceId: string, epoch: number): Promise<boolean> {
    try {
      const lastSync = db.getDeviceLastSync(deviceId);
      const PAGE_SIZE = 500;
      let totalPulled = 0;
      let changesApplied = false;
      let cursorParam: string | undefined = lastSync && String(lastSync).includes('|') ? String(lastSync) : undefined;
      let sinceParam: string | undefined = !cursorParam && lastSync ? String(lastSync) : undefined;

      while (true) {
        const params: any = { deviceId, limit: PAGE_SIZE };
        if (cursorParam) {
          params.cursor = cursorParam;
        } else if (sinceParam) {
          params.since = sinceParam;
        }

        const response = await this.request({
          method: 'GET',
          url: '/clipboard',
          params
        }, epoch);

        if (!response.success) {
          console.warn('[SyncEngine] Failed to fetch remote changes:', response.error);
          return false;
        }

        const payloadData = response.data?.data || response.data || {};
        const remoteItems = this.extractItemsFromResponse(response.data);

        for (const remoteItem of remoteItems) {
          if (await this.applyRemoteChange(remoteItem, epoch)) changesApplied = true;
        }

        totalPulled += remoteItems.length;

        const nextCursor = payloadData.nextCursor;
        const hasMore = Boolean(payloadData.hasMore);
        const serverTime = payloadData.serverTime;

        if (nextCursor) {
          db.updateDeviceLastSync(deviceId, nextCursor);
          cursorParam = nextCursor;
          sinceParam = undefined;
        } else if (serverTime && !hasMore) {
          db.updateDeviceLastSync(deviceId, serverTime);
        }

        if (!hasMore || remoteItems.length === 0) {
          break;
        }
      }

      if (totalPulled > 0) {
        console.log(`[SyncEngine] Pulled ${totalPulled} remote items total`);
      }

      if (changesApplied) {
        this.backendDaemon.notifyClipboardUpdate();
      }

      return true;

    } catch (error: any) {
      if (error instanceof SessionChangedError) throw error;
      console.error('[SyncEngine] Error pulling remote changes:', error.message);
      return false;
    }
  }

  /** Aplica un item del servidor. Devuelve true si cambió algo visible. */
  private async applyRemoteChange(remoteItem: any, epoch: number): Promise<boolean> {
    const localItem = db.getItem(remoteItem.id);

    if (remoteItem.deleted) {
      if (!localItem || (localItem.isDeleted && localItem.pending === 0)) return false;
      db.deleteItemRemote(remoteItem.id, remoteItem.updatedAt);
      return true;
    }

    const version = remoteItem.version || 1;

    if (localItem) {
      const localTime = new Date(localItem.updatedAt).getTime();
      const remoteTime = new Date(remoteItem.updatedAt).getTime();
      // Misma versión = eco de nuestro propio envío; no debe pisar un cambio posterior
      const isEcho = localItem.pending === 1 && version === localItem.version;
      if (localItem.isDeleted || isEcho || remoteTime <= localTime) {
        // Lo local es igual o más nuevo: solo recordar la versión para el próximo envío
        if (version !== localItem.version) db.setItemVersion(remoteItem.id, version);
        return false;
      }
    }

    let value = remoteItem.value || '';

    // Imágenes remotas (Base64 → archivo local)
    if (remoteItem.type === 'image' && value.startsWith('data:image')) {
      const localPath = localItem?.type === 'image' && String(localItem.value).startsWith('[LOCAL_IMAGE]:')
        ? localItem.value.replace('[LOCAL_IMAGE]:', '')
        : null;
      // El contenido de una imagen no cambia: si ya está en disco se conserva
      if (localPath && fs.existsSync(localPath)) {
        value = localItem.value;
      } else {
        try {
          value = db.storeDataImage(remoteItem.id, value) || value;
        } catch (err: any) {
          console.error('[SyncEngine] Error saving remote image:', err.message);
        }
      }
    }
    this.assertSession(epoch);

    const mappedItem = {
      id: remoteItem.id,
      value,
      type: remoteItem.type,
      deviceId: remoteItem.deviceId || remoteItem.clientId,
      createdAt: remoteItem.createdAt,
      updatedAt: remoteItem.updatedAt,
      version,
      favorite: remoteItem.favorite || false
    };

    if (localItem) {
      db.updateItem(mappedItem);
      db.markItemAsSynced(mappedItem.id);
    } else {
      db.insertItem(mappedItem.value, mappedItem.type, mappedItem.deviceId, mappedItem);
    }
    return true;
  }

  // --- Error classification ---

  private createSyncError(response: any): Error & { status?: number } {
    const err: any = new Error(response.error || `Request failed with status ${response.status}`);
    err.status = response.status;
    return err;
  }

  // --- Helpers ---

  private extractItemsFromResponse(data: any): any[] {
    if (Array.isArray(data)) return data;
    if (data.data && data.data.items && Array.isArray(data.data.items)) return data.data.items;
    if (data.items && Array.isArray(data.items)) return data.items;
    if (data.data && Array.isArray(data.data)) return data.data;
    return [];
  }

  private setupNetworkMonitoring() {
    this.networkMonitor.onStatusChange((online) => {
      if (online) {
        this.performSync().catch(console.error);
      }
      this.broadcastNetworkStatus(online);
    });
  }

  private broadcastStats() {
    const windows = BrowserWindow.getAllWindows();
    windows.forEach(w => {
      if (!w.isDestroyed()) w.webContents.send('sync:stats', this.stats);
    });
  }

  private broadcastNetworkStatus(online: boolean) {
    const windows = BrowserWindow.getAllWindows();
    windows.forEach(w => {
      if (!w.isDestroyed()) w.webContents.send('sync:network-status', { online });
    });
  }

  public destroy() {
    this.stopScheduler();
    this.networkMonitor.destroy();
  }
}
