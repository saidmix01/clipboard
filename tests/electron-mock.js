// Sustituto mínimo de Electron para probar la base y la sincronización con Node.
const Module = require('module')
const EventEmitter = require('events')
const fs = require('fs')
const os = require('os')
const path = require('path')

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'copyfy-test-'))
const handlers = {}
const ipcMain = Object.assign(new EventEmitter(), { handle: (channel, fn) => { handlers[channel] = fn } })
const app = Object.assign(new EventEmitter(), {
  isPackaged: false,
  getPath: () => userData,
  getVersion: () => '0.0.0-test',
})
const electron = {
  app,
  ipcMain,
  BrowserWindow: { getAllWindows: () => [] },
  // Cifrado de mentira, solo para distinguir lo cifrado de lo que no
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from([...Buffer.from(s)].map((b) => b ^ 0x5a)),
    decryptString: (b) => Buffer.from([...b].map((x) => x ^ 0x5a)).toString(),
  },
  net: { request: () => { throw new Error('sin red en pruebas') } },
}

const load = Module._load
Module._load = function (name, ...rest) {
  return name === 'electron' ? electron : load.call(this, name, ...rest)
}

process.on('exit', () => fs.rmSync(userData, { recursive: true, force: true }))

module.exports = { userData, app, handlers }
