"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const { app, BrowserWindow, globalShortcut, ipcMain, screen, nativeImage, Notification, protocol, net, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const FormData = require('form-data');
const { pathToFileURL } = require('url');
const BackendDaemon_1 = require("./backend/BackendDaemon");
const SyncEngine_1 = require("./backend/SyncEngine");
const ipc_utils_1 = require("./backend/ipc-utils");
const clipboardWatcher_1 = require("./backend/clipboardWatcher");
const tray_1 = require("./backend/tray");
const updater_1 = require("./backend/updater");
const { autoUpdater } = require('electron-updater');
const db = require('./db');
// Debe declararse antes de que la app esté lista. corsEnabled permite que OCR
// copie la imagen a un canvas sin que el navegador la marque como "contaminada".
protocol.registerSchemesAsPrivileged([
    { scheme: 'local-image', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
]);
const { configureAutoLaunch } = require('./autolaunch');
const log = {
    info: (...args) => console.log('[MAIN]', ...args),
    error: (...args) => console.error('[MAIN]', ...args),
    warn: (...args) => console.warn('[MAIN]', ...args),
    debug: () => { }
};
let mainWindow;
let ocrWindow = null;
let codeWindow = null;
let settingsWindow = null;
let pendingCodeContent = null;
// Se conserva la referencia para que el recolector de basura no elimine el icono de la bandeja
let tray;
let isQuitting = false;
let rebuildTrayMenu = null;
// Set app name and ensure userData exists to avoid Lock file error (Error code: 3)
app.setName('CopyFy++');
if (process.platform === 'win32') {
    app.setAppUserModelId('SAIDMIX.CopyFy');
}
// 100 MB con una conexión lenta no caben en el límite normal de 30 s
const FILE_TRANSFER_TIMEOUT_MS = 15 * 60 * 1000;
const approvedUploadPaths = new Set();
const userDataPath = app.getPath('userData');
if (!fs.existsSync(userDataPath)) {
    try {
        fs.mkdirSync(userDataPath, { recursive: true });
    }
    catch (e) {
        log.error('Failed to create userData directory:', e);
    }
}
// Single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
    process.exit(0);
}
else {
    app.on('second-instance', (event, commandLine, workingDirectory) => {
        if (mainWindow) {
            if (mainWindow.isMinimized())
                mainWindow.restore();
            positionWindowAtCursor();
            if (!mainWindow.isVisible())
                mainWindow.show();
            mainWindow.focus();
        }
    });
}
// Detect if launched at startup (minimized to tray)
const startHidden = process.argv.includes('--hidden');
// normalizeForIPC importado desde ./backend/ipc-utils
// Helper: tell the windows that the history changed
function broadcastUpdate() {
    BackendDaemon_1.BackendDaemon.getInstance().notifyClipboardUpdate();
}
// Position window near mouse cursor, clamped within the display bounds
function positionWindowAtCursor() {
    if (!mainWindow)
        return;
    const cursorPoint = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPoint);
    const { x: wX, y: wY, width: wW, height: wH } = display.workArea;
    const [winWidth, winHeight] = mainWindow.getSize();
    // Center the window on the cursor, then clamp to stay within the display
    let x = cursorPoint.x - Math.round(winWidth / 2);
    let y = cursorPoint.y - Math.round(winHeight / 2);
    // Clamp to work area bounds
    if (x < wX)
        x = wX;
    if (y < wY)
        y = wY;
    if (x + winWidth > wX + wW)
        x = wX + wW - winWidth;
    if (y + winHeight > wY + wH)
        y = wY + wH - winHeight;
    mainWindow.setPosition(x, y);
}
// Window Creation
function createWindow() {
    const display = screen.getPrimaryDisplay();
    const screenWidth = display.workArea.width;
    const screenHeight = display.workArea.height;
    const windowWidth = 360;
    const windowHeight = 600;
    const finalX = Math.round((screenWidth - windowWidth) / 2);
    const finalY = Math.round((screenHeight - windowHeight) / 2);
    mainWindow = new BrowserWindow({
        width: windowWidth,
        height: windowHeight,
        x: finalX,
        y: finalY,
        frame: false,
        transparent: true,
        backgroundColor: '#00FFFFFF',
        alwaysOnTop: true,
        resizable: false,
        show: false,
        skipTaskbar: true,
        roundedCorners: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged
        }
    });
    const indexPath = app.isPackaged
        ? path.join(app.getAppPath(), 'frontend', 'dist', 'index.html')
        : 'http://127.0.0.1:5173';
    if (app.isPackaged) {
        mainWindow.loadFile(indexPath);
    }
    else {
        mainWindow.loadURL(indexPath);
    }
    mainWindow.on('close', (e) => {
        if (!isQuitting) {
            e.preventDefault();
            mainWindow?.hide();
        }
    });
    mainWindow.once('ready-to-show', () => {
        broadcastUpdate();
        // Show the window on startup unless user chose to start minimized
        // or the app was launched with --hidden (e.g., auto-launch at login)
        const settings = db.getSettings();
        if (!startHidden && !settings.startMinimized) {
            positionWindowAtCursor();
            mainWindow.show();
            mainWindow.focus();
        }
    });
}
let authWindow = null;
function createAuthWindow() {
    if (authWindow) {
        authWindow.focus();
        return;
    }
    if (mainWindow && mainWindow.isVisible())
        mainWindow.hide();
    const display = screen.getPrimaryDisplay();
    const width = 320;
    const height = 380;
    const x = Math.round((display.workArea.width - width) / 2);
    const y = Math.round((display.workArea.height - height) / 2);
    authWindow = new BrowserWindow({
        width,
        height,
        x,
        y,
        frame: false,
        transparent: true,
        backgroundColor: '#00FFFFFF',
        resizable: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged
        }
    });
    const indexPath = app.isPackaged
        ? path.join(app.getAppPath(), 'frontend', 'dist', 'index.html')
        : 'http://127.0.0.1:5173';
    if (app.isPackaged) {
        authWindow.loadFile(indexPath, { search: 'mode=auth' });
    }
    else {
        authWindow.loadURL(`${indexPath}?mode=auth`);
    }
    authWindow.on('closed', () => { authWindow = null; });
}
function createSettingsWindow() {
    if (settingsWindow) {
        settingsWindow.focus();
        return;
    }
    if (mainWindow && mainWindow.isVisible())
        mainWindow.hide();
    const display = screen.getPrimaryDisplay();
    const width = 520;
    const height = 640;
    const x = Math.round((display.workArea.width - width) / 2);
    const y = Math.round((display.workArea.height - height) / 2);
    settingsWindow = new BrowserWindow({
        width,
        height,
        x,
        y,
        title: 'CopyFy++ - Settings',
        frame: false,
        transparent: true,
        backgroundColor: '#00FFFFFF',
        resizable: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged
        },
        autoHideMenuBar: true
    });
    const indexPath = app.isPackaged
        ? path.join(app.getAppPath(), 'frontend', 'dist', 'index.html')
        : 'http://127.0.0.1:5173';
    if (app.isPackaged) {
        settingsWindow.loadFile(indexPath, { search: 'mode=settings' });
    }
    else {
        settingsWindow.loadURL(`${indexPath}?mode=settings`);
    }
    settingsWindow.on('closed', () => {
        settingsWindow = null;
    });
}
// Las rutas de Windows (C:\\Users\\...) no sobreviven dentro de una URL sin codificar:
// desde Electron 33 el navegador las descarta antes de llegar al manejador.
function toLocalImageUrl(value) {
    if (typeof value !== 'string' || !value.startsWith('local-image://'))
        return value;
    if (value.startsWith('local-image://file/'))
        return value;
    return 'local-image://file/' + encodeURIComponent(value.slice('local-image://'.length));
}
function createOCRWindow(imagePath) {
    imagePath = toLocalImageUrl(imagePath);
    if (ocrWindow) {
        ocrWindow.focus();
        ocrWindow.webContents.send('ocr-load-image', imagePath);
        return;
    }
    const display = screen.getPrimaryDisplay();
    const screenWidth = display.workArea.width;
    const screenHeight = display.workArea.height;
    const mainWidth = 400;
    const width = screenWidth - mainWidth;
    const height = screenHeight;
    const x = 0;
    const y = 0;
    ocrWindow = new BrowserWindow({
        width: width,
        height: height,
        x: x,
        y: y,
        title: 'OCR - Text Extraction',
        frame: false,
        transparent: true,
        backgroundColor: '#00FFFFFF',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged
        },
        autoHideMenuBar: true
    });
    const indexPath = app.isPackaged
        ? path.join(app.getAppPath(), 'frontend', 'dist', 'index.html')
        : 'http://127.0.0.1:5173';
    const url = `${indexPath}?mode=ocr&img=${encodeURIComponent(imagePath)}`;
    if (app.isPackaged) {
        ocrWindow.loadFile(indexPath, { search: `mode=ocr&img=${encodeURIComponent(imagePath)}` }).then(() => {
            ocrWindow.webContents.send('ocr-load-image', imagePath);
        });
    }
    else {
        ocrWindow.loadURL(url);
    }
    ocrWindow.on('closed', () => {
        ocrWindow = null;
    });
}
function createCodeWindow(codeContent) {
    pendingCodeContent = codeContent;
    if (codeWindow) {
        codeWindow.focus();
        codeWindow.webContents.send('code-load-content', codeContent);
        return;
    }
    const display = screen.getPrimaryDisplay();
    const screenWidth = display.workArea.width;
    const screenHeight = display.workArea.height;
    const mainWidth = 400;
    const width = screenWidth - mainWidth;
    const height = screenHeight;
    const x = 0;
    const y = 0;
    codeWindow = new BrowserWindow({
        width: width,
        height: height,
        x: x,
        y: y,
        title: 'Code Editor',
        frame: false,
        transparent: true,
        backgroundColor: '#00FFFFFF',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            devTools: !app.isPackaged
        },
        autoHideMenuBar: true,
        show: false
    });
    const indexPath = app.isPackaged
        ? path.join(app.getAppPath(), 'frontend', 'dist', 'index.html')
        : 'http://127.0.0.1:5173';
    const url = `${indexPath}?mode=code`;
    if (app.isPackaged) {
        codeWindow.loadFile(indexPath, { search: 'mode=code' }).then(() => {
        });
    }
    else {
        codeWindow.loadURL(url);
    }
    codeWindow.once('ready-to-show', () => {
        codeWindow.show();
    });
    codeWindow.on('closed', () => {
        codeWindow = null;
        pendingCodeContent = null;
    });
}
// Handshake listener
ipcMain.on('code-window-ready', (event) => {
    if (codeWindow && pendingCodeContent) {
        codeWindow.webContents.send('code-load-content', pendingCodeContent);
    }
});
ipcMain.on('app-ready', () => {
    log.info('[Main] Received app-ready signal from renderer');
    broadcastUpdate();
    // Sync devices on app startup if authenticated
    const settings = db.getSettings();
    if (settings && settings.accessToken) {
        log.info('[Main] User authenticated, triggering device sync on startup');
        BackendDaemon_1.BackendDaemon.getInstance().syncDevicesOnLogin(true).catch((e) => {
            log.error('[Main] Failed to sync devices on startup:', e);
        });
    }
});
// Clipboard watcher extracted to ./backend/clipboardWatcher.ts
// IPC Handlers
// File Management IPC
ipcMain.handle('list-files', async (_, params) => {
    const backend = BackendDaemon_1.BackendDaemon.getInstance();
    // Ensure we send deviceId instead of just forwarding raw params
    // If params has clientId, replace/add deviceId
    const queryParams = { ...params };
    // Get current device ID if not provided
    if (!queryParams.deviceId) {
        const settings = db.getSettings();
        if (settings.selectedDeviceId) {
            queryParams.deviceId = settings.selectedDeviceId;
        }
    }
    // Remove clientId if present to avoid confusion based on new requirement
    if (queryParams.clientId)
        delete queryParams.clientId;
    const res = await backend.request({
        url: '/api/files',
        method: 'GET',
        params: queryParams
    });
    // Return the whole response object so frontend can check success/data
    return res;
});
ipcMain.handle('select-file', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile']
    });
    if (canceled || filePaths.length === 0)
        return null;
    const resolved = path.resolve(filePaths[0]);
    approvedUploadPaths.add(resolved);
    return resolved;
});
ipcMain.handle('upload-file', async (_, filePath) => {
    try {
        const resolved = path.resolve(String(filePath || ''));
        if (!approvedUploadPaths.has(resolved)) {
            return { success: false, error: 'File path was not selected via file dialog' };
        }
        approvedUploadPaths.delete(resolved);
        if (!fs.existsSync(resolved))
            throw new Error('File not found');
        const backend = BackendDaemon_1.BackendDaemon.getInstance();
        const form = new FormData();
        form.append('file', fs.createReadStream(resolved));
        // Get selected device ID
        const deviceId = db.getSettings().selectedDeviceId;
        const res = await backend.request({
            url: '/api/files/upload',
            method: 'POST',
            data: form,
            timeout: FILE_TRANSFER_TIMEOUT_MS,
            headers: {
                ...form.getHeaders(),
                'x-device-id': deviceId
            }
        });
        return res;
    }
    catch (e) {
        return { success: false, error: e.message };
    }
});
ipcMain.handle('upload-avatar', async () => {
    try {
        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            title: 'Select avatar image',
            filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp'] }],
            properties: ['openFile']
        });
        if (canceled || !filePaths.length)
            return { success: false, canceled: true };
        const filePath = filePaths[0];
        const backend = BackendDaemon_1.BackendDaemon.getInstance();
        const form = new FormData();
        form.append('avatar', fs.createReadStream(filePath));
        const res = await backend.request({
            url: '/users/me/avatar',
            method: 'POST',
            data: form,
            timeout: FILE_TRANSFER_TIMEOUT_MS,
            headers: form.getHeaders()
        });
        return res;
    }
    catch (e) {
        return { success: false, error: e.message };
    }
});
ipcMain.handle('delete-file', async (_, fileId) => {
    const backend = BackendDaemon_1.BackendDaemon.getInstance();
    return await backend.request({
        url: `/api/files/${fileId}`,
        method: 'DELETE'
    });
});
ipcMain.handle('download-file', async (_, fileId, fileName) => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        defaultPath: fileName,
        title: 'Guardar archivo'
    });
    if (canceled || !filePath)
        return { canceled: true };
    const backend = BackendDaemon_1.BackendDaemon.getInstance();
    const res = await backend.request({
        url: `/api/files/${fileId}/download`,
        method: 'GET',
        timeout: FILE_TRANSFER_TIMEOUT_MS,
        responseType: 'arraybuffer'
    });
    if (res.success) {
        try {
            fs.writeFileSync(filePath, Buffer.from(res.data));
            return { success: true, filePath };
        }
        catch (e) {
            return { success: false, error: e.message };
        }
    }
    return res;
});
ipcMain.handle('get-clipboard-history', (_, { limit = 20, offset = 0, filter = {} } = {}) => {
    const settings = db.getSettings();
    if (settings.selectedDeviceId) {
        filter.deviceId = settings.selectedDeviceId;
    }
    let items = db.getItems(limit, offset, filter);
    // Safety fallback: if device filter at page 0 returns 0 items but DB has data, drop device filter
    if (items.length === 0 && offset === 0 && filter.deviceId) {
        const allItems = db.getItems(1, 0, {});
        if (allItems.length > 0) {
            log.warn(`[Main] get-clipboard-history: device filter "${filter.deviceId}" returned 0 items but DB has data. Dropping device filter.`);
            delete filter.deviceId;
            items = db.getItems(limit, offset, filter);
        }
    }
    return (0, ipc_utils_1.normalizeForIPC)(items);
});
ipcMain.handle('delete-history-item', (_, id) => {
    db.deleteItem(id);
    broadcastUpdate();
    return []; // Return empty or updated list? Frontend seems to expect list but usually re-fetches or uses broadcast
});
ipcMain.handle('clear-history', (_, opts) => {
    const keepFavorites = opts?.keepFavorites !== false;
    db.clearAll({ keepFavorites });
    broadcastUpdate();
    SyncEngine_1.SyncEngine.getInstance().clearRemote(keepFavorites);
    return [];
});
ipcMain.on('toggle-favorite', (_, { id, isFavorite }) => {
    db.setFavorite(id, isFavorite);
    broadcastUpdate();
});
ipcMain.on('copy-to-clipboard', (_, text) => {
    (0, clipboardWatcher_1.writeTextToClipboard)(text).catch((e) => log.error('[Main] copy-to-clipboard error:', e));
});
// Muestra una notificación indicando que el pegado automático no está disponible (fallback Linux)
function notifyLinuxPasteUnavailable() {
    const settings = db.getSettings();
    const lang = settings.language || 'en';
    let title = 'CopyFy';
    let body = '';
    if (lang.toLowerCase().startsWith('es')) {
        title = 'Pegado automático no disponible';
        body = 'Usa Ctrl+V o clic derecho -> Pegar para pegar el contenido copiado.';
    }
    else {
        title = 'Auto-paste not available';
        body = 'Use Ctrl+V or right click -> Paste to paste the copied content.';
    }
    if (Notification.isSupported()) {
        new Notification({ title, body }).show();
    }
}
ipcMain.on('paste-text', () => {
    const { execFile } = require('child_process');
    if (process.platform === 'win32') {
        // Hide popup first so focus returns to the target window before sending Ctrl+V (FUN-11)
        if (mainWindow && mainWindow.isVisible())
            mainWindow.hide();
        const pasteExe = path.join(__dirname, 'helpers', 'paste.exe');
        if (fs.existsSync(pasteExe)) {
            setTimeout(() => {
                execFile(pasteExe, (err) => {
                    if (err)
                        log.error('Paste error:', err);
                });
            }, 80);
        }
    }
    else if (process.platform === 'darwin') {
        // macOS: ocultar el popup para devolver el foco a la app anterior y enviar Cmd+V.
        // Requiere permiso de Accesibilidad (System Settings > Privacy & Security > Accessibility).
        if (mainWindow && mainWindow.isVisible())
            mainWindow.hide();
        setTimeout(() => {
            execFile('osascript', ['-e', 'tell application "System Events" to keystroke "v" using command down'], (err) => {
                if (err)
                    log.error('macOS auto-paste error (se requiere permiso de Accesibilidad):', err);
            });
        }, 120);
    }
    else if (process.platform === 'linux') {
        // Linux: intentar xdotool (X11). En Wayland o sin xdotool, mostrar notificación de fallback.
        if (mainWindow && mainWindow.isVisible())
            mainWindow.hide();
        setTimeout(() => {
            execFile('xdotool', ['key', '--clearmodifiers', 'ctrl+v'], (err) => {
                if (err)
                    notifyLinuxPasteUnavailable();
            });
        }, 120);
    }
});
// Copia un item completo por id: la lista solo tiene un fragmento del contenido
ipcMain.handle('copy-item', async (_, id) => {
    const item = db.getItem(id);
    if (!item || item.isDeleted || !item.value)
        return false;
    if (item.type === 'image')
        return copyImageToClipboard(item.value);
    await (0, clipboardWatcher_1.writeTextToClipboard)(item.value);
    return true;
});
async function copyImageToClipboard(dataUrl) {
    try {
        if (dataUrl.startsWith('[LOCAL_IMAGE]:')) {
            const p = dataUrl.replace('[LOCAL_IMAGE]:', '');
            if (fs.existsSync(p)) {
                const img = nativeImage.createFromPath(p);
                await (0, clipboardWatcher_1.writeImageToClipboard)(img);
                return true;
            }
        }
        else if (dataUrl.startsWith('data:image')) {
            // Handle base64 data URI images
            const img = nativeImage.createFromDataURL(dataUrl);
            if (!img.isEmpty()) {
                await (0, clipboardWatcher_1.writeImageToClipboard)(img);
                return true;
            }
        }
        return false;
    }
    catch (e) {
        log.error('[Main] copy-image error:', e);
        return false;
    }
}
ipcMain.handle('get-config', (_, key) => {
    const s = db.getSettings();
    if (key === 'session') {
        return s.accessToken ? JSON.stringify({ isAuthenticated: true }) : null;
    }
    if (key === 'darkMode')
        return s.isDarkMode ? 'true' : 'false';
    if (key === 'selectedDeviceId')
        return s.selectedDeviceId || null;
    return null;
});
ipcMain.handle('set-config', async (event, key, value) => {
    if (key === 'session') {
        const v = JSON.parse(value);
        await BackendDaemon_1.BackendDaemon.getInstance().startSession(v.token, v.refreshToken);
        if (rebuildTrayMenu)
            rebuildTrayMenu();
    }
    if (key === 'darkMode') {
        const nextDark = value === 'true';
        const currentDark = Boolean(db.getSettings()?.isDarkMode);
        if (nextDark === currentDark)
            return;
        db.updateSettings({ IsDarkMode: nextDark });
        if (rebuildTrayMenu)
            rebuildTrayMenu();
        // Notify only OTHER windows to prevent feedback loops (FUN-04)
        BrowserWindow.getAllWindows().forEach((win) => {
            if (!win.isDestroyed() && win.webContents.id !== event.sender.id) {
                win.webContents.send('theme-changed', nextDark);
            }
        });
    }
});
ipcMain.handle('remove-config', async (_, key) => {
    if (key === 'session') {
        await BackendDaemon_1.BackendDaemon.getInstance().logout();
        if (rebuildTrayMenu)
            rebuildTrayMenu();
    }
});
ipcMain.handle('get-app-version', () => app.getVersion());
ipcMain.handle('get-system-locale', () => app.getLocale());
ipcMain.handle('get-hostname', () => os.hostname());
// --- Native System Notifications ---
ipcMain.handle('show-notification', (_, opts) => {
    if (Notification.isSupported()) {
        const notif = new Notification({
            title: opts.title || 'CopyFy++',
            body: opts.body || '',
            icon: path.join(__dirname, 'frontend', 'media', '64x64.png')
        });
        notif.show();
    }
});
ipcMain.handle('hide-window', () => mainWindow && mainWindow.hide());
ipcMain.handle('close-window', () => {
    const win = BrowserWindow.getFocusedWindow();
    if (win && win !== mainWindow)
        win.close();
    else if (win === mainWindow)
        win.hide();
});
ipcMain.handle('get-preferences', () => {
    const s = db.getSettings();
    return {
        ...s,
        accessToken: undefined,
        refreshToken: undefined,
        isAuthenticated: Boolean(s.accessToken),
    };
});
ipcMain.handle('set-preferences', (_, prefs) => {
    const dbUpdate = {};
    if (prefs.isDarkMode !== undefined)
        dbUpdate.IsDarkMode = prefs.isDarkMode;
    if (prefs.language)
        dbUpdate.Language = prefs.language;
    if (prefs.globalShortcut)
        dbUpdate.GlobalShortcut = prefs.globalShortcut;
    if (prefs.startMinimized !== undefined)
        dbUpdate.StartMinimized = prefs.startMinimized;
    if (prefs.colorPrimary || prefs.colorSecondary || prefs.colorBg || prefs.colorSurface || prefs.colorText || prefs.fontSize) {
        const currentTheme = JSON.parse(db.getSettings().theme || '{}');
        if (prefs.colorPrimary)
            currentTheme.primary = prefs.colorPrimary;
        if (prefs.colorSecondary)
            currentTheme.secondary = prefs.colorSecondary;
        if (prefs.colorBg)
            currentTheme.bg = prefs.colorBg;
        if (prefs.colorSurface)
            currentTheme.surface = prefs.colorSurface;
        if (prefs.colorText)
            currentTheme.text = prefs.colorText;
        if (prefs.fontSize)
            currentTheme.fontSize = prefs.fontSize;
        dbUpdate.Theme = JSON.stringify(currentTheme);
    }
    const { accessToken, refreshToken, ...newSettings } = db.updateSettings(dbUpdate) || {};
    if (dbUpdate.GlobalShortcut) {
        ipcMain.emit('update-global-shortcut', null, dbUpdate.GlobalShortcut);
    }
    if (rebuildTrayMenu)
        rebuildTrayMenu();
    // Broadcast preference changes to all windows
    const broadcastData = {};
    if (prefs.colorPrimary)
        broadcastData.colorPrimary = prefs.colorPrimary;
    if (prefs.colorSecondary)
        broadcastData.colorSecondary = prefs.colorSecondary;
    if (prefs.colorBg)
        broadcastData.colorBg = prefs.colorBg;
    if (prefs.colorSurface)
        broadcastData.colorSurface = prefs.colorSurface;
    if (prefs.colorText)
        broadcastData.colorText = prefs.colorText;
    if (prefs.fontSize)
        broadcastData.fontSize = prefs.fontSize;
    if (prefs.language)
        broadcastData.language = prefs.language;
    if (Object.keys(broadcastData).length > 0) {
        BrowserWindow.getAllWindows().forEach((win) => {
            if (!win.isDestroyed()) {
                win.webContents.send('preferences-changed', broadcastData);
            }
        });
    }
    return newSettings;
});
ipcMain.handle('get-all-devices', () => {
    return db.getDevices();
});
ipcMain.handle('register-new-device', (_, name) => {
    const resId = db.registerDevice({
        Id: null,
        OsName: process.platform,
        Name: name,
        VersionApp: app.getVersion()
    });
    if (resId) {
        db.updateAllItemsDevice(resId);
        return { id: resId, name };
    }
    return null;
});
// App Lifecycle
app.whenReady().then(async () => {
    // Antivirus o copias de seguridad pueden tener el archivo ocupado: dejar decidir
    // al usuario en vez de cerrarse sin explicación.
    while (true) {
        try {
            await db.init(app);
            break;
        }
        catch (e) {
            log.error('Failed to open database:', e);
            const isEs = String(app.getLocale() || '').startsWith('es');
            const choice = dialog.showMessageBoxSync({
                type: 'error',
                title: 'CopyFy++',
                message: isEs ? 'No se pudo abrir el historial' : 'Could not open your history',
                detail: (isEs
                    ? 'Otro programa puede estar usando el archivo. Tus datos no se han modificado.'
                    : 'Another program may be using the file. Your data has not been changed.') + `\n\n${e?.message || e}`,
                buttons: isEs ? ['Reintentar', 'Salir'] : ['Retry', 'Quit'],
                defaultId: 0,
                cancelId: 1
            });
            if (choice === 1) {
                app.exit(1);
                return;
            }
        }
    }
    configureAutoLaunch();
    if (process.platform === 'darwin' && app.dock) {
        app.dock.hide();
    }
    BackendDaemon_1.BackendDaemon.getInstance().prepareLocalDevice();
    log.info('Backend Daemon Initialized');
    const syncEngine = SyncEngine_1.SyncEngine.getInstance();
    syncEngine.startScheduler();
    log.info('Sync Engine Initialized');
    // Block external navigation and new windows in all renderer WebContents (SEC-09)
    app.on('web-contents-created', (_event, contents) => {
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-navigate', (navEvent, navigationUrl) => {
            try {
                const parsed = new URL(navigationUrl);
                const isLocalDev = !app.isPackaged && parsed.hostname === '127.0.0.1' && parsed.port === '5173';
                const isFile = parsed.protocol === 'file:';
                if (!isLocalDev && !isFile) {
                    navEvent.preventDefault();
                }
            }
            catch {
                navEvent.preventDefault();
            }
        });
    });
    // Serve only files inside userData/images or userData/synced_images (SEC-09).
    // La URL es local-image://file/<ruta codificada con encodeURIComponent>.
    const allowedImageRoots = [
        path.resolve(app.getPath('userData'), 'images'),
        path.resolve(app.getPath('userData'), 'synced_images'),
    ];
    const isInside = (root, target) => {
        const rel = path.relative(root, target);
        return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    protocol.handle('local-image', (request) => {
        try {
            const rawPath = decodeURIComponent(request.url.replace(/^local-image:\/\/(file\/)?/i, ''));
            const resolved = path.resolve(rawPath);
            if (!allowedImageRoots.some((root) => isInside(root, resolved)) || !fs.existsSync(resolved)) {
                return new Response('', { status: 403 });
            }
            const realTarget = fs.realpathSync(resolved);
            const realAllowed = allowedImageRoots.some((root) => {
                if (!fs.existsSync(root))
                    return false;
                return isInside(fs.realpathSync(root), realTarget);
            });
            if (!realAllowed)
                return new Response('', { status: 403 });
            return net.fetch(pathToFileURL(realTarget).toString()).then((res) => {
                const headers = new Headers(res.headers);
                headers.set('Access-Control-Allow-Origin', '*');
                return new Response(res.body, { status: res.status, headers });
            });
        }
        catch {
            return new Response('', { status: 404 });
        }
    });
    createWindow();
    const traySetup = (0, tray_1.setupTray)({
        baseDir: __dirname,
        getMainWindow: () => mainWindow,
        positionWindowAtCursor,
        openAuthWindow: createAuthWindow,
        openSettingsWindow: createSettingsWindow,
        onQuit: () => { isQuitting = true; app.quit(); },
    });
    tray = traySetup.tray;
    rebuildTrayMenu = traySetup.rebuildTrayMenu;
    ipcMain.on('auth:login-success', () => {
        rebuildTrayMenu?.();
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('session-changed', 'logged-in');
        }
    });
    (0, clipboardWatcher_1.startClipboardWatcher)();
    const settings = db.getSettings();
    let currentShortcut = settings.globalShortcut || 'Alt+X';
    const registerShortcut = (accelerator) => {
        globalShortcut.unregisterAll();
        try {
            const ret = globalShortcut.register(accelerator, () => {
                if (mainWindow.isVisible())
                    mainWindow.hide();
                else {
                    positionWindowAtCursor();
                    mainWindow.show();
                    mainWindow.focus();
                }
            });
            return Boolean(ret);
        }
        catch (e) {
            log.error('Error registering shortcut', e);
            return false;
        }
    };
    registerShortcut(currentShortcut);
    ipcMain.on('update-global-shortcut', (_, newShortcut) => {
        if (registerShortcut(newShortcut)) {
            currentShortcut = newShortcut;
            db.updateSettings({ GlobalShortcut: newShortcut });
        }
        else {
            // Revert to previous shortcut if new one fails (FUN-11)
            registerShortcut(currentShortcut);
            if (Notification.isSupported()) {
                new Notification({
                    title: 'CopyFy++',
                    body: `Could not register shortcut "${newShortcut}". Reverted to "${currentShortcut}".`,
                }).show();
            }
        }
    });
    (0, updater_1.setupAutoUpdater)(autoUpdater);
});
app.on('window-all-closed', () => {
});
app.on('before-quit', () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    // Cleanup: Detener clipboard watcher
    (0, clipboardWatcher_1.stopClipboardWatcher)();
    if (!db.isOpen())
        return;
    // Cleanup: Detener SyncEngine
    const syncEngine = SyncEngine_1.SyncEngine.getInstance();
    syncEngine.destroy();
    // Flush any debounced DB writes before exiting
    try {
        db.flushPersist();
    }
    catch (e) {
        log.error('Failed to flush DB on quit:', e);
    }
    log.info('[Main] App cleanup completed');
});
ipcMain.on('open-code-item', (_, id) => {
    const item = db.getItem(id);
    if (item && item.type !== 'image')
        createCodeWindow(item.value || '');
});
ipcMain.on('open-ocr-window', (_, imagePath) => {
    if (imagePath.startsWith('[LOCAL_IMAGE]:')) {
        const p = imagePath.replace('[LOCAL_IMAGE]:', '');
        createOCRWindow(`local-image://${p}`);
        return;
    }
    if (imagePath.startsWith('local-image://')) {
        createOCRWindow(imagePath);
        return;
    }
    if (imagePath.startsWith('data:image')) {
        try {
            const match = imagePath.match(/^data:image\/([a-zA-Z0-9.+-]+);base64,(.*)$/);
            const ext = match && match[1] ? (match[1].includes('svg') ? 'svg' : match[1].split('+')[0].split('.').pop()) : 'png';
            const b64 = match && match[2] ? match[2] : imagePath.split(',')[1];
            if (b64) {
                const buf = Buffer.from(b64, 'base64');
                const imagesDir = path.join(app.getPath('userData'), 'images', 'tmp');
                if (!fs.existsSync(imagesDir))
                    fs.mkdirSync(imagesDir, { recursive: true });
                const filename = `view-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext || 'png'}`;
                const filePath = path.join(imagesDir, filename);
                fs.writeFileSync(filePath, buf);
                createOCRWindow(`local-image://${filePath}`);
                return;
            }
        }
        catch (e) {
            console.error('Failed to persist data URL image (OCR):', e);
        }
    }
    if ((/^[a-zA-Z]:\\/.test(imagePath) || imagePath.startsWith('/')) && fs.existsSync(imagePath)) {
        createOCRWindow(`local-image://${imagePath}`);
        return;
    }
    createOCRWindow(imagePath);
});
