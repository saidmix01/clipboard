import { BrowserWindow, Menu, Tray, nativeImage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { BackendDaemon } from './BackendDaemon';
import { SyncEngine } from './SyncEngine';

const db = require('../db');

export interface TrayCallbacks {
  baseDir: string;
  getMainWindow: () => BrowserWindow | null;
  positionWindowAtCursor: () => void;
  openAuthWindow: () => void;
  openSettingsWindow: () => void;
  onQuit: () => void;
}

export function setupTray(callbacks: TrayCallbacks): { tray: Tray | null; rebuildTrayMenu: () => void } {
  let iconName = '64x64.png';
  if (process.platform === 'darwin') iconName = 'iconTemplate.png';
  else if (process.platform === 'linux') iconName = '32x32.png';

  let iconPath = path.join(callbacks.baseDir, 'frontend', 'media', iconName);
  if (!fs.existsSync(iconPath)) {
    iconPath = path.join(callbacks.baseDir, 'frontend', 'media', '64x64.png');
  }

  if (!fs.existsSync(iconPath)) {
    return { tray: null, rebuildTrayMenu: () => {} };
  }

  let trayImage = nativeImage.createFromPath(iconPath);
  if (process.platform === 'darwin') {
    trayImage = trayImage.resize({ width: 18, height: 18 });
  } else if (process.platform === 'linux') {
    trayImage = trayImage.resize({ width: 22, height: 22 });
  }

  const tray = new Tray(trayImage);

  const rebuildTrayMenu = () => {
    const settings = db.getSettings();
    const isDark = settings.isDarkMode;
    const hasSession = Boolean(settings.accessToken);
    const lang = settings.language || 'en';
    const isEn = lang.startsWith('en');
    const mainWin = callbacks.getMainWindow();

    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: isEn ? 'Show CopyFy++' : 'Mostrar CopyFy++',
        click: () => {
          if (!mainWin) return;
          callbacks.positionWindowAtCursor();
          mainWin.show();
          mainWin.focus();
        },
      },
      { type: 'separator' },
      {
        label: isDark ? (isEn ? 'Light mode' : 'Modo claro') : isEn ? 'Dark mode' : 'Modo oscuro',
        click: () => {
          const newDark = !isDark;
          db.updateSettings({ IsDarkMode: newDark });
          if (mainWin && !mainWin.isDestroyed()) {
            mainWin.webContents.send('theme-changed', newDark);
          }
          rebuildTrayMenu();
        },
      },
      ...(hasSession
        ? [
            {
              label: isEn ? 'Log out' : 'Cerrar sesión',
              click: async () => {
                await BackendDaemon.getInstance().logout();
                rebuildTrayMenu();
              },
            },
          ]
        : [
            {
              label: isEn ? 'Log in' : 'Iniciar sesión',
              click: () => {
                mainWin?.hide();
                callbacks.openAuthWindow();
              },
            },
          ]),
      { type: 'separator' },
      {
        label: isEn ? 'Settings' : 'Configuración',
        click: () => {
          mainWin?.hide();
          callbacks.openSettingsWindow();
        },
      },
      {
        label: isEn ? 'Sync' : 'Sincronizar',
        click: () => {
          SyncEngine.getInstance().syncNow().catch(() => {});
        },
      },
      { type: 'separator' },
      {
        label: isEn ? 'Quit' : 'Salir',
        click: callbacks.onQuit,
      },
    ];

    tray.setContextMenu(Menu.buildFromTemplate(template));
  };

  rebuildTrayMenu();
  tray.setToolTip('CopyFy++');

  tray.on('click', () => {
    const mainWin = callbacks.getMainWindow();
    if (!mainWin) return;
    if (mainWin.isVisible()) {
      mainWin.hide();
    } else {
      callbacks.positionWindowAtCursor();
      mainWin.show();
      mainWin.focus();
    }
  });

  return { tray, rebuildTrayMenu };
}
