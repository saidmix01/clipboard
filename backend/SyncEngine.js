"use strict";
/**
 * SyncEngine - Motor de sincronización bidireccional con la nube.
 * Se ejecuta cada hora automáticamente y puede invocarse manualmente.
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.SyncEngine = void 0;
const electron_1 = require("electron");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const ConflictResolver_1 = require("./ConflictResolver");
const NetworkMonitor_1 = require("./NetworkMonitor");
const BackendDaemon_1 = require("./BackendDaemon");
const db = require('../db');
const PUSH_CONCURRENCY = 5;
const MAX_RETRY_BACKOFF_MS = 60 * 60 * 1000; // 1 hour max backoff
class SessionChangedError extends Error {
    constructor() {
        super('Session changed during sync');
    }
}
class SyncEngine {
    constructor() {
        this.syncInterval = null;
        this.isRunning = false;
        // Cambia al entrar, salir o cambiar de cuenta: un ciclo iniciado con otra
        // sesión se descarta en vez de escribir en la base de la cuenta nueva.
        this.sessionEpoch = 0;
        this.retryState = new Map();
        this.stats = {
            lastSyncAt: null,
            itemsSynced: 0,
            itemsPending: 0,
            errors: 0,
            isRunning: false
        };
        this.conflictResolver = new ConflictResolver_1.ConflictResolver();
        this.networkMonitor = new NetworkMonitor_1.NetworkMonitor();
        this.backendDaemon = BackendDaemon_1.BackendDaemon.getInstance();
        this.setupNetworkMonitoring();
    }
    static getInstance() {
        if (!SyncEngine.instance) {
            SyncEngine.instance = new SyncEngine();
        }
        return SyncEngine.instance;
    }
    startScheduler() {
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
    stopScheduler() {
        if (this.syncInterval) {
            clearInterval(this.syncInterval);
            this.syncInterval = null;
        }
    }
    /** Detiene la sincronización y descarta lo que esté en curso (cambio de sesión). */
    endSession() {
        this.stopScheduler();
        this.sessionEpoch++;
        this.retryState.clear();
        this.isRunning = false;
        this.stats = { lastSyncAt: null, itemsSynced: 0, itemsPending: 0, errors: 0, isRunning: false };
        this.broadcastStats();
    }
    assertSession(epoch) {
        if (epoch !== this.sessionEpoch)
            throw new SessionChangedError();
    }
    /** Petición que falla si la sesión cambió mientras se esperaba la respuesta. */
    async request(config, epoch) {
        this.assertSession(epoch);
        const response = await this.backendDaemon.request(config);
        this.assertSession(epoch);
        return response;
    }
    /**
     * Borra el historial en el servidor con una sola petición. Si falla, los borrados
     * quedan pendientes y se envían uno a uno en el siguiente ciclo.
     */
    async clearRemote(keepFavorites) {
        if (!db.getSettings().accessToken)
            return;
        const epoch = this.sessionEpoch;
        const before = new Date().toISOString();
        try {
            // Primero los cambios de favoritos: el servidor decide qué conservar con ellos
            await this.pushLocalChanges(epoch, (item) => !item.isDeleted);
            if (db.getPendingItems().some((item) => !item.isDeleted))
                return;
            const response = await this.request({
                method: 'DELETE',
                url: '/clipboard',
                params: { keepFavorites }
            }, epoch);
            if (response.success)
                db.markDeletionsSynced(before);
        }
        catch (error) {
            if (!(error instanceof SessionChangedError)) {
                console.error('[SyncEngine] Clear remote history failed:', error.message);
            }
        }
        this.refreshPendingCount();
        this.broadcastStats();
    }
    async syncNow() {
        return this.performSync();
    }
    getStats() {
        return { ...this.stats };
    }
    /**
     * Recalculate itemsPending from the actual DB state.
     * Ensures the displayed count is always accurate.
     */
    refreshPendingCount() {
        try {
            this.stats.itemsPending = db.countPendingItems();
        }
        catch (e) {
            console.error('[SyncEngine] Error refreshing pending count:', e);
        }
    }
    async enqueueItem(itemId, operation) {
        this.refreshPendingCount();
        this.broadcastStats();
    }
    async performSync() {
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
        }
        catch (error) {
            if (error instanceof SessionChangedError)
                return this.stats;
            console.error('[SyncEngine] Sync cycle failed:', error.message || error);
            this.stats.errors++;
        }
        finally {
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
    async pushLocalChanges(epoch, include = () => true) {
        const now = Date.now();
        // Todo lo pendiente, sin importar qué dispositivo se esté viendo
        const pendingItems = db.getPendingItems()
            .filter((item) => {
            if (!include(item))
                return false;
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
            const results = await Promise.allSettled(batch.map((item) => this.pushSingleItem(item, epoch)));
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
                }
                else {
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
    async pushSingleItem(item, epoch) {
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
        const payload = {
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
                }
                else {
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
    async pullRemoteChanges(epoch) {
        const settings = db.getSettings();
        // Este equipo siempre, y además el que se esté viendo
        const deviceIds = [...new Set([settings.localDeviceId, settings.selectedDeviceId].filter(Boolean))];
        let success = deviceIds.length > 0;
        for (const deviceId of deviceIds) {
            if (!(await this.pullDeviceChanges(deviceId, epoch)))
                success = false;
        }
        return success;
    }
    async pullDeviceChanges(deviceId, epoch) {
        try {
            const lastSync = db.getDeviceLastSync(deviceId);
            const PAGE_SIZE = 500;
            let totalPulled = 0;
            let changesApplied = false;
            let cursorParam = lastSync && String(lastSync).includes('|') ? String(lastSync) : undefined;
            let sinceParam = !cursorParam && lastSync ? String(lastSync) : undefined;
            while (true) {
                const params = { deviceId, limit: PAGE_SIZE };
                if (cursorParam) {
                    params.cursor = cursorParam;
                }
                else if (sinceParam) {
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
                    if (await this.applyRemoteChange(remoteItem, epoch))
                        changesApplied = true;
                }
                totalPulled += remoteItems.length;
                const nextCursor = payloadData.nextCursor;
                const hasMore = Boolean(payloadData.hasMore);
                const serverTime = payloadData.serverTime;
                if (nextCursor) {
                    db.updateDeviceLastSync(deviceId, nextCursor);
                    cursorParam = nextCursor;
                    sinceParam = undefined;
                }
                else if (serverTime && !hasMore) {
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
        }
        catch (error) {
            if (error instanceof SessionChangedError)
                throw error;
            console.error('[SyncEngine] Error pulling remote changes:', error.message);
            return false;
        }
    }
    /** Aplica un item del servidor. Devuelve true si cambió algo visible. */
    async applyRemoteChange(remoteItem, epoch) {
        const localItem = db.getItem(remoteItem.id);
        if (remoteItem.deleted) {
            if (!localItem || (localItem.isDeleted && localItem.pending === 0))
                return false;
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
                if (version !== localItem.version)
                    db.setItemVersion(remoteItem.id, version);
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
            }
            else {
                try {
                    value = db.storeDataImage(remoteItem.id, value) || value;
                }
                catch (err) {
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
        }
        else {
            db.insertItem(mappedItem.value, mappedItem.type, mappedItem.deviceId, mappedItem);
        }
        return true;
    }
    // --- Error classification ---
    createSyncError(response) {
        const err = new Error(response.error || `Request failed with status ${response.status}`);
        err.status = response.status;
        return err;
    }
    // --- Helpers ---
    extractItemsFromResponse(data) {
        if (Array.isArray(data))
            return data;
        if (data.data && data.data.items && Array.isArray(data.data.items))
            return data.data.items;
        if (data.items && Array.isArray(data.items))
            return data.items;
        if (data.data && Array.isArray(data.data))
            return data.data;
        return [];
    }
    setupNetworkMonitoring() {
        this.networkMonitor.onStatusChange((online) => {
            if (online) {
                this.performSync().catch(console.error);
            }
            this.broadcastNetworkStatus(online);
        });
    }
    broadcastStats() {
        const windows = electron_1.BrowserWindow.getAllWindows();
        windows.forEach(w => {
            if (!w.isDestroyed())
                w.webContents.send('sync:stats', this.stats);
        });
    }
    broadcastNetworkStatus(online) {
        const windows = electron_1.BrowserWindow.getAllWindows();
        windows.forEach(w => {
            if (!w.isDestroyed())
                w.webContents.send('sync:network-status', { online });
        });
    }
    destroy() {
        this.stopScheduler();
        this.networkMonitor.destroy();
    }
}
exports.SyncEngine = SyncEngine;
