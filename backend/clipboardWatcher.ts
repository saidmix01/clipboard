import { app, clipboard, ClipboardItem, nativeImage, powerMonitor } from 'electron';
import { fileURLToPath } from 'url';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { BackendDaemon } from './BackendDaemon';
import { SyncEngine } from './SyncEngine';

let lastText = '';
let lastImageHash = '';
let lastFileKey = '';
let clipboardWatcherInterval: NodeJS.Timeout | null = null;

function saveImageDirectly(
  image: Electron.NativeImage,
  hash: string
): void {
  try {
    const imagesDir = path.join(app.getPath('userData'), 'images');
    if (!fs.existsSync(imagesDir)) fs.mkdirSync(imagesDir, { recursive: true });
    const filename = `${Date.now()}-${hash.substring(0, 8)}.png`;
    const filePath = path.join(imagesDir, filename);
    fs.writeFileSync(filePath, image.toPNG());

    const backendDaemon = BackendDaemon.getInstance();
    const result = backendDaemon.saveClipboardItem(`[LOCAL_IMAGE]:${filePath}`, 'image');

    if (result) {
      SyncEngine.getInstance()
        .enqueueItem(result.id, 'CREATE')
        .catch((err) => console.error('[Watcher] Failed to enqueue image for sync:', err));
    }
  } catch (e) {
    console.error('[Watcher] Error saving image:', e);
  }
}

// Desde Electron 44 el portapapeles es asíncrono y sigue la API web (ClipboardItem).
// Los formatos propios de cada sistema se consultan con el tipo "osclipboard".
const rawFormat = (name: string) => `electron application/osclipboard;format="${name}"`;

async function hasRaw(name: string): Promise<boolean> {
  try {
    return await clipboard.has(rawFormat(name));
  } catch {
    return false;
  }
}

/** El formato CanIncludeInClipboardHistory lleva un DWORD: 0 = no guardar. */
async function isHistoryAllowed(item: Electron.ClipboardItem | undefined): Promise<boolean> {
  try {
    const type = rawFormat('CanIncludeInClipboardHistory');
    if (!item) return false;
    const data = await readBlob(item, type);
    return data.length >= 4 && data.readUInt32LE(0) !== 0;
  } catch {
    return false;
  }
}

/** Entradas ocultas o de gestores de contraseñas (SEC-10). */
async function isConcealed(item: Electron.ClipboardItem | undefined): Promise<boolean> {
  if (process.platform === 'win32') {
    if (await hasRaw('ExcludeClipboardContentFromMonitorProcessing')) return true;
    if (await hasRaw('CanIncludeInClipboardHistory')) return !(await isHistoryAllowed(item));
    return false;
  }
  if (process.platform === 'darwin') return hasRaw('org.nspasteboard.ConcealedType');
  return hasRaw('x-kde-passwordManagerHint');
}

async function readBlob(item: Electron.ClipboardItem, type: string): Promise<Buffer> {
  const blob = (await item.getType(type)) as Blob;
  return Buffer.from(await blob.arrayBuffer());
}

/** Primera ruta de archivo copiada (CF_HDROP / uri-list / NSFilenames), si hay. */
async function readCopiedFilePath(item: Electron.ClipboardItem): Promise<string | null> {
  if (!item.types.includes('text/uri-list')) return null;
  const list = (await readBlob(item, 'text/uri-list')).toString('utf8');
  for (const line of list.split(/[\r\n]+/)) {
    if (!line.startsWith('file://')) continue;
    try {
      const p = fileURLToPath(line.trim());
      if (path.isAbsolute(p) && fs.existsSync(p)) return p;
    } catch {}
  }
  return null;
}

/** Hash de los píxeles: no depende de cómo cada sistema vuelva a codificar el PNG. */
function pixelHash(image: Electron.NativeImage): string {
  return crypto.createHash('md5').update(image.toBitmap()).digest('hex');
}

const IMAGE_FILE_EXT = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.svg'];
let lastRawImageKey = '';
let tickRunning = false;

async function checkClipboard(): Promise<void> {
  const items = await clipboard.read();
  const item = items[0];
  if (!item) return;
  if (await isConcealed(item)) return;

  const backendDaemon = BackendDaemon.getInstance();
  const syncEngine = SyncEngine.getInstance();

  // 1. Archivos (prioridad: archivo -> imagen -> texto)
  const filePath = await readCopiedFilePath(item);
  if (filePath) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile()) {
        if (IMAGE_FILE_EXT.includes(path.extname(filePath).toLowerCase())) {
          // Leer el archivo solo cuando cambia, no en cada revisión
          const fileKey = `${filePath}|${stat.size}|${stat.mtimeMs}`;
          if (fileKey === lastFileKey) return;
          lastFileKey = fileKey;
          const fileContentHash = crypto.createHash('md5').update(fs.readFileSync(filePath)).digest('hex');
          if (fileContentHash !== lastImageHash) {
            lastImageHash = fileContentHash;
            const image = nativeImage.createFromPath(filePath);
            if (!image.isEmpty()) saveImageDirectly(image, fileContentHash);
          }
        }
        return;
      }
    } catch {}
  }

  // 2. Imágenes
  // Comparar una imagen exige leerla entera: si nadie usa el equipo y ya se
  // guardó la última, no repetirlo cada segundo.
  const imageType = ['image/png', 'image/jpeg'].find((t) => item.types.includes(t));
  if (imageType) {
    if (lastImageHash && powerMonitor.getSystemIdleTime() >= 60) return;
    const raw = await readBlob(item, imageType);
    const rawKey = crypto.createHash('md5').update(raw).digest('hex');
    if (rawKey === lastRawImageKey) return;
    lastRawImageKey = rawKey;
    const image = nativeImage.createFromBuffer(raw);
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

export function startClipboardWatcher(): void {
  if (clipboardWatcherInterval) return;

  clipboardWatcherInterval = setInterval(async () => {
    // Una revisión lenta no debe solaparse con la siguiente
    if (tickRunning) return;
    tickRunning = true;
    try {
      await checkClipboard();
    } catch (e) {
      console.error('[Watcher] Clipboard watcher error:', e);
    } finally {
      tickRunning = false;
    }
  }, 1000);
}

/** Copia texto sin que el vigilante lo vuelva a guardar. */
export async function writeTextToClipboard(text: string): Promise<void> {
  lastText = text;
  await clipboard.writeText(text);
}

/** Copia una imagen sin que el vigilante la vuelva a guardar. */
export async function writeImageToClipboard(image: Electron.NativeImage): Promise<void> {
  lastImageHash = pixelHash(image);
  lastRawImageKey = '';
  lastText = '';
  await clipboard.write([
    new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) }),
  ]);
}

export function setLastText(text: string): void {
  lastText = text;
}

export function setLastImageHash(hash: string): void {
  lastImageHash = hash;
}

export function stopClipboardWatcher(): void {
  if (clipboardWatcherInterval) {
    clearInterval(clipboardWatcherInterval);
    clipboardWatcherInterval = null;
  }
}
