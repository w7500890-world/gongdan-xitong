import { mkdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { AdminAuth, Sub2Api } from './auth.ts'
import { unifiedServer } from './http.ts'
import { startMailer } from './notifications.ts'
import { Store } from './store.ts'

const dir = resolve(process.env.DATA_DIR || '.data')
mkdirSync(dir, { recursive: true })
const store = new Store(resolve(dir, 'tickets.sqlite'))
function adminPassword() {
  const file = process.env.ADMIN_PASSWORD_FILE
  return file ? readFileSync(file, 'utf8').trim() : process.env.ADMIN_PASSWORD || ''
}
const api = new Sub2Api(process.env.SUB2API_API_BASE || '',process.env.CLIENT_TRUSTED_PROXY)
const server = unifiedServer(store,api,new AdminAuth(adminPassword()),api.proxy)
const stopMailer = startMailer(store.notifications)
const port = Number(process.env.PORT || 8787)
server.listen(port,process.env.HOST || '127.0.0.1',() => console.log(`Tickets listening on ${port}`))
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(async () => { await stopMailer(); store.db.close() }))
}
