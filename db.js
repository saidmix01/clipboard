const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const os = require('os')
const initSqlJs = require('sql.js')
const settingsStore = require('./settings-store')

let SQL = null
let db = null
let dbFilePath = null
let persistTimer = null
let settingsCache = null
let dirty = false
let lastPersistMs = 0
let lastBackupAt = 0
let userDataDir = null

const PREVIEW_CHARS = 300
const BACKUP_INTERVAL_MS = 10 * 60 * 1000

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {}
  }
}

function readFileWithRetry(filePath, maxRetries = 5, delayMs = 150) {
  let lastErr = null
  for (let i = 0; i < maxRetries; i++) {
    try {
      return fs.readFileSync(filePath)
    } catch (err) {
      lastErr = err
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        sleepSync(delayMs * (i + 1))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

let currentUserId = null

function getDbFilename(userId) {
  if (userId && typeof userId === 'string' && /^[a-zA-Z0-9_-]+$/.test(userId)) {
    return `copyfy-${userId}.sqlite`
  }
  return 'copyfy-v2.sqlite'
}

async function loadSqlJs(app) {
  if (SQL) return
  const isPackaged = app.isPackaged
  const locateFile = (file) => {
    try {
      if (isPackaged) {
        const unpacked = path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'sql.js', 'dist', file)
        if (fs.existsSync(unpacked)) return unpacked
      }
      return require.resolve('sql.js/dist/' + file)
    } catch {
      return path.join(__dirname, 'node_modules', 'sql.js', 'dist', file)
    }
  }
  SQL = await initSqlJs({ locateFile })
}

/**
 * Arranque: carga ajustes y sesión, y abre la base del usuario activo
 * (o la anónima si no hay sesión).
 */
async function init(app) {
  userDataDir = app.getPath('userData')
  await loadSqlJs(app)
  if (!settingsStore.load(userDataDir)) {
    migrateFromSingleDatabase()
  }
  openUserDatabase(settingsStore.get().activeUserId)
}

function openUserDatabase(userId) {
  const nextPath = path.join(userDataDir, getDbFilename(userId))
  const previous = { db, dbFilePath, currentUserId }
  db = null
  dbFilePath = nextPath
  currentUserId = userId || null
  settingsCache = null
  try {
    openDatabaseFile()
  } catch (e) {
    // Si la base nueva no se puede leer, seguir con la que estaba abierta
    db = previous.db
    dbFilePath = previous.dbFilePath
    currentUserId = previous.currentUserId
    settingsCache = null
    throw e
  }
  if (previous.db) {
    try { previous.db.close() } catch (_) {}
  }
  lastBackupAt = 0
}

function openDatabaseFile() {
  const dbExists = fs.existsSync(dbFilePath)
  const bakPath = `${dbFilePath}.bak`

  if (dbExists) {
    let filebuffer
    try {
      filebuffer = readFileWithRetry(dbFilePath)
    } catch (readErr) {
      console.error('Failed to read existing DB without corruption:', readErr)
      throw readErr
    }

    try {
      db = new SQL.Database(filebuffer)
      // Reescribir el archivo solo si la preparación cambió algo
      const before = changeStamp()
      createTables()
      migrateData()
      if (changeStamp() !== before) persist()
      return
    } catch (parseErr) {
      console.error('DB format/init error, preserving corrupted file:', parseErr)
      const corruptedPath = `${dbFilePath}.corrupted.${Date.now()}`
      try {
        fs.renameSync(dbFilePath, corruptedPath)
        console.warn('Corrupted DB moved to:', corruptedPath)
      } catch (renameErr) {
        console.error('Failed to move corrupted DB aside, aborting:', renameErr)
        throw parseErr
      }

      if (fs.existsSync(bakPath)) {
        try {
          const bakBuffer = readFileWithRetry(bakPath)
          db = new SQL.Database(bakBuffer)
          createTables()
          migrateData()
          persist()
          console.warn('Recovered DB from backup:', bakPath)
          return
        } catch (bakErr) {
          console.error('Backup DB recovery also failed:', bakErr)
        }
      }
    }
  }

  db = new SQL.Database()
  createTables()
  persist()
}

function changeStamp() {
  const total = db.exec('SELECT total_changes()')[0].values[0][0]
  const schema = db.exec('PRAGMA schema_version')[0].values[0][0]
  return `${schema}:${total}`
}

// --- Paso de una sola base (<= 1.2.8) a una base por usuario ---

function userIdFromToken(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'))
    const id = payload.sub || payload.userId || payload.id
    return typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) ? id : null
  } catch {
    return null
  }
}

function readRows(database, sql) {
  const rows = []
  const stmt = database.prepare(sql)
  while (stmt.step()) rows.push(stmt.getAsObject())
  stmt.free()
  return rows
}

/**
 * Primera ejecución con ajustes separados: toma sesión y preferencias de
 * copyfy-v2.sqlite y, si había una cuenta abierta, le entrega ese historial.
 * El archivo original se conserva renombrado; no se borra nada.
 */
function migrateFromSingleDatabase() {
  const v2Path = path.join(userDataDir, getDbFilename(null))
  if (!fs.existsSync(v2Path)) return

  let row = null
  let old = null
  let sourcePath = null
  for (const candidate of [v2Path, `${v2Path}.bak`]) {
    if (!fs.existsSync(candidate)) continue
    const buffer = readFileWithRetry(candidate)
    try {
      old = new SQL.Database(buffer)
      row = readRows(old, 'SELECT * FROM AppSettings LIMIT 1')[0] || null
      sourcePath = candidate
      break
    } catch (e) {
      console.error('[DB] No se pudo leer', path.basename(candidate), e.message)
      try { old?.close() } catch (_) {}
      old = null
    }
  }
  if (!old) return

  try {
    const prefs = row ? normalizeSettings(row) : {}
    const accessToken = settingsStore.decryptToken(prefs.accessToken)
    const refreshToken = settingsStore.decryptToken(prefs.refreshToken)
    const userId = accessToken ? userIdFromToken(accessToken) : null

    if (userId) {
      const userPath = path.join(userDataDir, getDbFilename(userId))
      if (fs.existsSync(userPath)) {
        mergeIntoDatabase(old, userPath)
      } else {
        fs.copyFileSync(sourcePath, userPath)
      }
    }

    settingsStore.set({
      activeUserId: userId,
      accessToken: userId ? accessToken : null,
      refreshToken: userId ? refreshToken : null,
      isDarkMode: prefs.isDarkMode,
      theme: prefs.theme || undefined,
      language: prefs.language || undefined,
      uiScale: prefs.uiScale || undefined,
      globalShortcut: prefs.globalShortcut || undefined,
      startMinimized: prefs.startMinimized,
    })

    if (userId) {
      fs.renameSync(v2Path, `${v2Path}.antes-de-separar`)
      fs.rmSync(`${v2Path}.bak`, { force: true })
    }
  } finally {
    old.close()
  }
}

