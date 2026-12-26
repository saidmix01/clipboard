"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.setupAutoUpdater = setupAutoUpdater;
const electron_1 = require("electron");
function setupAutoUpdater(autoUpdater) {
    // En Microsoft Store las actualizaciones las entrega la tienda
    if (!electron_1.app.isPackaged || process.windowsStore)
        return;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => {
        console.log('[AutoUpdater] Checking for update...');
    });
    autoUpdater.on('update-available', (info) => {
        console.log('[AutoUpdater] Update available:', info?.version);
        if (electron_1.Notification.isSupported()) {
            new electron_1.Notification({
                title: 'CopyFy++',
                body: `Downloading update v${info?.version}...`,
            }).show();
        }
    });
    autoUpdater.on('update-not-available', () => {
        console.log('[AutoUpdater] No update available');
    });
    autoUpdater.on('download-progress', (progress) => {
        electron_1.BrowserWindow.getAllWindows().forEach((win) => {
            if (!win.isDestroyed()) {
                win.webContents.send('download-progress', progress?.percent || 0);
            }
        });
    });
    autoUpdater.on('update-downloaded', (info) => {
        console.log('[AutoUpdater] Update downloaded:', info?.version);
        electron_1.BrowserWindow.getAllWindows().forEach((win) => {
            if (!win.isDestroyed()) {
                win.webContents.send('update-downloaded', info);
            }
        });
    });
    autoUpdater.on('error', (err) => {
        console.error('[AutoUpdater] Error:', err?.message || err);
    });
    setTimeout(() => {
        autoUpdater.checkForUpdatesAndNotify().catch(() => { });
    }, 15000);
    setInterval(() => {
        autoUpdater.checkForUpdatesAndNotify().catch(() => { });
    }, 4 * 60 * 60 * 1000);
}
