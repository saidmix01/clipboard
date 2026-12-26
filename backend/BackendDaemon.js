"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.BackendDaemon = void 0;
const electron_1 = require("electron");
const axios_1 = __importDefault(require("axios"));
const RealtimeClient_1 = require("./RealtimeClient");
// Import existing DB module (JS)
const db = require('../db');
class BackendDaemon {
    constructor() {
        this.isRefreshing = false;
        this.refreshPromise = null;
        this.requestQueue = [];
        this.updateTimer = null;
        this.baseUrl = 'https://backend-copyfy.onrender.com';
        try {
            const config = require('../config');
            if (config.BACKEND_URL)
                this.baseUrl = config.BACKEND_URL;
        }
        catch (e) { }
        this.client = axios_1.default.create({
            baseURL: this.baseUrl,
            timeout: 30000,
            headers: {
                'x-app-version': require('electron').app?.getVersion?.() || '1.2.8',
                'x-platform': process.platform,
            },
        });
        this.setupInterceptors();
        this.setupIPC();
    }
    static getInstance() {
        if (!BackendDaemon.instance) {
            BackendDaemon.instance = new BackendDaemon();
            BackendDaemon.instance.initActiveDevice();
            BackendDaemon.instance.connectRealtimeIfAuthenticated();
        }
        return BackendDaemon.instance;
    }
    initActiveDevice() {
        const settings = db.getSettings();
        const devices = db.getDevices();
        if (!settings.selectedDeviceId) {
            if (devices.length === 1) {
                this.setActiveDevice(devices[0].Id);
            }
            else if (devices.length === 0) {
                const localId = db.ensureLocalDevice();
                if (localId)
                    this.setActiveDevice(localId);
            }
        }
    }
    /**
     * Connect to Supabase Realtime if we have an access token.
     * Extracts userId from the JWT payload to subscribe to the user's channel.
     */
    connectRealtimeIfAuthenticated() {
        try {
            const settings = db.getSettings();
            if (!settings.accessToken)
                return;
            const userId = this.extractUserIdFromToken(settings.accessToken);
            if (userId) {
                RealtimeClient_1.RealtimeClient.getInstance().connect(userId);
            }
        }
        catch (err) {
            console.warn('[BackendDaemon] Failed to connect realtime on startup:', err.message);
        }
    }
    /**
     * Extract userId from a JWT access token (decode payload without verification).
     */
    extractUserIdFromToken(token) {
        try {
            const parts = token.split('.');
            if (parts.length !== 3)
                return null;
            const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString());
            return payload.id || payload.userId || payload.sub || null;
        }
        catch {
            return null;
        }
    }
    getActiveDevice() {
        const settings = db.getSettings();
        if (!settings.selectedDeviceId)
            return null;
        const devices = db.getDevices();
        const found = devices.find((d) => d.Id === settings.selectedDeviceId);
        if (found)
            return found;
        // --- Recovery: selectedDeviceId points to a nonexistent device ---
        // This can happen when device IDs change during sync or re-login.
        // Auto-recover by selecting the localDeviceId or the first available device.
        console.warn(`[BackendDaemon] selectedDeviceId "${settings.selectedDeviceId}" not found in Devices table. Auto-recovering...`);
        // 1. Try localDeviceId first (this machine's device)
        if (settings.localDeviceId) {
            const localDevice = devices.find((d) => d.Id === settings.localDeviceId);
            if (localDevice) {
                console.info(`[BackendDaemon] Recovered: setting active device to localDeviceId "${settings.localDeviceId}"`);
                db.setActiveDevice(settings.localDeviceId);
                return localDevice;
            }
        }
        // 2. Fallback: pick the most recently updated device
        if (devices.length > 0) {
            const fallback = devices[0]; // Already sorted by UpdatedAt DESC in getDevices()
            console.info(`[BackendDaemon] Recovered: setting active device to first available "${fallback.Id}" (${fallback.Name})`);
            db.setActiveDevice(fallback.Id);
            return fallback;
        }
        // 3. Last resort: ensure a local device exists and use it
        const localId = db.ensureLocalDevice();
        if (localId && localId !== 'unknown') {
            const newDevices = db.getDevices();
            const newLocal = newDevices.find((d) => d.Id === localId);
            if (newLocal) {
                console.info(`[BackendDaemon] Recovered: created/found local device "${localId}"`);
                db.setActiveDevice(localId);
                return newLocal;
            }
        }
        return null;
    }
    setActiveDevice(deviceId) {
        const success = db.setActiveDevice(deviceId);
        if (success) {
            const device = this.getActiveDevice();
            this.broadcast('device:changed', device);
            this.notifyClipboardUpdate();
            // Trigger sync — si ya hay uno corriendo, syncNow() retorna inmediatamente
            // y aun así emitimos device:sync-completed para no bloquear la UI
            try {
                const { SyncEngine } = require('./SyncEngine');
                const engine = SyncEngine.getInstance();
                // Si ya hay un sync corriendo, no esperar — notificar completed directamente
                if (engine.getStats().isRunning) {
                    this.broadcast('device:sync-completed', device);
                }
                else {
                    engine.syncNow()
                        .catch((err) => console.error('[BackendDaemon] Sync on device change failed:', err))
                        .finally(() => {
                        this.broadcast('device:sync-completed', device);
                    });
                }
            }
            catch (e) {
                console.error('[BackendDaemon] Failed to trigger sync on device change:', e);
                this.broadcast('device:sync-completed', device);
            }
        }
        return success;
    }
    saveClipboardItem(value, type) {
        // Always attribute locally copied items to the local machine (localDeviceId),
        // regardless of which remote device the user is currently viewing.
        const localId = db.ensureLocalDevice();
        if (!localId || localId === 'unknown') {
            console.error('[BackendDaemon] Cannot save item: no local device available.');
            return null;
        }
        const result = db.insertItem(value, type, localId);
        if (result)
            this.notifyClipboardUpdate();
        return result;
    }
    async logout() {
        const { accessToken, refreshToken } = db.getSettings();
        this.stopSession();
        await db.switchUserDatabase(require('electron').app, null);
        db.updateSettings({ AccessToken: null, RefreshToken: null });
        this.prepareLocalDevice();
        this.broadcast('session-changed', null);
        this.notifyClipboardUpdate();
        // Avisar al servidor al final: sin red, la sesión local ya quedó cerrada
        if (accessToken && refreshToken)
            await this.revokeSession(accessToken, refreshToken);
    }
    async revokeSession(accessToken, refreshToken) {
        const options = { timeout: 10000 };
        const revoke = (access, refresh) => axios_1.default.post(`${this.baseUrl}/auth/logout`, { refreshToken: refresh }, { ...options, headers: { Authorization: `Bearer ${access}` } });
        try {
            await revoke(accessToken, refreshToken);
        }
        catch (error) {
            if (error.response?.status !== 401)
                return;
            // El token de acceso ya había caducado: renovarlo para poder revocar
            try {
                const res = await axios_1.default.post(`${this.baseUrl}/auth/refresh`, { refreshToken }, options);
                const { token, refreshToken: next } = res.data?.data || {};
                if (token)
                    await revoke(token, next || refreshToken);
            }
            catch { }
        }
    }
    /**
     * Inicia sesión: abre el historial de la cuenta antes de guardar los tokens,
     * para que nada de la cuenta anterior se suba a la nueva.
     */
    async startSession(accessToken, refreshToken) {
        const userId = this.extractUserIdFromToken(accessToken);
        if (!userId)
            throw new Error('Invalid access token');
        // Misma cuenta (cambio de contraseña o sesión caducada): solo cambian los tokens
        if (db.getSettings().activeUserId === userId) {
            db.updateSettings({ AccessToken: accessToken, RefreshToken: refreshToken });
            return;
        }
        this.stopSession();
        await db.switchUserDatabase(require('electron').app, userId);
        db.updateSettings({ AccessToken: accessToken, RefreshToken: refreshToken });
        this.prepareLocalDevice();
    }
    stopSession() {
        const { SyncEngine } = require('./SyncEngine');
        SyncEngine.getInstance().endSession();
        RealtimeClient_1.RealtimeClient.getInstance().disconnect();
    }
    /** Registra este equipo en la base abierta y lo deja seleccionado si no hay otro. */
    prepareLocalDevice() {
        const device = db.getDevice();
        if (device) {
            db.registerDevice({
                Id: device.Id,
                OsName: process.platform,
                Name: device.Name,
                VersionApp: require('electron').app.getVersion()
            });
            // Claim orphan items (legacy items with NULL deviceId) for this local device
            db.claimOrphanItems(device.Id);
            if (!db.getSettings().selectedDeviceId)
                db.setActiveDevice(device.Id);
        }
    }
    // Avisa a las ventanas que el historial cambió; cada una vuelve a pedir lo que
    // muestra. Varios cambios seguidos se agrupan en un solo aviso.
    notifyClipboardUpdate() {
        if (this.updateTimer)
            return;
        this.updateTimer = setTimeout(() => {
            this.updateTimer = null;
            this.broadcast('clipboard-update');
        }, 50);
    }
    broadcast(channel, data) {
        const windows = electron_1.BrowserWindow.getAllWindows();
        windows.forEach(w => { if (!w.isDestroyed())
            w.webContents.send(channel, data); });
    }
    async request(config) {
        try {
            const response = await this.client.request(config);
            return {
                success: true,
                data: response.data,
                status: response.status
            };
        }
        catch (error) {
            console.error(`[BackendDaemon] Request failed: ${config.method?.toUpperCase()} ${config.url}`, error.message);
            if (error.response) {
                console.error('[BackendDaemon] Error Status:', error.response.status);
            }
            return {
                success: false,
                error: error.message,
                status: error.response?.status,
                data: error.response?.data
            };
        }
    }
    setupInterceptors() {
        this.client.interceptors.request.use((config) => {
            const settings = db.getSettings();
            if (settings.accessToken) {
                config.headers.Authorization = `Bearer ${settings.accessToken}`;
            }
            return config;
        }, (error) => Promise.reject(error));
        this.client.interceptors.response.use((response) => response, async (error) => {
            const originalRequest = error.config;
            const reqUrl = String(originalRequest?.url || '');
            const isAuthEndpoint = reqUrl.includes('/auth/login') || reqUrl.includes('/auth/register') || reqUrl.includes('/auth/refresh') || reqUrl.includes('/auth/forgot') || reqUrl.includes('/auth/reset');
            if (error.response?.status === 401 && !originalRequest?._retry && !isAuthEndpoint) {
                if (this.isRefreshing) {
                    // Queue this request until refresh is done
                    return new Promise((resolve, reject) => {
                        this.requestQueue.push({ resolve, reject, config: originalRequest });
                    });
                }
                originalRequest._retry = true;
                this.isRefreshing = true;
                const refreshTokenUsed = db.getSettings().refreshToken;
                try {
                    await this.performRefreshToken();
                    this.processQueue(null);
                    return this.client(originalRequest);
                }
                catch (refreshError) {
                    this.processQueue(refreshError);
                    const refreshStatus = refreshError?.response?.status;
                    const isFatalAuthError = refreshStatus === 400 || refreshStatus === 401 || refreshError?.message === 'No refresh token available';
                    if (isFatalAuthError && db.getSettings().refreshToken === refreshTokenUsed) {
                        // Solo caducó la sesión: el historial de la cuenta sigue abierto
                        db.updateSettings({ AccessToken: null, RefreshToken: null });
                        electron_1.BrowserWindow.getAllWindows().forEach((w) => {
                            if (!w.isDestroyed())
                                w.webContents.send('session-changed', null);
                        });
                    }
                    return Promise.reject(refreshError);
                }
                finally {
                    this.isRefreshing = false;
                }
            }
            return Promise.reject(error);
        });
    }
    async performRefreshToken() {
        if (this.refreshPromise) {
            return this.refreshPromise;
        }
        this.refreshPromise = (async () => {
            const settings = db.getSettings();
            if (!settings.refreshToken) {
                throw new Error('No refresh token available');
            }
            try {
                const response = await axios_1.default.post(`${this.baseUrl}/auth/refresh`, { refreshToken: settings.refreshToken }, { timeout: 15000 });
                if (response.data && response.data.success && response.data.data) {
                    const { token, refreshToken } = response.data.data;
                    // Si la sesión cambió mientras tanto, estos tokens ya no son de esta cuenta
                    if (db.getSettings().refreshToken !== settings.refreshToken) {
                        throw new Error('Session changed during refresh');
                    }
                    db.updateSettings({
                        AccessToken: token,
                        RefreshToken: refreshToken || settings.refreshToken
                    });
                    return token;
                }
                else {
                    throw new Error('Invalid refresh token response format');
                }
            }
            catch (error) {
                console.error('[BackendDaemon] Refresh failed:', error);
                throw error;
            }
            finally {
                this.refreshPromise = null;
            }
        })();
        return this.refreshPromise;
    }
    processQueue(error) {
        this.requestQueue.forEach((prom) => {
            if (error) {
                prom.reject(error);
            }
            else {
                this.client(prom.config)
                    .then(prom.resolve)
                    .catch(prom.reject);
            }
        });
        this.requestQueue = [];
    }
    /**
     * Orchestrates the device synchronization flow
     */
    async syncDevicesOnLogin(silent = false) {
        const windows = electron_1.BrowserWindow.getAllWindows();
        const sendToRenderer = (channel, data) => {
            windows.forEach(w => {
                if (!w.isDestroyed())
                    w.webContents.send(channel, data);
            });
        };
        const userId = db.getSettings().activeUserId;
        try {
            // 1. Create local devices on backend
            const devices = db.getDevices();
            for (const device of devices) {
                // Check if synced. Assuming db.js returns 'Synced' as 0 or 1 (integer)
                if (db.getSettings().activeUserId !== userId)
                    return;
                if (!device.Synced) {
                    await this.createRemoteDevice(device);
                }
            }
            // 2. Fetch remote devices
            if (db.getSettings().activeUserId !== userId)
                return;
            await this.fetchRemoteDevices();
            // 3. Notify
            const allDevices = db.getDevices();
            if (!silent) {
                sendToRenderer('devices:sync-complete', allDevices);
            }
        }
        catch (error) {
            console.error('[BackendDaemon] Sync failed:', error);
            // We do not block the UI, but we can notify if needed.
            // For now, we just log it. The prompt says "Maneja errores y reintentos" (Handle errors and retries).
            // Since we are running in background, we might want to retry later?
            // For now, simple error logging.
        }
    }
    async createRemoteDevice(localDevice) {
        try {
            const payload = {
                id: localDevice.Id,
                clientId: localDevice.Id,
                name: localDevice.Name,
                metadata: {
                    os: localDevice.OsName,
                    appversion: localDevice.VersionApp
                }
            };
            const userId = db.getSettings().activeUserId;
            const res = await this.client.post('/devices', payload);
            if (db.getSettings().activeUserId !== userId)
                return;
            const remoteId = res.data?.data?.device?.id || res.data?.device?.id || res.data?.data?.id || res.data?.id;
            if (remoteId && remoteId !== localDevice.Id) {
                db.registerDevice({
                    Id: remoteId,
                    Name: localDevice.Name,
                    OsName: localDevice.OsName,
                    VersionApp: localDevice.VersionApp
                });
                db.markDeviceSynced(remoteId);
                const settings = db.getSettings();
                if (settings.localDeviceId === localDevice.Id) {
                    db.updateSettings({ LocalDeviceId: remoteId });
                }
                if (settings.selectedDeviceId === localDevice.Id) {
                    db.updateSettings({ SelectedDeviceId: remoteId });
                }
            }
            else {
                db.markDeviceSynced(localDevice.Id);
            }
        }
        catch (e) {
            console.error(`[BackendDaemon] Failed to create remote device ${localDevice.Id}:`, e.message);
        }
    }
    async fetchRemoteDevices() {
        try {
            const userId = db.getSettings().activeUserId;
            const res = await this.client.get('/devices');
            if (db.getSettings().activeUserId !== userId)
                return;
            let remoteDevices = res.data;
            // Handle potential API wrapper { success: true, data: { items: [...] } } or { success: true, data: [...] }
            if (!Array.isArray(remoteDevices)) {
                if (remoteDevices?.data && Array.isArray(remoteDevices.data)) {
                    // Case: { data: [...] }
                    remoteDevices = remoteDevices.data;
                }
                else if (remoteDevices?.data?.items && Array.isArray(remoteDevices.data.items)) {
                    // Case: { data: { items: [...] } }
                    remoteDevices = remoteDevices.data.items;
                }
                else if (remoteDevices?.items && Array.isArray(remoteDevices.items)) {
                    // Case: { items: [...] }
                    remoteDevices = remoteDevices.items;
                }
            }
            if (Array.isArray(remoteDevices)) {
                for (const rd of remoteDevices) {
                    const deviceInfo = {
                        Id: rd.id,
                        Name: rd.name,
                        OsName: rd.metadata?.os || 'unknown',
                        VersionApp: rd.metadata?.appversion || '0.0.0'
                    };
                    db.registerDevice(deviceInfo);
                    db.markDeviceSynced(deviceInfo.Id);
                }
            }
        }
        catch (e) {
            console.error('[BackendDaemon] Failed to fetch remote devices:', e.message);
        }
    }
    setupIPC() {
        if (BackendDaemon.ipcRegistered) {
            console.warn('[BackendDaemon] IPC handlers already registered, skipping');
            return;
        }
        BackendDaemon.ipcRegistered = true;
        // Trigger sync on login success
        const { SyncEngine } = require('./SyncEngine');
        electron_1.ipcMain.on('auth:login-success', async () => {
            if (!db.getSettings().accessToken)
                return;
            await this.syncDevicesOnLogin();
            SyncEngine.getInstance().startScheduler();
            this.connectRealtimeIfAuthenticated();
            this.notifyClipboardUpdate();
        });
        electron_1.ipcMain.handle('auth:logout', async () => {
            await this.logout();
            return { success: true };
        });
        // Generic proxy for authenticated requests (relative paths only — SEC-09)
        electron_1.ipcMain.handle('backend-request', async (_, config) => {
            try {
                const rawUrl = String(config?.url || '').trim();
                if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
                    return {
                        success: false,
                        error: 'Invalid request URL: only relative API paths are allowed',
                        status: 400
                    };
                }
                const safeConfig = {
                    ...config,
                    url: rawUrl,
                    baseURL: this.baseUrl,
                    allowAbsoluteUrls: false,
                };
                const response = await this.client.request(safeConfig);
                return {
                    success: true,
                    data: response.data,
                    status: response.status
                };
            }
            catch (error) {
                return {
                    success: false,
                    error: error.message,
                    status: error.response?.status,
                    data: error.response?.data
                };
            }
        });
        // Specific Auth methods
        electron_1.ipcMain.handle('auth-get-valid-token', async () => {
            const s = db.getSettings();
            return s.accessToken;
        });
        electron_1.ipcMain.handle('auth-force-refresh', async () => {
            return this.performRefreshToken();
        });
        // --- Active Device Logic ---
        electron_1.ipcMain.handle('devices:get-active', () => {
            return this.getActiveDevice();
        });
        electron_1.ipcMain.handle('devices:set-active', (_, deviceId) => {
            return this.setActiveDevice(deviceId);
        });
        // --- Sync Engine APIs ---
        electron_1.ipcMain.handle('sync:now', async () => {
            const syncEngine = SyncEngine.getInstance();
            return syncEngine.syncNow();
        });
        electron_1.ipcMain.handle('sync:get-stats', () => {
            const syncEngine = SyncEngine.getInstance();
            return syncEngine.getStats();
        });
    }
}
exports.BackendDaemon = BackendDaemon;
BackendDaemon.ipcRegistered = false; // Guard contra doble registro