/** Agrega a la base del usuario los items que solo existían en la base única. */
function mergeIntoDatabase(source, targetPath) {
  const target = new SQL.Database(readFileWithRetry(targetPath))
  try {
    const localOf = (d) => readRows(d, 'SELECT * FROM AppSettings LIMIT 1')[0]?.LocalDeviceId || null
    const sourceLocal = localOf(source)
    const targetLocal = localOf(target)
    const deviceIds = new Set(readRows(target, 'SELECT Id FROM Devices').map((d) => d.Id))
    const itemIds = new Set(readRows(target, 'SELECT Id FROM ClipboardItem').map((i) => i.Id))

    const insert = (table, row) => {
      const cols = Object.keys(row)
      target.run(
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        cols.map((c) => row[c])
      )
    }
    const mapDevice = (id) => (id && id === sourceLocal && targetLocal ? targetLocal : id)

    for (const device of readRows(source, 'SELECT * FROM Devices')) {
      if (mapDevice(device.Id) !== device.Id || deviceIds.has(device.Id)) continue
      insert('Devices', { ...device, LastSync: null })
    }
    const stmt = source.prepare('SELECT * FROM ClipboardItem')
    while (stmt.step()) {
      const item = stmt.getAsObject()
      if (!itemIds.has(item.Id)) insert('ClipboardItem', { ...item, DeviceId: mapDevice(item.DeviceId) })
    }
    stmt.free()

    fs.copyFileSync(targetPath, `${targetPath}.bak`)
    writeFileAtomic(targetPath, target.export())
  } finally {
    target.close()
  }
}

/** Cambios de datos que se aplican una sola vez a cada base. */
function migrateData() {
  // Los tokens ya no viven en las bases de historial
  db.run('UPDATE AppSettings SET AccessToken = NULL, RefreshToken = NULL WHERE AccessToken IS NOT NULL OR RefreshToken IS NOT NULL')
  // El estado "en conflicto" ya no se usa: volver a la cola normal
  db.run('UPDATE ClipboardItem SET Pending = 1, Meta = NULL WHERE Pending = 2')

  // Imágenes base64 guardadas dentro de la base -> archivos
  const ids = readRows(db, "SELECT Id FROM ClipboardItem WHERE Type = 'image' AND Value LIKE 'data:image%'").map((r) => r.Id)
  let moved = 0
  for (const id of ids) {
    try {
      const stored = storeDataImage(id, getItem(id).value)
      if (!stored) continue
      db.run('UPDATE ClipboardItem SET Value = ? WHERE Id = ?', [stored, id])
      moved++
    } catch (e) {
      console.error('[DB] No se pudo mover una imagen a archivo:', e.message)
    }
  }
  if (moved > 0) {
    console.log(`[DB] ${moved} imágenes movidas a archivos`)
    compact()
  }
}

/** Escribe una imagen base64 en synced_images y devuelve su referencia. */
function storeDataImage(id, dataUri) {
  const match = /^data:image\/([a-zA-Z0-9.+-]+);base64,/.exec(String(dataUri || '').slice(0, 100))
  if (!match || !/^[a-zA-Z0-9_-]+$/.test(String(id))) return null
  const ext = match[1].split('+')[0].replace(/[^a-zA-Z0-9]/g, '') || 'png'
  const dir = path.join(userDataDir, 'synced_images')
  fs.mkdirSync(dir, { recursive: true })
  const filePath = path.join(dir, `${id}.${ext}`)
  fs.writeFileSync(filePath, Buffer.from(dataUri.slice(match[0].length), 'base64'))
  return `[LOCAL_IMAGE]:${filePath}`
}

/** VACUUM reasigna rowids, y el índice de búsqueda depende de ellos. */
function compact() {
  try {
    db.run('VACUUM')
  } catch (e) {
    console.error('[DB] VACUUM failed:', e.message)
  }
  rebuildFtsIndex()
}

