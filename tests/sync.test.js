const assert = require('assert')
const http = require('http')
const test = require('node:test')
const { app } = require('./electron-mock')

// Servidor de prueba con las mismas reglas de versión que el backend
const store = new Map()
let clock = Date.now() + 60000
let onRequest = null
const stamp = () => new Date((clock += 1000)).toISOString()

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (d) => { body += d })
  req.on('end', async () => {
    const url = new URL(req.url, 'http://x')
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    }
    if (onRequest) await onRequest(req, url)
    const id = url.pathname.split('/')[2]
    const item = store.get(id)
    if (req.method === 'PUT') {
      const data = JSON.parse(body)
      if (item?.deleted) return send(410, {})
      if (item && data.baseVersion !== item.version) return send(409, { errors: { currentItem: item } })
      const next = { ...item, ...data, version: item ? item.version + 1 : 1, updatedAt: stamp(), deleted: false }
      store.set(id, next)
      return send(200, { data: { item: next } })
    }
    if (req.method === 'GET' && url.pathname === '/clipboard') {
      const cursor = url.searchParams.get('cursor') || ''
      const items = [...store.values()]
        .filter((i) => i.deviceId === url.searchParams.get('deviceId') && `${i.updatedAt}|${i.id}` > cursor)
        .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1))
      const last = items.at(-1)
      return send(200, { data: { items, hasMore: false, nextCursor: last ? `${last.updatedAt}|${last.id}` : cursor || null } })
    }
    if (req.method === 'DELETE' && url.pathname === '/clipboard') {
      const keep = url.searchParams.get('keepFavorites') === 'true'
      for (const i of store.values()) if (!keep || !i.favorite) Object.assign(i, { deleted: true, value: null, version: i.version + 1, updatedAt: stamp() })
      return send(200, { data: {} })
    }
    return send(200, { data: {} })
  })
})

const tokenFor = (sub) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.f`
let db, engine, daemon

test.before(async () => {
  await new Promise((r) => server.listen(0, r))
  require('../config').BACKEND_URL = `http://127.0.0.1:${server.address().port}`
  db = require('../db')
  await db.init(app)
  daemon = require('../backend/BackendDaemon').BackendDaemon.getInstance()
  engine = require('../backend/SyncEngine').SyncEngine.getInstance()
  engine.networkMonitor.destroy()
  engine.networkMonitor.isOnline = () => true
})
test.beforeEach(async () => {
  onRequest = null
  store.clear()
  await daemon.logout()
  await daemon.startSession(tokenFor(`u${Math.random().toString(36).slice(2)}`), 'r')
})
test.after(() => { server.close(); setImmediate(() => process.exit()) })

test('cambios sucesivos de un mismo item llegan todos', async () => {
  const { id } = db.insertItem('hola')
  await engine.syncNow()
  for (const favorite of [true, false, true]) {
    db.setFavorite(id, favorite)
    await engine.syncNow()
    assert.strictEqual(store.get(id).favorite, favorite)
  }
  assert.strictEqual(db.countPendingItems(), 0)
})

test('conflicto: gana la edición más reciente, en ambos sentidos', async () => {
  const { id } = db.insertItem('hola')
  await engine.syncNow()

  // El otro equipo cambió después: se acepta lo suyo
  db.setFavorite(id, true)
  Object.assign(store.get(id), { favorite: false, version: 5, updatedAt: stamp() })
  await engine.syncNow()
  assert.strictEqual(db.getItem(id).favorite, false)
  assert.strictEqual(db.getItem(id).version, 5)

  // El otro equipo cambió antes: se sube lo local
  Object.assign(store.get(id), { version: 9, updatedAt: new Date(Date.now() - 60000).toISOString() })
  db.setFavorite(id, true)
  await engine.syncNow()
  assert.strictEqual(store.get(id).favorite, true)
  assert.strictEqual(store.get(id).version, 10)
  assert.strictEqual(db.countPendingItems(), 0)
})

test('un cambio hecho mientras se sube no se pierde', async () => {
  const { id } = db.insertItem('hola')
  await engine.syncNow()
  db.setFavorite(id, true)
  await new Promise((r) => setTimeout(r, 5))
  onRequest = (req) => { if (req.method === 'PUT') { onRequest = null; db.setFavorite(id, false) } }
  await engine.syncNow()
  await engine.syncNow()
  assert.strictEqual(db.getItem(id).favorite, false)
  assert.strictEqual(store.get(id).favorite, false)
})

test('se sube lo copiado aquí aunque se esté viendo otro dispositivo', async () => {
  db.registerDevice({ Id: 'mac', OsName: 'darwin', Name: 'Mac', VersionApp: '1' })
  db.setActiveDevice('mac')
  const saved = daemon.saveClipboardItem('copiado en este PC', 'text')
  await engine.syncNow()
  assert.ok(store.has(saved.id))
  assert.strictEqual(engine.getStats().itemsPending, 0)
})

test('cambiar de cuenta a mitad de un ciclo no mezcla historiales', async () => {
  db.insertItem('de la primera cuenta')
  let release
  const reached = new Promise((r) => {
    onRequest = (req) => {
      if (req.method !== 'GET') return
      onRequest = null
      r()
      return new Promise((go) => { release = go })
    }
  })
  store.set('ajeno', { id: 'ajeno', type: 'text', value: 'privado', deviceId: db.getSettings().localDeviceId, version: 1, updatedAt: stamp() })
  const running = engine.syncNow()
  await reached
  await daemon.logout()
  await daemon.startSession(tokenFor('segunda'), 'r2')
  release()
  await running
  assert.deepStrictEqual(db.getItems(10), [])
})

test('borrar el historial usa una sola petición y respeta favoritos', async () => {
  const keep = db.insertItem('guardar')
  for (let i = 0; i < 30; i++) db.insertItem(`item ${i}`)
  await engine.syncNow()
  db.setFavorite(keep.id, true)
  let deletes = 0
  onRequest = (req) => { if (req.method === 'DELETE') deletes++ }
  db.clearAll({ keepFavorites: true })
  await engine.clearRemote(true)
  assert.strictEqual(deletes, 1)
  assert.deepStrictEqual([...store.values()].filter((i) => !i.deleted).map((i) => i.value), ['guardar'])
  assert.strictEqual(db.countPendingItems(), 0)
})
