import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createHmac, randomBytes } from 'node:crypto'
import { AdminAuth, customerSession, deviceLifetime, sourceIP, type Sub2Api } from './auth.ts'
import { mount } from './entry.ts'
import { HttpError, readBody, readObject, readForm, replyInput, ticketInput } from './input.ts'
import { check, memberHash, permit } from './operations.ts'
import { report } from './reports.ts'
import { queueUpdate, updateAdmin, updateStatus } from './updates.ts'
import { PAGE_SIZE } from '../shared/tickets.ts'
import type { Store } from './store.ts'

type Client = { role: 'client'; api: Pick<Sub2Api, 'verify'>; preview?: boolean; menuOnly?: boolean }
type Desk = { role: 'admin'; admin: AdminAuth; api?: Pick<Sub2Api, 'verify'> }
type Auth = Client | Desk
type App = { role:'app'; client:Client; desk:Desk; proxy:string }

const signingKey = randomBytes(32)
async function listTag(store: Store, identity: unknown, search: string) {
  const generation = (await store.db.prepare('SELECT generation FROM ticket_meta WHERE id=1').get())!.generation
  const state = JSON.stringify([identity,search,generation])
  return (until: number) => `"${until}.${createHmac('sha256',signingKey).update(state).update(String(until)).digest('base64url')}"`
}

function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

const assetTypes = { js: 'text/javascript', css: 'text/css', woff: 'font/woff', ttf: 'font/ttf' }

function deskDevice(req:IncomingMessage, res:ServerResponse) {
  const menu = req.headers['x-ticket-embedded']==='1'
  const hostToken = String(req.headers['x-ticket-host-token'] || '')
  const cookies = req.headers.cookie?.split(';').map(part=>part.trim()) || []
  function read(name:string) {
    const token = cookies.find(part=>part.startsWith(name+'='))?.slice(name.length+1) || ''
    return /^[a-f0-9]{64}$/.test(token) ? token : ''
  }
  // A legacy menu device is still bound to its verified host user. Never fall
  // back to a second account when the new shared cookie is present.
  const current = read('ticket_desk'), legacy = read('ticket_menu')
  const value = current || (hostToken ? legacy : '')
  const host = req.headers.host || ''
  const local = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host)
  const secure = !local || req.headers['x-forwarded-proto']==='https'
  function sameOrigin() {
    const site = req.headers['sec-fetch-site']
    const origin = req.headers.origin
    const expected = `${secure?'https':'http'}://${host}`
    if ((!site && !origin) || (site && site!=='same-origin') || (origin && origin!==expected)) throw new HttpError(403,'forbidden')
  }
  // The browser's default path is the external desk API directory, including any proxy prefix.
  async function replace(desk:Desk,store:Store,token='') {
    if (!token && !current && !legacy) return
    await desk.admin.forget(current,store.db)
    await desk.admin.forget(legacy,store.db)
    const flags=`HttpOnly; SameSite=Strict${secure?'; Secure':''}`
    const headers=[`ticket_desk=${token}; Max-Age=${token?deviceLifetime:0}; ${flags}`]
    if (legacy) headers.push(`ticket_menu=; Max-Age=0; ${flags}`)
    res.setHeader('Set-Cookie',headers)
  }
  async function hostUser(desk:Desk, store:Store) {
    if (!menu && !hostToken) return 0
    if (!desk.api || !hostToken) throw new HttpError(401,'auth')
    const actor = await desk.api.verify(hostToken,req)
    await customerSession(store.db,hostToken,actor.id).check()
    return actor.id
  }
  return {value,hostToken,sameOrigin,replace,hostUser,hasCookie:!!(current || legacy),menu}
}

async function sendPage(res: ServerResponse, path: string, auth: Auth) {
  const root = new URL(`../dist/${auth.role}/`, import.meta.url)
  if (path === '/') {
    const template = await readFile(new URL('index.html', root), 'utf8')
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(template.replace('__DEMO__', String(auth.role === 'client' && !!auth.preview))
      .replace('__MENU_ONLY__', String(auth.role === 'client' && !!auth.menuOnly)))
    return
  }
  const ext = /^\/assets\/[\w.-]+\.(\w+)$/.exec(path)?.[1]
  if (!ext || !Object.hasOwn(assetTypes, ext)) throw new HttpError(404, 'notFound')
  const bytes = await readFile(new URL(path.slice(1), root)).catch(() => { throw new HttpError(404, 'notFound') })
  res.setHeader('Content-Type', assetTypes[ext as keyof typeof assetTypes])
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  res.end(bytes)
}

