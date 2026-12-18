import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { testStore } from '../tests/database.ts'
import { AdminAuth } from '../server/auth.ts'
import { makeServer } from '../server/http.ts'

// Synthetic data only. Both servers share an isolated, short-lived in-memory DB.
const store = await testStore()
const password = randomUUID()
const admin = makeServer(store, { role: 'admin', admin: new AdminAuth(password,'qa_owner','admin') })
const client = makeServer(store, { role: 'client', api: {
  async verify() { return { id: 1, name: 'bench', email: '', role: 'client' } },
} })
async function start(server: typeof admin) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Missing port')
  return `http://127.0.0.1:${addr.port}/api/`
}
const baseHeaders = { 'x-ticket-request':'1' }
async function measure(label: string, url: string, key: string, conditional = false) {
  const samples: number[] = []
  let etag = '', bytes = 0, hits = 0
  for (let i = -3; i < 20; i++) {
    const headers = new Headers({ ...baseHeaders, authorization: 'Bearer '+key })
    if (conditional && etag) headers.set('if-none-match',etag)
    const start = performance.now()
    const res = await fetch(url,{ headers })
    if (!res.ok && res.status !== 304) throw new Error('HTTP '+res.status)
    bytes = (await res.arrayBuffer()).byteLength
    const ms = performance.now() - start
    etag = res.headers.get('etag') || etag
    if (i >= 0) { samples.push(ms); hits += Number(res.status === 304) }
  }
  samples.sort((a,b) => a-b)
  console.log(label, { p50ms: +samples[9].toFixed(3), p95ms: +samples[18].toFixed(3), bytes, hits })
}
try {
  const now = Date.now()
  await store.db.exec(`
    BEGIN;
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<60000)
    INSERT INTO tickets SELECT '20260101-'||lpad(i::text,6,'0'),i,'Sample','test@example.test','API request '||i,
      'api','normal',CASE i%3 WHEN 0 THEN 'closed' WHEN 1 THEN 'open' ELSE 'replied' END,${now}-i*1000,${now}-i*1000,1 FROM seq;
    INSERT INTO ops(ticket,waitingSince,firstDue) SELECT id,CASE WHEN status='open' THEN ${now}-3600000 END,createdAt+14400000 FROM tickets;
    WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<6000)
    INSERT INTO messages(ticket,role,action,text,createdAt) SELECT '20260101-000001',
      CASE i%2 WHEN 0 THEN 'client' ELSE 'admin' END,'reply','diagnostic '||i||repeat('0',180),${now}-6000+i FROM seq;
    COMMIT;`)
  const desk = await start(admin)
  const portal = await start(client)
  const login = await fetch(desk+'login', { method:'POST', headers:{ ...baseHeaders,'x-ticket-login':'qa_owner' }, body:password })
  const { key } = await login.json()
  console.log('Node', process.version, '60,000 tickets, 6,000 messages, 3 warmups + 20 HTTP samples')
  await measure('admin full',desk+'tickets?view=all',key)
  await measure('admin unchanged',desk+'tickets?view=all',key,true)
  await measure('client full thread',portal+'tickets/20260101-000001','bench')
  await measure('client first screen',portal+'tickets/20260101-000001?recent=1','bench')
} finally {
  admin.close(); client.close(); await store.db.close()
}
