import { app, BrowserWindow, Notification } from 'electron';

export function setupAutoUpdater(autoUpdater: any): void {
  // En Microsoft Store las actualizaciones las entrega la tienda
  if (!app.isPackaged || process.windowsStore) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    console.log('[AutoUpdater] Checking for update...');
  });

  autoUpdater.on('update-available', (info: any) => {
    console.log('[AutoUpdater] Update available:', info?.version);
    if (Notification.isSupported()) {
      new Notification({
        title: 'CopyFy++',
        body: `Downloading update v${info?.version}...`,
      }).show();
    }
  });

  autoUpdater.on('update-not-available', () => {
    console.log('[AutoUpdater] No update available');
  });

  autoUpdater.on('download-progress', (progress: any) => {
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send('download-progress', progress?.percent || 0);
      }
    });
  });

  autoUpdater.on('update-downloaded', (info: any) => {
    console.log('[AutoUpdater] Update downloaded:', info?.version);
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win.isDestroyed()) {
        win.webContents.send('update-downloaded', info);
      }
    });
  });

  autoUpdater.on('error', (err: any) => {
    console.error('[AutoUpdater] Error:', err?.message || err);
  });

  setTimeout(() => {
    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  }, 15000);

  setInterval(() => {
    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  }, 4 * 60 * 60 * 1000);
}