async function handle(store: Store, auth: Auth, req: IncomingMessage, res: ServerResponse, url: URL, ip: string) {
  const path = url.pathname
  const get = req.method === 'GET'
  const post = req.method === 'POST'
  if (get && path === '/healthz') {
    await store.db.prepare('SELECT id FROM tickets LIMIT 1').get()
    return json(res, { ok: true })
  }
  if (!path.startsWith('/api/') && get) return sendPage(res, path, auth)
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] || ''
  const loginRequest = post && path === '/api/login'
  const restoreRequest = post && path === '/api/restore'
  if (!token && (auth.role === 'admin' ? !loginRequest && !restoreRequest : !auth.preview)) throw new HttpError(401,'auth')
  if (req.headers['x-ticket-request'] !== '1') throw new HttpError(403, 'forbidden')
  const device = auth.role==='admin' ? deskDevice(req,res) : undefined
  const verifyDesk = async () => {
    if (auth.role!=='admin') throw new HttpError(403,'forbidden')
    if (token.startsWith('device.') && device?.menu && !device.hostToken) throw new HttpError(401,'auth')
    return auth.admin.verify(token,store.db,device?.value,device?.hostToken)
  }
  if (restoreRequest && auth.role==='admin' && device) {
    device.sameOrigin()
    if (!device.value) return json(res,{key:''})
    try {
      const uid = await device.hostUser(auth,store)
      const key = await auth.admin.restore(device.value,store.db,uid,device.hostToken)
      return json(res,{key})
    } catch (e) {
      if (!(e instanceof HttpError && e.status===401)) throw e
      return json(res,{key:''})
    }
  }
  if (loginRequest && auth.role === 'admin' && device) {
    const remember = req.headers['x-ticket-remember']==='1'
    if (remember || device.hasCookie) device.sameOrigin()
    const login = String(req.headers['x-ticket-login'] || '').trim().toLowerCase()
    check(/^[a-z0-9_.@-]{2,48}$/.test(login))
    const password = (await readBody(req, 1024)).toString('utf8')
    const key = await auth.admin.login(password, ip, login, store.db).catch(async e => {
      if (e instanceof HttpError && e.status === 401) {
        await store.db.prepare('INSERT INTO audit(operator,event,target,detail,time) VALUES(?,?,?,?,?)')
          .run('未认证', '登录失败', login, '', Date.now())
      }
      throw e
    })
    try {
      const uid = remember ? await device.hostUser(auth,store) : 0
      const staff = await auth.admin.verify(key,store.db)
      const saved = remember ? await auth.admin.remember(key,store.db,uid,device.hostToken) : null
      await device.replace(auth,store,saved?.cookie)
      await store.ops.audit(staff,'登录',login,remember?'保持登录 30 天':'')
      return json(res,{key:saved?.key || key})
    } catch (e) { auth.admin.logout(key); throw e }
  }
  const actor = auth.role === 'admin' ? await verifyDesk() : await auth.api.verify(token,req)
  if (actor.role !== auth.role) throw new HttpError(403,'forbidden')
  const hint = req.headers['x-ticket-expected-user']
  if (auth.role === 'client' && hint !== undefined && hint !== String(actor.id)) throw new HttpError(401,'accountMismatch')
  const session = auth.role === 'client' && !auth.preview ? customerSession(store.db,token,actor.id) : null
  if (post && path === '/api/logout' && session) {
    await session.revoke()
    return json(res,{ok:true})
  }
  await session?.check()
  if (get && path==='/api/session' && actor.role==='client') return json(res,{id:actor.id})
  if (post && path === '/api/logout' && auth.role === 'admin') {
    auth.admin.logout(token)
    if (device?.value && token.startsWith('device.')) {
      await device.replace(auth,store)
    }
    await store.ops.audit(actor, '退出', '后台')
    return json(res, { ok: true })
  }
  if (get && path==='/api/notices') return json(res,await store.notifications.feed(actor,url.searchParams.get('after')))
  if (path.startsWith('/api/desk/')) {
    if (auth.role !== 'admin') throw new HttpError(403,'forbidden')
    const op = path.slice('/api/desk/'.length)
    if (get && op === 'session') return json(res, { ok: true })
    if (op==='update') {
      updateAdmin(actor)
      if (get) return json(res,await updateStatus(store.db))
      if (!post) throw new HttpError(405,'invalid')
      device!.sameOrigin()
      const data=await readObject(req)
      check(Object.keys(data).every(key=>key==='action' || (data.action==='install' && key==='target')))
      updateAdmin(await verifyDesk())
      return json(res,await store.transaction(async()=>queueUpdate(store.ops,await verifyDesk(),data.action,data.target)),202)
    }
    if (get && op === 'context') return json(res, await store.ops.context(actor))
    if (get && op === 'rules') return json(res,await store.governance.list(actor,url.searchParams))
    if (get && op === 'mail') return json(res,await store.notifications.state(actor))
    if (get && op === 'report') return json(res, await report(store.db, url.searchParams))
    if (get && op === 'audit') {
      permit(actor,true)
      const q = (url.searchParams.get('q') || '').trim().slice(0,120)
      const page = Math.min(1000000, Math.max(1, parseInt(url.searchParams.get('page') || '') || 1))
      const where = q ? ` FROM audit WHERE strpos(lower(operator||' '||event||' '||target||' '||detail),lower(?))>0` : ' FROM audit'
      const args=q?[q]:[]
      const items = await store.db.prepare('SELECT *'+where+' ORDER BY id DESC LIMIT ? OFFSET ?').all(...args, PAGE_SIZE, (page-1)*PAGE_SIZE)
      const total = (await store.db.prepare('SELECT count(*) n'+where).get(...args))!.n
      return json(res, { items, total })
    }
    if (post) {
      const data = await readObject(req)
      if (op==='mail' && data.smtp!==undefined) device!.sameOrigin()
      const hash = op === 'member' ? await memberHash(actor,data) : null
      await verifyDesk()
      if (op === 'batch') await store.batch(actor,data)
      else await store.configure(actor,op,data,hash)
      return json(res,{ ok: true })
    }
    throw new HttpError(404,'notFound')
  }
  if (path === '/api/tickets') {
    if (get) {
      const tag = url.searchParams.get('export') !== '1' ? await listTag(store,[actor,ip],url.search) : null
      const previous = req.headers['if-none-match']
      if (tag && previous) {
        const until = Number(/^"(\d+)\./.exec(previous)?.[1])
        if ((until === 0 || until > Date.now()) && previous === tag(until)) {
          res.writeHead(304,{ ETag:previous })
          return res.end()
        }
      }
      const list = await store.list(actor, url.searchParams, ip)
      if (tag) res.setHeader('ETag',tag(list.nextDeadline ?? 0))
      if (actor.role === 'admin' && url.searchParams.get('export') === '1') await store.ops.audit(actor, '导出工单', `${list.total} 条`)
      return json(res, list)
    }
    if (post && actor.role === 'client') {
      const input = await ticketInput(await readForm(req))
      await session?.check()
      const id = await store.create(actor,input,Date.now(),ip)
      return json(res, await store.detail(actor, id), 201)
    }
  }
  const match = /^\/api\/tickets\/(\d{8}-[A-Z0-9]{6})(?:\/(reply|close|reopen|process|preferences|files\/\d+))?$/.exec(path)
  if (!match) throw new HttpError(404, 'notFound')
  const [, id, action] = match
  const recent = url.searchParams.get('recent') === '1'
  if (get && !action) {
    const before = recent && url.searchParams.has('before') ? Number(url.searchParams.get('before')) : undefined
    return json(res, await store.detail(actor,id,recent,before))
  }
  if (post && action === 'preferences') {
    const preferences = await readObject(req)
    await session?.check()
    await store.preference(actor,id,preferences)
    return json(res,{ ok:true })
  }
  if (get && action.startsWith('files/')) {
    const file = await store.file(actor, id, Number(action.slice(6)))
    if (actor.role === 'admin') await store.ops.audit(actor,'下载附件',id,file.name)
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll("'", '%27')}`,
    })
    return res.end(file.bytes)
  }
  if (!post) throw new HttpError(405, 'invalid')
  if (action !== 'reply' && action !== 'close' && action !== 'reopen' && action !== 'process') throw new HttpError(404,'notFound')
  let version: number | undefined
  if (actor.role === 'admin') {
    permit(actor)
    const header = req.headers['if-match']
    if (header !== undefined) {
      check(/^"\d+"$/.test(header))
      version = Number(header.slice(1,-1))
    }
  }
  const reply = action === 'reply' ? await replyInput(await readForm(req)) : undefined
  if (auth.role === 'admin') await verifyDesk()
  await session?.check()
  await store.change(actor,id,action,reply,Date.now(),version,ip)
  return json(res, await store.detail(actor, id, recent))
}

export function unifiedServer(store: Store, api: Client['api'], admin: AdminAuth, proxy = '', preview = false) {
  return makeServer(store,{ role:'app',proxy,client:{role:'client',api,preview,menuOnly:!preview},
    desk:{role:'admin',admin,api} })
}

export function makeServer(store: Store, app: Auth | App) {
  if (app.role !== 'client' && !((app.role === 'app' ? app.desk : app).admin instanceof AdminAuth)) throw new Error('后台必须配置登录认证')
  return createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    try {
      const url = new URL('http://localhost' + (req.url || '/'))
      const sameOriginFrame = req.headers['sec-fetch-dest'] === 'iframe' && req.headers['sec-fetch-site'] === 'same-origin'
      let auth: Auth
      if (app.role === 'app') {
        const base = app.desk.admin.path
        // The proxy drops menu query strings. Never treat URL flags or a token
        // as proof that a top-level browser navigation came from the menu.
        if (app.client.menuOnly && (url.pathname === mount || url.pathname === mount.slice(0,-1))) {
          res.setHeader('Vary','Sec-Fetch-Dest, Sec-Fetch-Site')
          if (!sameOriginFrame) {
            res.setHeader('X-Frame-Options','DENY')
            res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'")
            res.writeHead(403,{'Content-Type':'text/plain; charset=utf-8'})
            return res.end('请从 Sub2API 自定义菜单打开工单。\nOpen Tickets from the Sub2API menu.')
          }
        }
        if (url.pathname === mount.slice(0,-1) || url.pathname === base.slice(0,-1)) {
          // Resolve the admin directory under the public prefix, even if Nginx rewrites it.
          const directory = url.pathname.slice(url.pathname.lastIndexOf('/')+1)
          if (url.pathname === base.slice(0,-1)) {
            // Never echo a Sub2API bearer token in Location.
            url.searchParams.delete('token')
            url.searchParams.delete('src_url')
          }
          res.writeHead(307,{ Location:`./${directory}/${url.search}` })
          return res.end()
        }
        if (url.pathname.startsWith(base)) {
          auth = app.desk
          url.pathname = url.pathname.slice(base.length-1)
        } else if (url.pathname.startsWith(mount)) {
          auth = app.client
          url.pathname = url.pathname.slice(mount.length-1)
        } else if (url.pathname === '/healthz') auth = app.client
        else throw new HttpError(404,'notFound')
      } else auth = app
      // Only the desk HTML in a same-origin iframe may be framed. Menu parameters
      // are not proof of origin and never authorize access to the desk API.
      const deskPage = app.role === 'app' && auth.role === 'admin' && req.method === 'GET' && url.pathname === '/'
      if (deskPage) res.setHeader('Vary', 'Sec-Fetch-Dest, Sec-Fetch-Site')
      const allowFrame = auth.role === 'client' || (deskPage && sameOriginFrame)
      res.setHeader('X-Frame-Options', allowFrame ? 'SAMEORIGIN' : 'DENY')
      res.setHeader('Content-Security-Policy', `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors ${allowFrame ? "'self'" : "'none'"}; object-src 'none'; base-uri 'none'; form-action 'none'`)
      const ip = sourceIP(req,app.role === 'app' ? app.proxy : '')
      await handle(store, auth, req, res,url,ip)
    } catch (e) {
      if (res.headersSent) return res.destroy()
      if (e instanceof HttpError) return json(res, { error: e.message }, e.status)
      // Do not log request URLs, bodies or auth headers: iframe navigation can include a token.
      console.error('Request failed', (e as NodeJS.ErrnoException).code || 'internal')
      json(res, { error: 'internal' }, 500)
    }
  })
}
