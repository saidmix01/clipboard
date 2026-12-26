/**
 * Ajustes y sesión de la aplicación, separados del historial.
 *
 * El historial vive en una base por usuario (copyfy-<id>.sqlite). Los tokens,
 * el usuario activo y las preferencias son de la instalación, así que se guardan
 * aquí: una sola copia, leída antes de decidir qué base abrir.
 */
const fs = require('fs')
const path = require('path')

const FILE_NAME = 'copyfy-settings.json'

const DEFAULTS = Object.freeze({
  activeUserId: null,
  accessToken: null,
  refreshToken: null,
  isDarkMode: false,
  theme: null,
  language: 'en',
  uiScale: null,
  globalShortcut: 'Alt+X',
  startMinimized: false,
})

const SECRET_KEYS = ['accessToken', 'refreshToken']

let filePath = null
let state = null
let safeStorageRef = null

function getSafeStorage() {
  if (safeStorageRef) return safeStorageRef
  try {
    const { safeStorage } = require('electron')
    if (safeStorage && safeStorage.isEncryptionAvailable()) safeStorageRef = safeStorage
  } catch {}
  return safeStorageRef
}

function encryptToken(plain) {
  if (!plain) return null
  const ss = getSafeStorage()
  if (!ss) return String(plain)
  try {
    return 'safe:' + ss.encryptString(String(plain)).toString('base64')
  } catch {
    return String(plain)
  }
}

function decryptToken(stored) {
  if (!stored) return null
  if (typeof stored === 'string' && stored.startsWith('safe:')) {
    const ss = getSafeStorage()
    if (!ss) return null
    try {
      return ss.decryptString(Buffer.from(stored.slice(5), 'base64'))
    } catch {
      return null
    }
  }
  return stored
}

function parseFile(p) {
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'))
  if (!raw || typeof raw !== 'object') throw new Error('Invalid settings file')
  const next = { ...DEFAULTS }
  for (const key of Object.keys(DEFAULTS)) {
    if (raw[key] !== undefined) next[key] = raw[key]
  }
  for (const key of SECRET_KEYS) next[key] = decryptToken(next[key])
  return next
}

/** Carga los ajustes. Devuelve false si esta instalación aún no tiene archivo. */
function load(dir) {
  filePath = path.join(dir, FILE_NAME)
  state = { ...DEFAULTS }
  for (const candidate of [filePath, `${filePath}.bak`]) {
    if (!fs.existsSync(candidate)) continue
    try {
      state = parseFile(candidate)
      return true
    } catch (e) {
      console.error('[Settings] No se pudo leer', path.basename(candidate), e.message)
    }
  }
  return false
}

function save() {
  if (!filePath) return
  const out = { ...state }
  for (const key of SECRET_KEYS) out[key] = encryptToken(out[key])
  const tmp = `${filePath}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 })
  // El respaldo es la versión recién escrita: nunca debe conservar tokens viejos
  // después de cerrar sesión.
  fs.copyFileSync(tmp, `${filePath}.bak`)
  fs.renameSync(tmp, filePath)
}

function get() {
  return { ...(state || DEFAULTS) }
}

function set(patch) {
  if (!state) state = { ...DEFAULTS }
  let changed = false
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in DEFAULTS) || value === undefined || state[key] === value) continue
    state[key] = value
    changed = true
  }
  if (changed) save()
  return get()
}

module.exports = { load, get, set, decryptToken, DEFAULTS, FILE_NAME }