function createTables() {
  // ClipboardItem
  db.run(`
    CREATE TABLE IF NOT EXISTS ClipboardItem (
      Id TEXT PRIMARY KEY,
      Value TEXT,
      Type TEXT,
      IsFavorite BOOLEAN DEFAULT 0,
      CreatedAt DATETIME,
      UpdatedAt DATETIME,
      IsDeleted BOOLEAN DEFAULT 0,
      Pending BOOLEAN DEFAULT 0,
      DeviceId TEXT,
      Version INTEGER DEFAULT 1
    );
  `)

  // Devices (Informational Local)
  db.run(`
    CREATE TABLE IF NOT EXISTS Devices (
      Id TEXT PRIMARY KEY,
      OsName TEXT,
      Name TEXT,
      VersionApp TEXT,
      Synced BOOLEAN DEFAULT 0,
      LastSync DATETIME,
      CreatedAt DATETIME,
      UpdatedAt DATETIME
    );
  `)

  // Migrations for Devices table
  try {
      const info = db.exec("PRAGMA table_info(Devices)")[0].values;
      const hasCol = info.some(col => col[1] === 'LastSync');
      if (!hasCol) {
          db.run("ALTER TABLE Devices ADD COLUMN LastSync DATETIME")
      }
  } catch (e) {
      console.error('Migration error for LastSync:', e)
  }

  // AppSettings
  db.run(`
    CREATE TABLE IF NOT EXISTS AppSettings (
      Id TEXT PRIMARY KEY,
      AccessToken TEXT,
      RefreshToken TEXT,
      IsDarkMode BOOLEAN DEFAULT 0,
      Theme TEXT,
      Language TEXT,
      UiScale REAL,
      GlobalShortcut TEXT,
      SelectedDeviceId TEXT,
      CreatedAt DATETIME,
      UpdatedAt DATETIME
    );
  `)

  // Migration for existing DBs
  try {
      db.run("ALTER TABLE AppSettings ADD COLUMN GlobalShortcut TEXT")
  } catch (e) {
      // Ignore error if column exists
  }
  try {
      // Check if column exists first to avoid error spam or silent failures
      const info = db.exec("PRAGMA table_info(AppSettings)")[0].values;
      const hasCol = info.some(col => col[1] === 'SelectedDeviceId');
      if (!hasCol) {
          db.run("ALTER TABLE AppSettings ADD COLUMN SelectedDeviceId TEXT")
      }
  } catch (e) {
      console.error('Migration error for SelectedDeviceId:', e)
  }

  try {
      const info = db.exec("PRAGMA table_info(AppSettings)")[0].values;
      const hasCol = info.some(col => col[1] === 'LocalDeviceId');
      if (!hasCol) {
          db.run("ALTER TABLE AppSettings ADD COLUMN LocalDeviceId TEXT")
      }
  } catch (e) {}

  // Migration: Add StartMinimized column
  try {
      const info = db.exec("PRAGMA table_info(AppSettings)")[0].values;
      const hasCol = info.some(col => col[1] === 'StartMinimized');
      if (!hasCol) {
          db.run("ALTER TABLE AppSettings ADD COLUMN StartMinimized BOOLEAN DEFAULT 0")
      }
  } catch (e) {
      console.error('Migration error for StartMinimized:', e)
  }

  // Add Meta column to ClipboardItem for conflict resolution
  try {
      const info = db.exec("PRAGMA table_info(ClipboardItem)")[0].values;
      const hasCol = info.some(col => col[1] === 'Meta');
      if (!hasCol) {
          db.run("ALTER TABLE ClipboardItem ADD COLUMN Meta TEXT")
          console.log('[DB] Added Meta column to ClipboardItem')
      }
  } catch (e) {
      console.error('Migration error for Meta column:', e)
  }

  // Momento de la última copia: ordena la lista sin tocar CreatedAt
  try {
      const info = db.exec("PRAGMA table_info(ClipboardItem)")[0].values;
      if (!info.some(col => col[1] === 'LastCopiedAt')) {
          db.run("ALTER TABLE ClipboardItem ADD COLUMN LastCopiedAt DATETIME")
      }
  } catch (e) {
      console.error('Migration error for LastCopiedAt column:', e)
  }

  // SyncQueue table for persistent queue
  db.run(`
    CREATE TABLE IF NOT EXISTS SyncQueue (
      Id TEXT PRIMARY KEY,
      OperationType TEXT,
      ItemId TEXT,
      ItemData TEXT,
      Timestamp INTEGER,
      Retries INTEGER DEFAULT 0,
      NextRetryAt INTEGER,
      CreatedAt DATETIME
    );
  `)

  // Indexes
  db.run(`CREATE INDEX IF NOT EXISTS idx_clipboard_created ON ClipboardItem(CreatedAt DESC);`)
  db.run(`CREATE INDEX IF NOT EXISTS idx_clipboard_recent ON ClipboardItem(COALESCE(LastCopiedAt, CreatedAt) DESC);`)
  db.run(`CREATE INDEX IF NOT EXISTS idx_clipboard_favorite ON ClipboardItem(IsFavorite);`)
  db.run(`CREATE INDEX IF NOT EXISTS idx_clipboard_device ON ClipboardItem(DeviceId, CreatedAt DESC);`)
  db.run(`CREATE INDEX IF NOT EXISTS idx_clipboard_pending ON ClipboardItem(Pending) WHERE Pending = 1;`)
  db.run(`CREATE INDEX IF NOT EXISTS idx_syncqueue_retry ON SyncQueue(NextRetryAt);`)

  // Índice full-text para búsqueda rápida (FTS4)
  ensureFtsIndex()
}

// --- Full-Text Search (FTS4) ---
// El build de sql.js instalado compila FTS3/FTS4 (no FTS5). Usamos FTS4 con el
// tokenizer unicode61 (remove_diacritics=1): búsqueda por palabra/prefijo,
// insensible a mayúsculas y tildes. Indexamos SOLO items de texto no eliminados
// (las imágenes guardan base64 de varios MB y no aportan texto buscable).
//
// La tabla virtual usa el rowid de ClipboardItem como docid, de modo que los
// triggers pueden mantenerla sincronizada de forma barata (DELETE/INSERT por docid)
// sin importar por qué ruta del código se modifique ClipboardItem.
function rebuildFtsIndex() {
  db.run("DELETE FROM ClipboardItem_fts")
  db.run(`
    INSERT INTO ClipboardItem_fts(docid, Value)
    SELECT rowid, Value FROM ClipboardItem WHERE Type = 'text' AND IsDeleted = 0;
  `)
}

