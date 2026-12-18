import { DatabaseSync } from 'node:sqlite'
import { closeSync, constants, openSync } from 'node:fs'
import { resolve } from 'node:path'
import { advanceUpdate, claimUpdate, heartbeat } from './updates.ts'
import type { Stage } from '../shared/updates.ts'

const [mode,job,phase,latest='']=process.argv.slice(2)
const db=new DatabaseSync(resolve(process.env.DATA_DIR || '.data','tickets.sqlite'))
try {
  db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
  if(mode==='poll') {
    // Touch a separate file, not the shared DB: idle polls must not invalidate ticket ETags.
    closeSync(openSync(heartbeat,constants.O_CREAT|constants.O_WRONLY|constants.O_TRUNC|constants.O_NOFOLLOW,0o600))
    const claim=claimUpdate(db)
    db.exec('COMMIT')
    console.log(JSON.stringify(claim))
  } else if(mode==='report') {
    advanceUpdate(db,job,phase as Stage,latest)
    db.exec('COMMIT')
  } else throw Error('Invalid bridge mode')
} finally { db.close() }
