import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../server/store.ts'
import { AdminAuth, Sub2Api } from '../server/auth.ts'
import { makeServer, unifiedServer } from '../server/http.ts'

export async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Missing port')
  return `http://127.0.0.1:${addr.port}`
}

export async function fixture(unified=false) {
  const path = join(tmpdir(), `ticket-test-${randomUUID()}.sqlite`)
  const password = randomUUID()
  const revoked=new Set<string>()
  let verifications=0
  const upstream = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    const key = req.headers.authorization?.split(' ')[1]
    if (key === 'redirect') {
      res.writeHead(302, { Location: '/api/v1/auth/me' }).end()
      return
    }
    if (req.url==='/api/v1/auth/me') {
      verifications++
      if (key === 'rate') return void res.writeHead(429).end('{}')
      if (key === 'offline') return void res.writeHead(503).end('{}')
      if (key === 'incomplete') return void res.end(JSON.stringify({code:0,data:{id:1}}))
      if (key === 'bad-id') return void res.end(JSON.stringify({code:0,data:{id:0,status:'active'}}))
      if (key === 'expired') return void res.end(JSON.stringify({code:401,data:{id:1,status:'active'}}))
      if (key === 'other') return void res.end(JSON.stringify({code:1,data:{id:1,status:'active'}}))
    }
    if (!key || revoked.has(key) || (key !== 'alice' && key !== 'bob' && key !== 'disabled')) {
      res.writeHead(401).end('{}')
      return
    }
    const id = key === 'bob' ? 2 : 1
    const status = key === 'disabled' ? 'disabled' : 'active'
    if (req.url === '/api/v1/auth/me') {
      res.end(JSON.stringify({ code: 0, data: { id, status, role: 'admin', username: key, email: key + '@example.test' } }))
    } else if (req.url === '/api/v1/usage?page=1&page_size=10') {
      const row = { model: 'test-model', request_id: 'req_example', created_at: '2026-01-07T01:02:03Z', api_key: 'private' }
      res.end(JSON.stringify({ code: 0, data: { items: [{ ...row, user_id: 1 }, { ...row, user_id: 2 }] } }))
    } else res.writeHead(404).end('{}')
  })
  const base = await listen(upstream)
  const clientStore = new Store(path)
  const adminStore = new Store(path)
  const api=new Sub2Api(base + '/api/v1')
  const client = unified ? unifiedServer(clientStore,api,new AdminAuth(password)) : makeServer(clientStore, { role: 'client', api })
  const admin = unified ? client : makeServer(adminStore, { role: 'admin', admin: new AdminAuth(password) })
  const clientURL = await listen(client)+(unified?'/tickets':'')
  const adminURL = unified ? clientURL+'/admin' : await listen(admin)
  return {
    password, clientURL, adminURL, revoked, verifications:()=>verifications,
    async close() {
      await Promise.all([...new Set([client, admin, upstream])].map(s => new Promise<void>(done => {
        s.close(() => done())
        s.closeAllConnections()
      })))
      clientStore.db.close()
      adminStore.db.close()
      unlinkSync(path)
    },
  }
}
