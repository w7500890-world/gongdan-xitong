import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { Database, postgres } from './database.ts'
import { importSQLite } from './migrate.ts'
import { resolve } from 'node:path'
import { AdminAuth, Sub2Api } from './auth.ts'
import { unifiedServer } from './http.ts'
import { startMailer } from './notifications.ts'
import { Store } from './store.ts'

const dir = resolve(process.env.DATA_DIR || '.data')
mkdirSync(dir, { recursive: true })
function adminPassword() {
  const file = process.env.ADMIN_PASSWORD_FILE
  return file ? readFileSync(file, 'utf8').trim() : process.env.ADMIN_PASSWORD || ''
}
const api = new Sub2Api(process.env.SUB2API_API_BASE || '',process.env.CLIENT_TRUSTED_PROXY)
const admin=new AdminAuth(adminPassword(),process.env.TICKETS_ADMIN||'',process.env.TICKETS_ADMIN_PATH||'')
const db=new Database(postgres())
const legacy=resolve(dir,'tickets.sqlite')
const store=await Store.open(db,admin.loginName,process.env.SMTP_SECRET_KEY||'',async()=>{
  if(existsSync(legacy))await importSQLite(db,legacy)
})
const server = unifiedServer(store,api,admin,api.proxy)
const stopMailer = startMailer(store.notifications)
const port = Number(process.env.PORT || 8787)
server.listen(port,process.env.HOST || '127.0.0.1',() => console.log(`Tickets listening on ${port}`))
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(async () => { await stopMailer(); await store.db.close() }))
}
