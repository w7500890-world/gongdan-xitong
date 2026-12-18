import { backup, DatabaseSync } from 'node:sqlite'
import { createReadStream, createWriteStream, existsSync, linkSync, mkdirSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'

const mode = process.argv[2]
const dir = resolve(process.env.DATA_DIR || '.data')
const live = resolve(dir, 'tickets.sqlite')
const snapshot = resolve(dir, `snapshot-${randomUUID()}.sqlite`)

function validate(file: string) {
  const db = new DatabaseSync(file, { readOnly:true })
  try {
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('SQLite integrity check failed')
    }
    db.prepare('SELECT id, userId, version FROM tickets LIMIT 1').get()
    db.prepare('SELECT id, ticket, action FROM messages LIMIT 1').get()
    db.prepare('SELECT id, message FROM files LIMIT 1').get()
  } finally { db.close() }
}

if (mode !== 'backup' && mode !== 'restore') throw new Error('Usage: node server/maintenance.ts backup|restore')
mkdirSync(dir, { recursive: true, mode: 0o700 })
try {
  if (mode === 'backup') {
    const db = new DatabaseSync(live, { readOnly: true })
    try { await backup(db, snapshot) } finally { db.close() }
    validate(snapshot)
    // stdout is a binary stream. Diagnostics must go to stderr.
    await pipeline(createReadStream(snapshot), process.stdout)
  } else {
    if (['','-wal','-shm','-journal'].some(s => existsSync(live+s))) throw new Error('Restore requires an empty data volume')
    await pipeline(process.stdin,createWriteStream(snapshot,{ flags:'wx', mode:0o600 }))
    validate(snapshot)
    // No overwrite even when another process initializes the database during validation.
    linkSync(snapshot,live)
    console.error('SQLite restore verified')
  }
} finally {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(snapshot + suffix)) unlinkSync(snapshot + suffix)
  }
}
