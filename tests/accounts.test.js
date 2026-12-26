const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const test = require('node:test')
const { userData, app } = require('./electron-mock')
const initSqlJs = require('sql.js')
const db = require('../db')

const PNG = 'data:image/png;base64,' + Buffer.from('imagen de prueba').toString('base64')
const file = (name) => path.join(userData, name)
const tokenFor = (sub) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.f`
const values = () => db.getItems(100).map((i) => i.value)
const reset = () => {
  for (const f of fs.readdirSync(userData)) fs.rmSync(file(f), { recursive: true, force: true })
}

/** Base con el esquema de la versión 1.2.8. */
async function writeOldDatabase(name, { token = null, items, deviceId = 'equipo-viejo' }) {
  const SQL = await initSqlJs()
  const old = new SQL.Database()
  old.run(`CREATE TABLE ClipboardItem (Id TEXT PRIMARY KEY, Value TEXT, Type TEXT, IsFavorite BOOLEAN DEFAULT 0,
    CreatedAt DATETIME, UpdatedAt DATETIME, IsDeleted BOOLEAN DEFAULT 0, Pending BOOLEAN DEFAULT 0, DeviceId TEXT, Version INTEGER DEFAULT 1)`)
  old.run(`CREATE TABLE Devices (Id TEXT PRIMARY KEY, OsName TEXT, Name TEXT, VersionApp TEXT, Synced BOOLEAN DEFAULT 0,
    LastSync DATETIME, CreatedAt DATETIME, UpdatedAt DATETIME)`)
  old.run(`CREATE TABLE AppSettings (Id TEXT PRIMARY KEY, AccessToken TEXT, RefreshToken TEXT, IsDarkMode BOOLEAN DEFAULT 0, Theme TEXT,
    Language TEXT, UiScale REAL, GlobalShortcut TEXT, SelectedDeviceId TEXT, LocalDeviceId TEXT, StartMinimized BOOLEAN DEFAULT 0,
    CreatedAt DATETIME, UpdatedAt DATETIME)`)
  old.run('INSERT INTO AppSettings (Id, AccessToken, RefreshToken, IsDarkMode, Language, GlobalShortcut, SelectedDeviceId, LocalDeviceId) VALUES (?,?,?,?,?,?,?,?)',
    ['s', token, token && 'refresco', 1, 'es', 'Alt+V', deviceId, deviceId])
  old.run("INSERT INTO Devices (Id, OsName, Name) VALUES (?, ?, 'PC')", [deviceId, process.platform])
  items.forEach(([value, type = 'text', id = crypto.randomUUID()], i) => {
    const at = new Date(1.7e12 + i * 1000).toISOString()
    old.run('INSERT INTO ClipboardItem (Id, Value, Type, CreatedAt, UpdatedAt, DeviceId) VALUES (?,?,?,?,?,?)', [id, value, type, at, at, deviceId])
  })
  fs.writeFileSync(file(name), Buffer.from(old.export()))
  old.close()
}

test('actualizar con sesión conserva historial, sesión y preferencias', async () => {
  reset()
  await writeOldDatabase('copyfy-v2.sqlite', { token: tokenFor('ana'), items: [['uno'], ['dos'], [PNG, 'image', 'foto-1']] })
  await db.init(app)

  const list = db.getItems(100)
  assert.strictEqual(list.length, 3)
  const settings = db.getSettings()
  assert.strictEqual(settings.activeUserId, 'ana')
  assert.strictEqual(settings.refreshToken, 'refresco')
  assert.strictEqual(settings.isDarkMode, true)
  assert.strictEqual(settings.globalShortcut, 'Alt+V')
  assert.ok(fs.existsSync(file('copyfy-v2.sqlite.antes-de-separar')), 'el original se conserva')

  // La imagen base64 pasó a un archivo con el mismo contenido
  const stored = db.getItem('foto-1').value
  assert.ok(stored.startsWith('[LOCAL_IMAGE]:'))
  assert.strictEqual(fs.readFileSync(stored.slice(14), 'utf8'), 'imagen de prueba')
  // Y la búsqueda sigue apuntando al item correcto tras compactar
  assert.deepStrictEqual(db.getItems(10, 0, { search: 'dos' }).map((i) => i.value), ['dos'])

  // Los tokens no quedan en claro en ningún archivo activo
  db.flushPersist()
  for (const name of ['copyfy-ana.sqlite', 'copyfy-settings.json']) {
    assert.ok(!fs.readFileSync(file(name)).includes(tokenFor('ana')), name)
  }

  await db.init(app)
  assert.strictEqual(db.getItems(100).length, 3, 'igual tras reiniciar')
})

test('actualizar cuando ya había base de la cuenta une ambas sin duplicar', async () => {
  reset()
  await writeOldDatabase('copyfy-v2.sqlite', { token: tokenFor('ana'), items: [['viejo'], ['compartido', 'text', 'x']], deviceId: 'local-a' })
  await writeOldDatabase('copyfy-ana.sqlite', { items: [['nuevo'], ['compartido', 'text', 'x']], deviceId: 'local-b' })
  await db.init(app)
  assert.deepStrictEqual(values().sort(), ['compartido', 'nuevo', 'viejo'])
  assert.ok(db.getItems(100, 0, { deviceId: 'local-b' }).some((i) => i.value === 'viejo'), 'pasa al equipo actual')
})

test('actualizar con la base dañada recupera el respaldo', async () => {
  reset()
  await writeOldDatabase('copyfy-v2.sqlite.bak', { token: tokenFor('ana'), items: [['a salvo']] })
  fs.writeFileSync(file('copyfy-v2.sqlite'), 'esto no es una base')
  await db.init(app)
  assert.deepStrictEqual(values(), ['a salvo'])
  assert.strictEqual(db.getSettings().activeUserId, 'ana')
})

test('cada cuenta ve solo su historial', async () => {
  reset()
  await db.init(app)
  db.insertItem('antes de entrar')
  await db.switchUserDatabase(app, 'ana')
  assert.deepStrictEqual(values(), ['antes de entrar'], 'lo anónimo pasa a la primera cuenta')
  db.insertItem('secreto de ana')
  await db.switchUserDatabase(app, null)
  assert.deepStrictEqual(values(), [])
  db.insertItem('sin cuenta')
  await db.switchUserDatabase(app, 'beto')
  assert.deepStrictEqual(values(), [], 'una segunda cuenta no recibe nada ajeno')
  await db.switchUserDatabase(app, 'ana')
  assert.deepStrictEqual(values().sort(), ['antes de entrar', 'secreto de ana'])
  await db.init(app)
  assert.strictEqual(db.getSettings().activeUserId, 'ana', 'al reiniciar abre la última cuenta')
})

test('si la base de otra cuenta no se puede leer, sigue la actual', async () => {
  reset()
  await db.init(app)
  await db.switchUserDatabase(app, 'ana')
  db.insertItem('sigo aquí')
  fs.mkdirSync(file('copyfy-beto.sqlite'))
  await assert.rejects(db.switchUserDatabase(app, 'beto'))
  assert.deepStrictEqual(values(), ['sigo aquí'])
  assert.strictEqual(db.getSettings().activeUserId, 'ana')
})

test('cambiar de dispositivo se refleja al instante', async () => {
  reset()
  await db.init(app)
  db.getSettings()
  db.registerDevice({ Id: 'otro', OsName: 'darwin', Name: 'Mac', VersionApp: '1' })
  db.setActiveDevice('otro')
  assert.strictEqual(db.getSettings().selectedDeviceId, 'otro')
})

test('borrar solo elimina imágenes propias y sin usar', async () => {
  reset()
  await db.init(app)
  const outside = file('importante.txt')
  fs.writeFileSync(outside, 'x')
  fs.mkdirSync(file('images'))
  const shared = path.join(userData, 'images', 'a.png')
  fs.writeFileSync(shared, 'x')

  db.deleteItem(db.insertItem(`[LOCAL_IMAGE]:${outside}`, 'text').id)
  db.deleteItem(db.insertItem(`[LOCAL_IMAGE]:${outside}`, 'image').id)
  db.deleteItem(db.insertItem(`[LOCAL_IMAGE]:${path.join(userData, 'images', '..', 'importante.txt')}`, 'image').id)
  assert.ok(fs.existsSync(outside))

  const one = db.insertItem(`[LOCAL_IMAGE]:${shared}`, 'image', 'd1')
  const two = db.insertItem(`[LOCAL_IMAGE]:${shared}`, 'image', 'd2')
  db.deleteItem(one.id)
  assert.ok(fs.existsSync(shared), 'otro item la usa')
  db.deleteItem(two.id)
  assert.ok(!fs.existsSync(shared))
})

test('los listados llevan un fragmento y el contenido completo se pide por id', async () => {
  reset()
  await db.init(app)
  const long = 'línea de registro '.repeat(20000)
  const { id } = db.insertItem(long)
  const [row] = db.getItems(10)
  assert.ok(row.value.length <= 300)
  assert.strictEqual(row.size, long.length)
  assert.strictEqual(db.getItem(id).value, long)
})

test('volver a copiar algo lo sube al principio sin duplicarlo', async () => {
  reset()
  await db.init(app)
  db.insertItem('primero', 'text', null, { createdAt: '2020-01-01T00:00:00.000Z' })
  db.insertItem('segundo', 'text', null, { createdAt: '2021-01-01T00:00:00.000Z' })
  assert.deepStrictEqual(values(), ['segundo', 'primero'])
  db.insertItem('primero')
  assert.deepStrictEqual(values(), ['primero', 'segundo'])
})

test('la búsqueda acierta después de borrar el historial', async () => {
  reset()
  await db.init(app)
  for (let i = 0; i < 20; i++) db.insertItem(`relleno ${i}`)
  db.setFavorite(db.insertItem('contrato firmado').id, true)
  db.setFavorite(db.insertItem('receta de pan').id, true)
  db.clearAll({ keepFavorites: true })
  assert.deepStrictEqual(db.getItems(10, 0, { search: 'receta' }).map((i) => i.value), ['receta de pan'])
})
