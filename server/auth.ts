import { createHash, createHmac, randomBytes, timingSafeEqual, scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import { isIP, SocketAddress } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { Level } from '../shared/desk.ts'
import { HttpError } from './input.ts'
import type { Actor, Usage } from '../shared/tickets.ts'

export const support: Actor = { id: 0, name: '管理员', email: '', role: 'admin', level: 'manager' }
const digest = (value: string) => createHash('sha256').update(value).digest()
const derive = promisify(scrypt)
export const deviceLifetime = 30 * 86400
export async function passwordHash(password: string, salt = randomBytes(16).toString('hex')) {
  const hash = await derive(password, salt, 64) as Buffer
  return `${salt}:${hash.toString('hex')}`
}

export class AdminAuth {
  private sessions = new Map<string, { until: number; actor: Actor; revision: number }>()
  private attempts = new Map<string, { count: number; until: number }>()
  private hash: Buffer

  constructor(password: string) {
    if (password.trim().length < 16) throw new Error('ADMIN_PASSWORD 必须至少 16 位')
    this.hash = digest(password)
  }

  async login(password: string, address: string, login: string, db: DatabaseSync) {
    const now = Date.now()
    for (const [ip, entry] of this.attempts) if (entry.until <= now) this.attempts.delete(ip)
    for (const [key, session] of this.sessions) if (session.until <= now) this.sessions.delete(key)
    const attempts = this.attempts.get(address) ?? { count: 0, until: now + 60000 }
    if (attempts.count >= 5) throw new HttpError(429, 'rate')
    attempts.count++
    this.attempts.set(address, attempts)
    let actor = support
    let revision = 0
    if (login === 'admin') {
      if (!timingSafeEqual(this.hash, digest(password))) throw new HttpError(401, 'password')
    } else {
      const row = db.prepare("SELECT * FROM staff WHERE login=? AND enabled=1 AND level IN ('manager','agent')").get(login)
      const stored = String(row?.hash || '')
      const hash = await passwordHash(password, stored.split(':')[0] || undefined)
      if (!row || !timingSafeEqual(digest(hash), digest(stored))) throw new HttpError(401, 'password')
      actor = { id: Number(row.id), role: 'admin', name: String(row.name), email: '', level: row.level as Level }
      revision = Number(row.revision)
    }
    this.attempts.delete(address)
    const key = randomBytes(32).toString('hex')
    this.sessions.set(key, { until: now + 8 * 3600000, actor, revision })
    return key
  }

  // Neither a database fingerprint nor the JS-visible proof authenticates a request
  // without the browser's HttpOnly cookie. Changing ADMIN_PASSWORD invalidates both.
  private fingerprint(cookie: string) {
    return createHmac('sha256',this.hash).update('device:'+cookie).digest()
  }

  private proof(cookie: string, hostToken: string) {
    return 'device.' + createHmac('sha256',this.hash).update('proof:'+cookie+':'+hostToken).digest('hex')
  }

  remember(key: string, db: DatabaseSync, hostUser: number, hostToken: string) {
    const actor = this.verify(key,db)
    const cookie = randomBytes(32).toString('hex')
    const now = Date.now()
    db.prepare('DELETE FROM desk_devices WHERE expires<=?').run(now)
    db.prepare('INSERT INTO desk_devices VALUES(?,?,?,?,?)').run(this.fingerprint(cookie),actor.id,
      this.sessions.get(key)!.revision,hostUser,now + deviceLifetime * 1000)
    this.sessions.delete(key)
    return {cookie,key:this.proof(cookie,hostToken)}
  }

  private device(cookie: string, db: DatabaseSync) {
    const row = db.prepare(`SELECT d.host_user,s.id,s.name,s.level FROM desk_devices d
      JOIN staff s ON s.id=d.staff_id AND s.enabled=1 AND s.level IN ('manager','agent') AND (s.id=0 OR s.revision=d.revision)
      WHERE d.fingerprint=? AND d.expires>?`).get(this.fingerprint(cookie),Date.now())
    if (!row) throw new HttpError(401,'auth')
    return row
  }

  restore(cookie: string, db: DatabaseSync, hostUser: number, hostToken: string) {
    if (this.device(cookie,db).host_user !== hostUser) throw new HttpError(401,'auth')
    return this.proof(cookie,hostToken)
  }

  forget(cookie: string, db: DatabaseSync) {
    if (cookie) db.prepare('DELETE FROM desk_devices WHERE fingerprint=?').run(this.fingerprint(cookie))
  }

  verify(key: string, db: DatabaseSync, cookie = '', hostToken = ''): Actor {
    if (key.startsWith('device.')) {
      if (!cookie || !timingSafeEqual(digest(key),digest(this.proof(cookie,hostToken)))) throw new HttpError(401,'auth')
      const row = this.device(cookie,db)
      if (row.host_user) {
        if (!hostToken) throw new HttpError(401,'auth')
        customerSession(db,hostToken,Number(row.host_user)).check()
      }
      return {id:Number(row.id),role:'admin',name:String(row.name),email:'',level:row.level as Level}
    }
    const session = this.sessions.get(key)
    if (!session || session.until <= Date.now() || (session.actor.id && !db.prepare(
      "SELECT 1 FROM staff WHERE id=? AND revision=? AND enabled=1 AND level IN ('manager','agent')").get(session.actor.id, session.revision))) {
      this.logout(key)
      throw new HttpError(401, 'auth')
    }
    return session.actor
  }

  logout(key: string) { this.sessions.delete(key) }
  revokeAll() { this.sessions.clear() }
}

export function normalizeIP(value: string) {
  if (!isIP(value) || value.includes('%')) return ''
  if (isIP(value) === 4) return value
  return new SocketAddress({ address:value, family:'ipv6' }).address.replace(/^::ffff:(?=\d+\.)/,'')
}

export function sourceIP(req: IncomingMessage, proxy = '') {
  const peer = normalizeIP(req.socket.remoteAddress || '')
  if (!proxy || peer !== proxy) return peer
  const original = req.headers['x-ticket-client-ip']
  const addr = typeof original === 'string' && normalizeIP(original)
  if (!addr) throw new HttpError(400,'invalid')
  return addr
}

// Call only after /auth/me succeeds. Claims can restrict a session, never grant access.
export function customerSession(db: DatabaseSync, token: string, userId: number) {
  const parts = token.split('.')
  let scope = 'token:' + token
  const now = Date.now()
  let until = now + 7 * 86400000
  if (parts.length === 3) {
    try {
      const { sid, exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
      scope = typeof sid === 'string' && sid ? 'session:' + sid : 'signed:' + parts[0] + '.' + parts[1]
      if (Number.isSafeInteger(exp) && Number.isSafeInteger(exp * 1000)) {
        until = exp * 1000
        if (until <= now) throw new HttpError(401, 'auth')
      }
    } catch (error) {
      if (error instanceof HttpError) throw error
      // Opaque tokens are identified by their full fingerprint.
    }
  }
  const hash = digest(`${userId}:${scope}`)
  function check() {
    if (until <= Date.now() || db.prepare('SELECT 1 FROM customer_logouts WHERE fingerprint=? AND expires>?').get(hash,Date.now())) {
      throw new HttpError(401, 'auth')
    }
  }
  function revoke() {
    db.prepare('DELETE FROM customer_logouts WHERE expires<=?').run(Date.now())
    db.prepare(`INSERT INTO customer_logouts VALUES(?,?) ON CONFLICT(fingerprint)
      DO UPDATE SET expires=max(expires,excluded.expires)`).run(hash,until)
  }
  return { check, revoke }
}

type Profile = { id: number; username?: string; email?: string; status?: string }
interface Call { user_id?: number; model: string; request_id: string; created_at: string }

export class Sub2Api {
  private base: string
  readonly proxy: string
  constructor(base: string, trustedProxy = '') {
    const url = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('SUB2API_API_BASE 配置有误')
    }
    this.base = base.replace(/\/+$/, '')
    this.proxy = normalizeIP(trustedProxy.trim())
    if (trustedProxy.trim() && !this.proxy) throw new Error('CLIENT_TRUSTED_PROXY 必须是单个 IP 地址')
  }

  private async get<T>(path: string, token: string, req: IncomingMessage): Promise<T> {
    if (!/^[\x21-\x7e]{1,8192}$/.test(token)) throw new HttpError(401, 'auth')
    const headers = new Headers({ authorization: `Bearer ${token}`, accept: 'application/json' })
    if (req.headers['user-agent']) headers.set('user-agent',req.headers['user-agent'])
    if (this.proxy && normalizeIP(req.socket.remoteAddress || '') === this.proxy) {
      const original = sourceIP(req,this.proxy)
      headers.set('x-forwarded-for',original)
      headers.set('x-real-ip',original)
    }
    try {
      const res = await fetch(this.base + path, {
        headers,
        redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(7000),
      })
      if (res.status === 401 || res.status === 403) throw new HttpError(401, 'auth')
      if (res.status === 429) throw new HttpError(429, 'rate')
      if (!res.ok) throw new HttpError(502, 'upstream')
      const json = await res.json() as { code?: number; data?: T }
      if (json.code === 401 || json.code === 403) throw new HttpError(401, 'auth')
      if (json.code !== 0 || !json.data) throw new HttpError(502, 'upstream')
      return json.data
    } catch (e) {
      if (e instanceof HttpError) throw e
      throw new HttpError(502, 'upstream')
    }
  }

  async verify(token: string, req: IncomingMessage): Promise<Actor> {
    const user = await this.get<Profile>('/auth/me', token, req)
    if (!Number.isSafeInteger(user.id) || user.id < 1 || user.status !== 'active') {
      throw new HttpError(401, 'auth')
    }
    return { role: 'client', id: user.id, name: String(user.username || '').slice(0, 100), email: String(user.email || '').slice(0, 254) }
  }

  async usage(token: string, actor: Actor, req: IncomingMessage): Promise<Usage[]> {
    const data = await this.get<{ items: Call[] }>('/usage?page=1&page_size=10', token, req)
    if (!Array.isArray(data.items)) throw new HttpError(502, 'upstream')
    return data.items.filter(c => (!c.user_id || c.user_id === actor.id) && c.request_id && c.model && Date.parse(c.created_at))
      .slice(0, 10).map(c => ({ model: String(c.model).slice(0, 128), requestId: String(c.request_id).slice(0, 256), time: Date.parse(c.created_at) }))
  }
}