function ensureFtsIndex() {
  try {
    db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ClipboardItem_fts USING fts4(
        Value,
        tokenize=unicode61 "remove_diacritics=1"
      );
    `)

    // Triggers de sincronización ClipboardItem -> ClipboardItem_fts
    db.run(`
      CREATE TRIGGER IF NOT EXISTS clipboard_fts_ai AFTER INSERT ON ClipboardItem
      WHEN new.Type = 'text' AND new.IsDeleted = 0
      BEGIN
        INSERT INTO ClipboardItem_fts(docid, Value) VALUES (new.rowid, new.Value);
      END;
    `)
    db.run(`
      CREATE TRIGGER IF NOT EXISTS clipboard_fts_ad AFTER DELETE ON ClipboardItem
      BEGIN
        DELETE FROM ClipboardItem_fts WHERE docid = old.rowid;
      END;
    `)
    db.run(`
      CREATE TRIGGER IF NOT EXISTS clipboard_fts_au AFTER UPDATE ON ClipboardItem
      BEGIN
        DELETE FROM ClipboardItem_fts WHERE docid = old.rowid;
        INSERT INTO ClipboardItem_fts(docid, Value)
          SELECT new.rowid, new.Value
          WHERE new.Type = 'text' AND new.IsDeleted = 0;
      END;
    `)

    // Backfill / auto-reparación: si el índice está vacío o desincronizado
    // (primera vez, o tras un VACUUM que reasigne rowids) lo reconstruimos.
    const ftsCount = db.exec("SELECT count(*) FROM ClipboardItem_fts")[0].values[0][0]
    const itemCount = db.exec("SELECT count(*) FROM ClipboardItem WHERE Type = 'text' AND IsDeleted = 0")[0].values[0][0]
    if (ftsCount !== itemCount) {
      rebuildFtsIndex()
      console.log(`[DB] FTS index rebuilt (${itemCount} text items indexed)`)
    }
  } catch (e) {
    console.error('[DB] Error setting up FTS index:', e)
  }

  // One-time schema/sync migration via PRAGMA user_version (DAT-02)
  try {
    const verRes = db.exec("PRAGMA user_version")
    const userVersion = verRes?.[0]?.values?.[0]?.[0] || 0
    if (userVersion < 1) {
      db.run("UPDATE Devices SET LastSync = NULL")
      db.run("PRAGMA user_version = 1")
      console.log('[DB] Migrated user_version -> 1 (reset LastSync for cursor backfill)')
    }
  } catch (e) {
    console.error('[DB] user_version migration error:', e)
  }
}

/**
 * Abre el historial de otra cuenta y la deja como activa.
 * El historial anónimo pasa a la primera cuenta que inicia sesión en este equipo;
 * si ya hubo otra cuenta, se queda aparte.
 */
async function switchUserDatabase(app, userId) {
  if (persistTimer || dirty) flushPersist()
  const nextId = userId || null
  const anonymousPath = path.join(userDataDir, getDbFilename(null))
  let adopted = false

  if (nextId && !currentUserId && !fs.existsSync(path.join(userDataDir, getDbFilename(nextId)))) {
    const otherAccounts = fs.readdirSync(userDataDir)
      .some((f) => /^copyfy-.+\.sqlite$/.test(f) && f !== path.basename(anonymousPath))
    if (!otherAccounts && fs.existsSync(anonymousPath)) {
      fs.copyFileSync(anonymousPath, path.join(userDataDir, getDbFilename(nextId)))
      adopted = true
    }
  }

  openUserDatabase(nextId)
  settingsStore.set({ activeUserId: nextId })
  if (adopted) {
    fs.rmSync(anonymousPath, { force: true })
    fs.rmSync(`${anonymousPath}.bak`, { force: true })
  }
}

function writeFileAtomic(target, bytes) {
  const tmpPath = `${target}.tmp`
  try {
    const fd = fs.openSync(tmpPath, 'w')
    try {
      // Vista sobre la misma memoria: no duplica la base al guardar
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      let offset = 0
      while (offset < data.length) offset += fs.writeSync(fd, data, offset, data.length - offset, offset)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmpPath, target)
  } catch (e) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch (_) {}
    throw e
  }
}

function rotateBackup() {
  if (!fs.existsSync(dbFilePath)) return
  try {
    fs.copyFileSync(dbFilePath, `${dbFilePath}.bak`)
    lastBackupAt = Date.now()
  } catch (bakErr) {
    console.warn('Failed to rotate .bak:', bakErr)
  }
}

function persist() {
  if (!dbFilePath || !db) return
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  const startedAt = Date.now()
  try {
    if (startedAt - lastBackupAt >= BACKUP_INTERVAL_MS) rotateBackup()
    writeFileAtomic(dbFilePath, db.export())
    dirty = false
    lastPersistMs = Date.now() - startedAt
  } catch (e) {
    console.error('Error persisting DB:', e)
    dirty = true
    throw e
  }
}

/**
 * Guarda en disco agrupando los cambios seguidos en una sola escritura.
 * Cuanto más tarda en escribirse la base, más se espacian los guardados.
 */
function schedulePersist(delayMs) {
  if (!dbFilePath || !db) return
  dirty = true
  if (persistTimer) return
  const delay = delayMs ?? Math.min(Math.max(500, lastPersistMs * 10), 10000)
  persistTimer = setTimeout(() => {
    persistTimer = null
    try {
      persist()
    } catch (e) {
      schedulePersist(10000)
    }
  }, delay)
}

/** Guardado inmediato (al salir o cambiar de cuenta). */
function flushPersist() {
  if (persistTimer) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  if (!dirty) return
  rotateBackup()
  persist()
}

// --- CRUD Operations ---

// ClipboardItem

function ensureLocalDevice() {
    try {
        const settings = getSettings()
        if (settings.localDeviceId) {
            // Verify it exists in Devices table
            const stmt = db.prepare("SELECT Id FROM Devices WHERE Id = ?")
            stmt.bind([settings.localDeviceId])
            if (stmt.step()) {
                stmt.free()
                return settings.localDeviceId
            }
            stmt.free()
        }

        // If not set or invalid, find or create one
        const hostname = os.hostname()
        const platform = process.platform
        const now = new Date().toISOString()

        // 1. Try to match by name and OS (most reliable for existing setups)
        const checkName = db.prepare("SELECT Id FROM Devices WHERE Name = ? AND OsName = ? LIMIT 1")
        checkName.bind([hostname, platform])
        if (checkName.step()) {
            const dev = checkName.getAsObject()
            checkName.free()
            // Set this as local
            updateSettings({ LocalDeviceId: dev.Id })
            return dev.Id
        }
        checkName.free()

        // 2. If no match, check if we have ANY device. If so, pick the most recently updated one?
        // This is risky if user synced other devices.
        // Better: Create a new one for THIS machine.
        
        const newId = crypto.randomUUID()
        const stmt = db.prepare("INSERT INTO Devices (Id, OsName, Name, VersionApp, CreatedAt, UpdatedAt) VALUES (?, ?, ?, ?, ?, ?)")
        // We don't have app version here easily without passing it, but it's okay.
        stmt.bind([newId, platform, hostname, '1.0.0', now, now])
        stmt.step()
        stmt.free()
        
        updateSettings({ LocalDeviceId: newId })
        schedulePersist()
        
        return newId
    } catch (e) {
        console.error('Error ensuring local device:', e)
        return 'unknown'
    }
}

function insertItem(value, type = 'text', deviceId = null, options = {}) {
  try {
    if (!db) {
        console.warn('DB not initialized in insertItem')
        return null
    }
    const now = new Date().toISOString()
    const createdAt = options.createdAt || now
    const updatedAt = options.updatedAt || now
    
    // Resolve deviceId if not provided
    if (!deviceId) {
        deviceId = ensureLocalDevice()
    }
    
    // Si no es una inserción forzada (con ID específico), intentar deduplicar por contenido
    if (!options.id) {
        // Deduplicación por (Value, Type, DeviceId) ignorando eliminados
        const check = db.prepare(`
          SELECT Id, CreatedAt FROM ClipboardItem
          WHERE Value = ? AND Type = ? AND DeviceId = ? AND IsDeleted = 0
          LIMIT 1
        `)
        check.bind([value || '', type || 'text', deviceId])
        if (check.step()) {
          const existing = check.getAsObject()
          check.free()
          const upd = db.prepare(`UPDATE ClipboardItem SET LastCopiedAt = ? WHERE Id = ?`)
          upd.bind([now, existing.Id])
          upd.step()
          upd.free()
          schedulePersist()
          return { id: existing.Id, value, type, createdAt: existing.CreatedAt }
        }
        check.free()
    }
    
    // Insertar nuevo
    const id = options.id || crypto.randomUUID()
    
    // Verificar si ya existe por ID para evitar errores de PK (si viene de sync)
    if (options.id) {
        const checkId = db.prepare("SELECT Id FROM ClipboardItem WHERE Id = ?")
        checkId.bind([id])
        if (checkId.step()) {
            checkId.free()
            // Ya existe, actualizamos timestamps y contenido si es necesario
            // Esto actúa como un "upsert" simple para sync
            const upd = db.prepare(`UPDATE ClipboardItem SET Value = ?, Type = ?, UpdatedAt = ?, Version = ? WHERE Id = ?`)
            upd.bind([value || '', type || 'text', updatedAt, options.version || 1, id])
            upd.step()
            upd.free()
            schedulePersist()
            return { id, value, type, createdAt }
        }
        checkId.free()
    }

    const stmt = db.prepare(`
      INSERT INTO ClipboardItem (Id, Value, Type, IsFavorite, CreatedAt, UpdatedAt, IsDeleted, Pending, DeviceId, Version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    // Pending logic:
    // If it's a forced insert (options.id exists, e.g. from remote sync), pending should be 0 (false)
    // If it's a new local copy (options.id undefined), pending should be 1 (true) to trigger sync
    const pendingStatus = options.id ? 0 : 1;
    
    stmt.bind([
        id, 
        value || '', 
        type || 'text', 
        options.favorite ? 1 : 0, 
        createdAt, 
        updatedAt, 
        options.isDeleted ? 1 : 0, 
        pendingStatus, 
        deviceId,
        options.version || 1
    ])
    stmt.step()
    stmt.free()
    schedulePersist()
    return { id, value, type, createdAt }
  } catch (e) {
    console.error('Error inserting item:', e)
    return null
  }
}

/**
 * Columnas de los listados: solo un fragmento del contenido. El texto completo
 * se pide con getItem(id) al copiar o abrir. Las rutas de imagen van enteras.
 */
function listColumns(prefix = '') {
  const p = prefix
  return `${p}Id AS Id, ${p}Type AS Type, ${p}IsFavorite AS IsFavorite, ${p}CreatedAt AS CreatedAt,
    ${p}IsDeleted AS IsDeleted, ${p}DeviceId AS DeviceId, ${p}Version AS Version, length(${p}Value) AS Size,
    CASE WHEN ${p}Type = 'image' AND ${p}Value LIKE '[LOCAL_IMAGE]:%' THEN ${p}Value
         ELSE substr(${p}Value, 1, ${PREVIEW_CHARS}) END AS Value`
}

function getItems(limit = 20, offset = 0, filter = {}) {
  try {
    // Si la DB no está inicializada correctamente, devolver array vacío para evitar crash
    if (!db) {
        console.warn('DB not initialized in getItems')
        return []
    }

    const searching = !!(filter.search && String(filter.search).trim())

    let query
    const params = []

    if (searching) {
      // Búsqueda restringida a items de texto: las imágenes guardan data URIs
      // base64 de varios MB y no tienen texto buscable, escanearlas dispararía
      // la RAM en el proceso main (sql.js es síncrono).
      const raw = String(filter.search).trim()

      // Convertimos el término en una consulta FTS por prefijos: cada palabra
      // (letras/números Unicode) se busca como prefijo. Ej: "fac pen" -> "fac* pen*".
      const tokens = raw.match(/[\p{L}\p{N}]+/gu) || []
      const ftsQuery = tokens.map(t => t + '*').join(' ')

      // Decidimos FTS vs LIKE de forma determinista según si el índice tiene
      // coincidencias para el término completo. Así todas las páginas (offsets)
      // de una misma búsqueda usan el mismo modo y la paginación es consistente.
      let useFts = false
      if (ftsQuery) {
        try {
          const cstmt = db.prepare("SELECT count(*) AS n FROM ClipboardItem_fts WHERE ClipboardItem_fts MATCH ?")
          cstmt.bind([ftsQuery])
          cstmt.step()
          useFts = (cstmt.getAsObject().n || 0) > 0
          cstmt.free()
        } catch (e) {
          console.error('[DB] FTS count failed, falling back to LIKE:', e)
          useFts = false
        }
      }

      if (useFts) {
        // Camino rápido: índice full-text (palabra/prefijo, sin tildes/mayúsculas).
        query = `SELECT ${listColumns('c.')}
                 FROM ClipboardItem c
                 JOIN ClipboardItem_fts f ON f.docid = c.rowid
                 WHERE c.IsDeleted = 0 AND c.Type = 'text' AND ClipboardItem_fts MATCH ?`
        params.push(ftsQuery)
        if (filter.favorite) query += " AND c.IsFavorite = 1"
        if (filter.deviceId) { query += " AND c.DeviceId = ?"; params.push(filter.deviceId) }
        query += " ORDER BY COALESCE(c.LastCopiedAt, c.CreatedAt) DESC LIMIT ? OFFSET ?"
      } else {
        // Red de seguridad: substring literal (LIKE) para términos que el índice
        // por palabra/prefijo no cubre (ej. trozo en medio de una palabra).
        query = `SELECT ${listColumns()} FROM ClipboardItem WHERE IsDeleted = 0 AND Type = 'text' AND Value LIKE ?`
        params.push(`%${raw}%`)
        if (filter.favorite) query += " AND IsFavorite = 1"
        if (filter.deviceId) { query += " AND DeviceId = ?"; params.push(filter.deviceId) }
        query += " ORDER BY COALESCE(LastCopiedAt, CreatedAt) DESC LIMIT ? OFFSET ?"
      }
      params.push(limit, offset)
    } else {
      // Sin búsqueda: listado normal. Seleccionamos solo las columnas necesarias
      // (evitamos traer Meta u otras columnas pesadas no usadas en normalizeItem).
      query = `SELECT ${listColumns()} FROM ClipboardItem WHERE IsDeleted = 0`

      if (filter.favorite) {
        query += " AND IsFavorite = 1"
      }
      if (filter.type) {
        query += " AND Type = ?"
        params.push(filter.type)
      }
      if (filter.deviceId) {
        query += " AND DeviceId = ?"
        params.push(filter.deviceId)
      }

      query += " ORDER BY COALESCE(LastCopiedAt, CreatedAt) DESC LIMIT ? OFFSET ?"
      params.push(limit, offset)
    }

    const stmt = db.prepare(query)
    stmt.bind(params)
    
    const items = []
    while (stmt.step()) {
      const row = stmt.getAsObject()
      items.push(normalizeItem(row))
    }
    stmt.free()
    return items
  } catch (e) {
    console.error('Error getting items:', e)
    return []
  }
}

function setFavorite(id, isFavorite) {
  try {
    const now = new Date().toISOString()
    const stmt = db.prepare("UPDATE ClipboardItem SET IsFavorite = ?, UpdatedAt = ?, Pending = 1 WHERE Id = ?")
    stmt.bind([isFavorite ? 1 : 0, now, id])
    stmt.step()
    stmt.free()
    schedulePersist()
    return true
  } catch (e) {
    console.error('Error setting favorite:', e)
    return false
  }
}

/**
 * Borra el archivo de una imagen eliminada. Solo actúa sobre items de tipo imagen,
 * dentro de las carpetas de imágenes de la app y si ningún otro item lo usa.
 */
function removeLocalImage(type, value) {
  if (type !== 'image' || typeof value !== 'string' || !value.startsWith('[LOCAL_IMAGE]:')) return
  try {
    const target = fs.realpathSync(value.slice('[LOCAL_IMAGE]:'.length))
    const inside = ['images', 'synced_images'].some((name) => {
      const root = path.join(userDataDir, name)
      if (!fs.existsSync(root)) return false
      const rel = path.relative(fs.realpathSync(root), target)
      return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
    })
    if (!inside) return
    const stmt = db.prepare("SELECT 1 FROM ClipboardItem WHERE Value = ? AND IsDeleted = 0 LIMIT 1")
    stmt.bind([value])
    const inUse = stmt.step()
    stmt.free()
    if (!inUse) fs.unlinkSync(target)
  } catch (_) {}
}

function deleteItem(id) {
  try {
    const existing = getItem(id)
    const stmt = db.prepare("UPDATE ClipboardItem SET IsDeleted = 1, Pending = 1, Value = NULL, Meta = NULL, UpdatedAt = ? WHERE Id = ?")
    stmt.bind([new Date().toISOString(), id])
    stmt.step()
    stmt.free()
    if (existing) removeLocalImage(existing.type, existing.value)
    schedulePersist()
    return true
  } catch (e) {
    return false
  }
}

function deleteItemRemote(id, updatedAt = null) {
  try {
    const existing = getItem(id)
    const ts = updatedAt || new Date().toISOString()
    const stmt = db.prepare("UPDATE ClipboardItem SET IsDeleted = 1, Pending = 0, Value = NULL, Meta = NULL, UpdatedAt = ? WHERE Id = ?")
    stmt.bind([ts, id])
    stmt.step()
    stmt.free()
    if (existing) removeLocalImage(existing.type, existing.value)
    schedulePersist()
    return true
  } catch (e) {
    return false
  }
}

function clearAll(opts = {}) {
  const keepFavorites = opts.keepFavorites !== false
  try {
    const query = keepFavorites
      ? "SELECT Value FROM ClipboardItem WHERE IsDeleted = 0 AND IsFavorite = 0 AND Type = 'image'"
      : "SELECT Value FROM ClipboardItem WHERE IsDeleted = 0 AND Type = 'image'"
    const images = readRows(db, query)
    const now = new Date().toISOString()
    db.run(
      `UPDATE ClipboardItem SET IsDeleted = 1, Pending = 1, Value = NULL, Meta = NULL, UpdatedAt = ?
       WHERE IsDeleted = 0 ${keepFavorites ? 'AND IsFavorite = 0' : ''}`,
      [now]
    )
    for (const img of images) removeLocalImage('image', img.Value)
    compact()
    persist()
    return true
  } catch (e) {
    return false
  }
}

// AppSettings

// Los ajustes de la instalación están en settings-store; en cada base solo quedan
// los dispositivos de esa cuenta (SelectedDeviceId y LocalDeviceId).
function getSettings() {
  try {
    if (!settingsCache) {
      let row = readRows(db, "SELECT Id, SelectedDeviceId, LocalDeviceId FROM AppSettings LIMIT 1")[0]
      if (!row) {
        const now = new Date().toISOString()
        row = { Id: crypto.randomUUID() }
        db.run("INSERT INTO AppSettings (Id, CreatedAt, UpdatedAt) VALUES (?, ?, ?)", [row.Id, now, now])
        schedulePersist()
      }
      settingsCache = {
        id: row.Id,
        selectedDeviceId: row.SelectedDeviceId || null,
        localDeviceId: row.LocalDeviceId || null,
      }
    }
    return { ...settingsStore.get(), ...settingsCache }
  } catch (e) {
    console.error('Error reading settings:', e)
    return settingsStore.get()
  }
}

const GLOBAL_SETTINGS = {
  IsDarkMode: (v) => ({ isDarkMode: Boolean(v) }),
  Theme: (v) => ({ theme: v }),
  Language: (v) => ({ language: v }),
  UiScale: (v) => ({ uiScale: v }),
  AccessToken: (v) => ({ accessToken: v || null }),
  RefreshToken: (v) => ({ refreshToken: v || null }),
  GlobalShortcut: (v) => ({ globalShortcut: v }),
  StartMinimized: (v) => ({ startMinimized: Boolean(v) }),
}

function updateSettings(settings) {
  try {
    const patch = {}
    for (const [key, map] of Object.entries(GLOBAL_SETTINGS)) {
      if (settings[key] !== undefined) Object.assign(patch, map(settings[key]))
    }
    if (Object.keys(patch).length > 0) settingsStore.set(patch)

    const fields = []
    const values = []
    for (const key of ['SelectedDeviceId', 'LocalDeviceId']) {
      if (settings[key] !== undefined) { fields.push(`${key} = ?`); values.push(settings[key]) }
    }
    if (fields.length > 0) {
      const current = getSettings()
      db.run(`UPDATE AppSettings SET ${fields.join(', ')}, UpdatedAt = ? WHERE Id = ?`, [...values, new Date().toISOString(), current.id])
      settingsCache = null
      schedulePersist()
    }
    return getSettings()
  } catch (e) {
    console.error('Error updating settings:', e)
    return null
  }
}

// Devices

function registerDevice(deviceInfo) {
    // deviceInfo: { OsName, Name, VersionApp, Id }
    try {
        let id = deviceInfo.Id || crypto.randomUUID()
        const now = new Date().toISOString()
        
        // 1. Check if exists by ID (Primary Key)
        const checkId = db.prepare("SELECT Id FROM Devices WHERE Id = ?")
        checkId.bind([id])
        const existsById = checkId.step()
        checkId.free()

        if (existsById) {
            // Update existing by ID
            const stmt = db.prepare("UPDATE Devices SET Name = ?, VersionApp = ?, UpdatedAt = ? WHERE Id = ?")
            stmt.bind([deviceInfo.Name, deviceInfo.VersionApp, now, id])
            stmt.step()
            stmt.free()
        } else {
            // 2. Check if exists by (Name + OsName) to prevent semantic duplicates
            // This is crucial for syncing: if backend sends a device that matches our local one by name/OS but has different ID,
            // we should probably merge/adopt the backend ID.
            
            const checkName = db.prepare("SELECT Id FROM Devices WHERE Name = ? AND OsName = ? LIMIT 1")
            checkName.bind([deviceInfo.Name, deviceInfo.OsName])
            if (checkName.step()) {
                const existing = checkName.getAsObject()
                const oldId = existing.Id
                
                // If we are registering with a specific ID (e.g. from backend) and it differs from local ID
                if (deviceInfo.Id && deviceInfo.Id !== oldId) {
                    
                    // Migrate related data
                    db.run("UPDATE ClipboardItem SET DeviceId = ? WHERE DeviceId = ?", [deviceInfo.Id, oldId])
                    db.run("UPDATE AppSettings SET SelectedDeviceId = ? WHERE SelectedDeviceId = ?", [deviceInfo.Id, oldId])
                    db.run("UPDATE AppSettings SET LocalDeviceId = ? WHERE LocalDeviceId = ?", [deviceInfo.Id, oldId])
                    settingsCache = null
                    
                    // Delete old device record
                    db.run("DELETE FROM Devices WHERE Id = ?", [oldId])
                    
                    // Insert new device record with the correct (new) ID
                    const stmt = db.prepare("INSERT INTO Devices (Id, OsName, Name, VersionApp, CreatedAt, UpdatedAt) VALUES (?, ?, ?, ?, ?, ?)")
                    stmt.bind([deviceInfo.Id, deviceInfo.OsName, deviceInfo.Name, deviceInfo.VersionApp, now, now])
                    stmt.step()
                    stmt.free()
                    
                    id = deviceInfo.Id // Return the new ID
                } else {
                    // Just update the existing one if no specific ID was requested or it's just a name collision on local creation
                    // If deviceInfo.Id was null (local creation), we reuse the existing ID.
                    id = oldId
                    const stmt = db.prepare("UPDATE Devices SET VersionApp = ?, UpdatedAt = ? WHERE Id = ?")
                    stmt.bind([deviceInfo.VersionApp, now, id])
                    stmt.step()
                    stmt.free()
                }
            } else {
                // 3. Insert absolutely new
                const stmt = db.prepare("INSERT INTO Devices (Id, OsName, Name, VersionApp, CreatedAt, UpdatedAt) VALUES (?, ?, ?, ?, ?, ?)")
                stmt.bind([id, deviceInfo.OsName, deviceInfo.Name, deviceInfo.VersionApp, now, now])
                stmt.step()
                stmt.free()
            }
            checkName.free()
        }
        
        // Clean up legacy 'local-device' if we just registered a real one
        if (id !== 'local-device') {
            db.run("DELETE FROM Devices WHERE Id = 'local-device'")
        }
        
        schedulePersist()
        return id
    } catch(e) {
        console.error('[DB] registerDevice error:', e)
        return null
    }
}

function getDevice() {
    try {
        // Return the PINNED local device if possible
        const localId = ensureLocalDevice()
        
        const stmt = db.prepare("SELECT * FROM Devices WHERE Id = ?")
        stmt.bind([localId])
        if (stmt.step()) {
            const dev = stmt.getAsObject()
            stmt.free()
            return dev
        }
        stmt.free()
        
        // Fallback (should be covered by ensureLocalDevice logic)
        return null
    } catch (e) {
        return null
    }
}

function getDevices() {
    try {
        // Force check table existence first
        const checkTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='Devices'")
        const hasTable = checkTable.step()
        checkTable.free()
        if (!hasTable) {
            return []
        }

        const stmt = db.prepare("SELECT * FROM Devices ORDER BY UpdatedAt DESC")
        const devices = []
        while (stmt.step()) {
            devices.push(stmt.getAsObject())
        }
        stmt.free()
        return devices
    } catch (e) {
        console.error('getDevices error:', e)
        return []
    }
}

function setActiveDevice(id) {
    try {
        const now = new Date().toISOString()
        
        updateSettings({ SelectedDeviceId: String(id) })

        db.run("UPDATE Devices SET UpdatedAt = ? WHERE Id = ?", [now, id])
        
        schedulePersist()
        
        return true
    } catch(e) {
        console.error('Error setting active device:', e)
        return false
    }
}

function updateAllItemsDevice(deviceId) {
    try {
        // Only update items that do not have a DeviceId yet (orphans)
        // or items that belonged to the previous local identifier?
        // To be safe, we only update NULLs.
        db.run("UPDATE ClipboardItem SET DeviceId = ? WHERE DeviceId IS NULL", [deviceId])
        schedulePersist()
        return true
    } catch (e) {
        return false
    }
}

function claimOrphanItems(deviceId) {
    try {
        db.run("UPDATE ClipboardItem SET DeviceId = ? WHERE DeviceId IS NULL", [deviceId])
        schedulePersist()
        return true
    } catch(e) {
        return false
    }
}

function markDeviceSynced(id) {
    try {
        db.run("UPDATE Devices SET Synced = 1 WHERE Id = ?", [id])
        schedulePersist()
        return true
    } catch (e) {
        return false
    }
}

function getDeviceLastSync(deviceId) {
    try {
        const stmt = db.prepare("SELECT LastSync FROM Devices WHERE Id = ?")
        stmt.bind([deviceId])
        if (stmt.step()) {
            const row = stmt.getAsObject()
            stmt.free()
            return row.LastSync
        }
        stmt.free()
        return null
    } catch (e) {
        console.error('Error getting last sync:', e)
        return null
    }
}

function updateDeviceLastSync(deviceId, timestamp) {
    try {
        const stmt = db.prepare("UPDATE Devices SET LastSync = ?, UpdatedAt = ? WHERE Id = ?")
        stmt.bind([timestamp, new Date().toISOString(), deviceId])
        stmt.step()
        stmt.free()
        schedulePersist()
        return true
    } catch (e) {
        console.error('Error updating last sync:', e)
        return false
    }
}

// Helpers

function normalizeItem(row) {
  return {
    id: row.Id,
    value: row.Value,
    type: row.Type,
    favorite: !!row.IsFavorite,
    createdAt: row.CreatedAt,
    updatedAt: row.UpdatedAt,
    isDeleted: !!row.IsDeleted,
    pending: row.Pending || 0,
    deviceId: row.DeviceId,
    version: row.Version || 1,
    size: row.Size ?? (row.Value ? row.Value.length : 0)
  }
}

function normalizeSettings(row) {
    // Case-insensitive lookup helper
    const getVal = (key) => {
        const k = Object.keys(row).find(k => k.toLowerCase() === key.toLowerCase())
        return k ? row[k] : undefined
    }

    return {
        id: getVal('Id'),
        accessToken: getVal('AccessToken'),
        refreshToken: getVal('RefreshToken'),
        isDarkMode: !!getVal('IsDarkMode'),
        theme: getVal('Theme'),
        language: getVal('Language'),
        uiScale: getVal('UiScale'),
        globalShortcut: getVal('GlobalShortcut') || 'Alt+X',
        selectedDeviceId: getVal('SelectedDeviceId'),
        localDeviceId: getVal('LocalDeviceId'),
        startMinimized: !!getVal('StartMinimized')
    }
}

// Helper to keep compatibility with main.js calls until updated
// The old db.js had specific exports. I will try to map them or update main.js.
// Since I'm refactoring main.js too, I'll export clean names.

// --- Sync ---

function getPendingItems(deviceId = null) {
  try {
    let query = "SELECT * FROM ClipboardItem WHERE Pending = 1"
    const params = []
    
    if (deviceId) {
      query += " AND DeviceId = ?"
      params.push(deviceId)
    }
    
    query += " ORDER BY CreatedAt ASC"
    
    const stmt = db.prepare(query)
    stmt.bind(params)
    
    const items = []
    while (stmt.step()) {
      items.push(normalizeItem(stmt.getAsObject()))
    }
    stmt.free()
    return items
  } catch (e) {
    console.error('Error getting pending items:', e)
    return []
  }
}

function countPendingItems() {
  try {
    return db.exec("SELECT count(*) FROM ClipboardItem WHERE Pending = 1")[0].values[0][0]
  } catch (e) {
    console.error('Error counting pending items:', e)
    return 0
  }
}

function getItem(id) {
  try {
    const stmt = db.prepare("SELECT * FROM ClipboardItem WHERE Id = ?")
    stmt.bind([id])
    if (stmt.step()) {
      const item = normalizeItem(stmt.getAsObject())
      stmt.free()
      return item
    }
    stmt.free()
    return null
  } catch (e) {
    console.error('Error getting item:', e)
    return null
  }
}

/**
 * Marca un item como subido y guarda la versión que devolvió el servidor.
 * Si el item cambió mientras se subía (pushedAt distinto) sigue pendiente.
 */
function markItemAsSynced(itemId, { version, updatedAt, pushedAt } = {}) {
  try {
    if (version) db.run("UPDATE ClipboardItem SET Version = ? WHERE Id = ?", [version, itemId])
    if (pushedAt === undefined) {
      db.run("UPDATE ClipboardItem SET Pending = 0 WHERE Id = ?", [itemId])
    } else {
      db.run(
        "UPDATE ClipboardItem SET Pending = 0, UpdatedAt = COALESCE(?, UpdatedAt) WHERE Id = ? AND UpdatedAt IS ?",
        [updatedAt || null, itemId, pushedAt || null]
      )
    }
    schedulePersist()
  } catch (e) {
    console.error('Error marking item as synced:', e)
  }
}

/** Todas las eliminaciones hechas hasta `before` ya están aplicadas en el servidor. */
function markDeletionsSynced(before) {
  db.run("UPDATE ClipboardItem SET Pending = 0 WHERE IsDeleted = 1 AND Pending = 1 AND UpdatedAt <= ?", [before])
  schedulePersist()
}

function setItemVersion(itemId, version) {
  db.run("UPDATE ClipboardItem SET Version = ? WHERE Id = ?", [version, itemId])
  schedulePersist()
}

function updateItem(item) {
  try {
    const now = new Date().toISOString()
    const stmt = db.prepare(`
      UPDATE ClipboardItem 
      SET Value = ?, Type = ?, IsFavorite = ?, UpdatedAt = ?, Version = ?, DeviceId = ?
      WHERE Id = ?
    `)
    stmt.bind([
      item.value || '', // Ensure value is not undefined
      item.type || 'text', // Ensure type is not undefined
      item.favorite ? 1 : 0,
      item.updatedAt || now, // Use provided updatedAt or now
      item.version || 1,
      item.deviceId || null, // Allow null deviceId
      item.id
    ])
    stmt.step()
    stmt.free()
    schedulePersist()
  } catch (e) {
    console.error('Error updating item:', e)
  }
}

module.exports = {
  init,
  isOpen: () => Boolean(db),
  switchUserDatabase,
  persist,
  schedulePersist,
  flushPersist,
  insertItem,
  getItem,
  getItems,
  setFavorite,
  deleteItem,
  deleteItemRemote,
  clearAll,
  getSettings,
  updateSettings,
  registerDevice,
  getDevice,
  getDevices,
  setActiveDevice,
  updateAllItemsDevice,
  claimOrphanItems,
  markDeviceSynced,
  getDeviceLastSync,
  updateDeviceLastSync,
  ensureLocalDevice,
  // Sync operations
  getPendingItems,
  countPendingItems,
  markItemAsSynced,
  markDeletionsSynced,
  storeDataImage,
  updateItem,
  setItemVersion
}
