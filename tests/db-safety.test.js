const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const db = require('../db');

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copyfy-db-test-'));
  const fakeApp = {
    isPackaged: false,
    getPath: () => tmpDir,
  };

  try {
    // 1. Initialize fresh DB and insert an item
    await db.init(fakeApp);
    const inserted = db.insertItem('secret-history-item', 'text', 'dev-1');
    assert(inserted && inserted.id, 'Item should be inserted');
    db.flushPersist();

    const dbPath = path.join(tmpDir, 'copyfy-v2.sqlite');
    const bakPath = `${dbPath}.bak`;
    assert(fs.existsSync(dbPath), 'DB file should exist');

    // Insert second item and flush so .bak has at least the first item
    db.insertItem('second-item', 'text', 'dev-1');
    db.flushPersist();
    assert(fs.existsSync(bakPath), '.bak file should exist after second persist');

    // 2. Corrupt header of DB file and re-init -> should preserve .corrupted.* and recover from .bak
    const buf = fs.readFileSync(dbPath);
    const corrupted = Buffer.from(buf);
    corrupted.write('XXXXCORRUPTEDXXXX', 0, 'utf8');
    fs.writeFileSync(dbPath, corrupted);

    await db.init(fakeApp);
    const files = fs.readdirSync(tmpDir);
    assert(files.some((f) => f.startsWith('copyfy-v2.sqlite.corrupted.')), 'Corrupted DB should be backed up');
    const items = db.getItems(20, 0, {});
    assert(items.length >= 1, 'History should be recovered from .bak');
    assert(items.some((i) => (i.value || i.Value) === 'secret-history-item'), 'First item should survive corruption');

    console.log('PASS: DAT-01 DB safety & recovery tests passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
