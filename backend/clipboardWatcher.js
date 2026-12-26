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
exports.startClipboardWatcher = startClipboardWatcher;
exports.writeTextToClipboard = writeTextToClipboard;
exports.writeImageToClipboard = writeImageToClipboard;
exports.setLastText = setLastText;
exports.setLastImageHash = setLastImageHash;
exports.stopClipboardWatcher = stopClipboardWatcher;
const electron_1 = require("electron");
const url_1 = require("url");
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const crypto = __importStar(require("crypto"));
const BackendDaemon_1 = require("./BackendDaemon");
const SyncEngine_1 = require("./SyncEngine");
let lastText = '';
let lastImageHash = '';
let lastFileKey = '';
let clipboardWatcherInterval = null;
function saveImageDirectly(image, hash) {
    try {
        const imagesDir = path.join(electron_1.app.getPath('userData'), 'images');
        if (!fs.existsSync(imagesDir))
            fs.mkdirSync(imagesDir, { recursive: true });
        const filename = `${Date.now()}-${hash.substring(0, 8)}.png`;
        const filePath = path.join(imagesDir, filename);
        fs.writeFileSync(filePath, image.toPNG());
        const backendDaemon = BackendDaemon_1.BackendDaemon.getInstance();
        const result = backendDaemon.saveClipboardItem(`[LOCAL_IMAGE]:${filePath}`, 'image');
        if (result) {
            SyncEngine_1.SyncEngine.getInstance()
                .enqueueItem(result.id, 'CREATE')
                .catch((err) => console.error('[Watcher] Failed to enqueue image for sync:', err));
        }
    }
    catch (e) {
        console.error('[Watcher] Error saving image:', e);
    }
}
// Desde Electron 44 el portapapeles es asíncrono y sigue la API web (ClipboardItem).
// Los formatos propios de cada sistema se consultan con el tipo "osclipboard".
const rawFormat = (name) => `electron application/osclipboard;format="${name}"`;
async function hasRaw(name) {
    try {
        return await electron_1.clipboard.has(rawFormat(name));
    }
    catch {
        return false;
    }
}
/** El formato CanIncludeInClipboardHistory lleva un DWORD: 0 = no guardar. */
async function isHistoryAllowed(item) {
    try {
        const type = rawFormat('CanIncludeInClipboardHistory');
        if (!item)
            return false;
        const data = await readBlob(item, type);
        return data.length >= 4 && data.readUInt32LE(0) !== 0;
    }
    catch {
        return false;
    }
}
/** Entradas ocultas o de gestores de contraseñas (SEC-10). */
async function isConcealed(item) {
    if (process.platform === 'win32') {
        if (await hasRaw('ExcludeClipboardContentFromMonitorProcessing'))
            return true;
        if (await hasRaw('CanIncludeInClipboardHistory'))
            return !(await isHistoryAllowed(item));
        return false;
    }
    if (process.platform === 'darwin')
        return hasRaw('org.nspasteboard.ConcealedType');
    return hasRaw('x-kde-passwordManagerHint');
}
async function readBlob(item, type) {
    const blob = (await item.getType(type));
    return Buffer.from(await blob.arrayBuffer());
}
/** Primera ruta de archivo copiada (CF_HDROP / uri-list / NSFilenames), si hay. */
async function readCopiedFilePath(item) {
    if (!item.types.includes('text/uri-list'))
        return null;
    const list = (await readBlob(item, 'text/uri-list')).toString('utf8');
    for (const line of list.split(/[\r\n]+/)) {
        if (!line.startsWith('file://'))
            continue;
        try {
            const p = (0, url_1.fileURLToPath)(line.trim());
            if (path.isAbsolute(p) && fs.existsSync(p))
                return p;
        }
        catch { }
    }
    return null;
}
/** Hash de los píxeles: no depende de cómo cada sistema vuelva a codificar el PNG. */
function pixelHash(image) {
    return crypto.createHash('md5').update(image.toBitmap()).digest('hex');
}
const IMAGE_FILE_EXT = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg'];
let lastRawImageKey = '';
let tickRunning = false;
async function checkClipboard() {
    const items = await electron_1.clipboard.read();
    const item = items[0];
    if (!item)
        return;
    if (await isConcealed(item))
        return;
    const backendDaemon = BackendDaemon_1.BackendDaemon.getInstance();
    const syncEngine = SyncEngine_1.SyncEngine.getInstance();
    // 1. Archivos (prioridad: archivo -> imagen -> texto)
    const filePath = await readCopiedFilePath(item);
    if (filePath) {
        try {
            const stat = fs.statSync(filePath);
            if (stat.isFile()) {
                if (IMAGE_FILE_EXT.includes(path.extname(filePath).toLowerCase())) {
                    // Leer el archivo solo cuando cambia, no en cada revisión
                    const fileKey = `${filePath}|${stat.size}|${stat.mtimeMs}`;
                    if (fileKey === lastFileKey)
                        return;
                    lastFileKey = fileKey;
                    const fileContentHash = crypto.createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
                    if (fileContentHash !== lastImageHash) {
                        lastImageHash = fileContentHash;
                        const image = electron_1.nativeImage.createFromPath(filePath);
                        if (!image.isEmpty())
                            saveImageDirectly(image, fileContentHash);
                    }
                }
                return;
            }
        }
        catch { }
    }
    // 2. Imágenes
    // Comparar una imagen exige leerla entera: si nadie usa el equipo y ya se
    // guardó la última, no repetirlo cada segundo.
    const imageType = ['image/png', 'image/jpeg'].find((t) => item.types.includes(t));
    if (imageType) {
        if (lastImageHash && electron_1.powerMonitor.getSystemIdleTime() >= 60)
            return;
        const raw = await readBlob(item, imageType);
        const rawKey = crypto.createHash('md5').update(raw).digest('hex');
        if (rawKey === lastRawImageKey)
            return;
        lastRawImageKey = rawKey;
        const image = electron_1.nativeImage.createFromBuffer(raw);
        if (!image.isEmpty()) {
            const hash = pixelHash(image);
            if (hash !== lastImageHash) {
                lastImageHash = hash;
                saveImageDirectly(image, hash);
            }
            return;
        }
    }
    // 3. Texto
    if (item.types.includes('text/plain')) {
        const text = (await readBlob(item, 'text/plain')).toString('utf8');
        if (text && text.trim() !== '' && text !== lastText) {
            lastText = text;
            const result = backendDaemon.saveClipboardItem(text, 'text');
            if (result) {
                syncEngine.enqueueItem(result.id, 'CREATE').catch((err) => {
                    console.error('[Watcher] Failed to enqueue item for sync:', err);
                });
            }
        }
    }
}
function startClipboardWatcher() {
    if (clipboardWatcherInterval)
        return;
    clipboardWatcherInterval = setInterval(async () => {
        // Una revisión lenta no debe solaparse con la siguiente
        if (tickRunning)
            return;
        tickRunning = true;
        try {
            await checkClipboard();
        }
        catch (e) {
            console.error('[Watcher] Clipboard watcher error:', e);
        }
        finally {
            tickRunning = false;
        }
    }, 1000);
}
/** Copia texto sin que el vigilante lo vuelva a guardar. */
async function writeTextToClipboard(text) {
    lastText = text;
    await electron_1.clipboard.writeText(text);
}
/** Copia una imagen sin que el vigilante la vuelva a guardar. */
async function writeImageToClipboard(image) {
    lastImageHash = pixelHash(image);
    lastRawImageKey = '';
    lastText = '';
    await electron_1.clipboard.write([
        new electron_1.ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) }),
    ]);
}
function setLastText(text) {
    lastText = text;
}
function setLastImageHash(hash) {
    lastImageHash = hash;
}
function stopClipboardWatcher() {
    if (clipboardWatcherInterval) {
        clearInterval(clipboardWatcherInterval);
        clipboardWatcherInterval = null;
    }
}
