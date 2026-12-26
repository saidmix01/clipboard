"use strict";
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
exports.setupTray = setupTray;
const electron_1 = require("electron");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const BackendDaemon_1 = require("./BackendDaemon");
const SyncEngine_1 = require("./SyncEngine");
const db = require('../db');
function setupTray(callbacks) {
    let iconName = '64x64.png';
    if (process.platform === 'darwin')
        iconName = 'iconTemplate.png';
    else if (process.platform === 'linux')
        iconName = '32x32.png';
    let iconPath = path.join(callbacks.baseDir, 'frontend', 'media', iconName);
    if (!fs.existsSync(iconPath)) {
        iconPath = path.join(callbacks.baseDir, 'frontend', 'media', '64x64.png');
    }
    if (!fs.existsSync(iconPath)) {
        return { tray: null, rebuildTrayMenu: () => { } };
    }
    let trayImage = electron_1.nativeImage.createFromPath(iconPath);
    if (process.platform === 'darwin') {
        trayImage = trayImage.resize({ width: 18, height: 18 });
    }
    else if (process.platform === 'linux') {
        trayImage = trayImage.resize({ width: 22, height: 22 });
    }
    const tray = new electron_1.Tray(trayImage);
    const rebuildTrayMenu = () => {
        const settings = db.getSettings();
        const isDark = settings.isDarkMode;
        const hasSession = Boolean(settings.accessToken);
        const lang = settings.language || 'en';
        const isEn = lang.startsWith('en');
        const mainWin = callbacks.getMainWindow();
        const template = [
            {
                label: isEn ? 'Show CopyFy++' : 'Mostrar CopyFy++',
                click: () => {
                    if (!mainWin)
                        return;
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
                            await BackendDaemon_1.BackendDaemon.getInstance().logout();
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
                    SyncEngine_1.SyncEngine.getInstance().syncNow().catch(() => { });
                },
            },
            { type: 'separator' },
            {
                label: isEn ? 'Quit' : 'Salir',
                click: callbacks.onQuit,
            },
        ];
        tray.setContextMenu(electron_1.Menu.buildFromTemplate(template));
    };
    rebuildTrayMenu();
    tray.setToolTip('CopyFy++');
    tray.on('click', () => {
        const mainWin = callbacks.getMainWindow();
        if (!mainWin)
            return;
        if (mainWin.isVisible()) {
            mainWin.hide();
        }
        else {
            callbacks.positionWindowAtCursor();
            mainWin.show();
            mainWin.focus();
        }
    });
    return { tray, rebuildTrayMenu };
}
