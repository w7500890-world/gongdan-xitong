import { closeSync, constants, openSync } from 'node:fs'
import { Database, postgres } from './database.ts'
import { advanceUpdate, claimUpdate, heartbeat } from './updates.ts'
import type { Stage } from '../shared/updates.ts'

const [mode,job,phase,latest='']=process.argv.slice(2)
const db=new Database(postgres())
try {
  if(mode==='poll') {
    const claim=await db.transaction(()=>claimUpdate(db))
    closeSync(openSync(heartbeat,constants.O_CREAT|constants.O_WRONLY|constants.O_TRUNC|constants.O_NOFOLLOW,0o600))
    console.log(JSON.stringify(claim))
  } else if(mode==='report') await db.transaction(()=>advanceUpdate(db,job,phase as Stage,latest))
  else throw Error('Invalid bridge mode')
} finally { await db.close() }
