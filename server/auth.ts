import { createHash, createHmac, randomBytes, timingSafeEqual, scrypt, scryptSync } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'
import { promisify } from 'node:util'
import { isIP, SocketAddress } from 'node:net'
import type { IncomingMessage } from 'node:http'
import type { Database } from './database.ts'
import type { Level } from '../shared/desk.ts'
import { HttpError } from './input.ts'
import type { Actor } from '../shared/tickets.ts'
import { deskPath } from './entry.ts'

export const support: Actor = { id: 0, name: '管理员', email: '', role: 'admin', level: 'manager' }
const digest = (value: string) => createHash('sha256').update(value).digest()
const derive = promisify(scrypt)
export const deviceLifetime = 30 * 86400
export async function passwordHash(password: string, salt = randomBytes(16).toString('hex')) {
  const hash = await derive(password, salt, 64) as Buffer
  return `${salt}:${hash.toString('hex')}`
}

const issuer='tickets', audience='tickets-admin', sessionLifetime=8*3600
type AdminClaims = { kind:'session'|'device'; sub:string; rev:number; exp:number; jti:string; fp?:string }

export class AdminAuth {
  private sessions = new Map<string, { until: number; actor: Actor; revision: number }>()
  private attempts = new Map<string, { count: number; until: number }>()
  private hash: Buffer

  readonly loginName:string
  readonly path:string
  private deviceKey:Buffer
  private jwtKey:Buffer
  constructor(password: string,login:string,slug:string) {
    if (password.trim().length < 16) throw new Error('ADMIN_PASSWORD 必须至少 16 位')
    this.hash = digest(password)
    this.loginName=login
    this.path=deskPath(slug)
    this.jwtKey=scryptSync(password,JSON.stringify(['tickets-admin-jwt-v1',login,this.path]),32)
    // Separate from the legacy host-bound fingerprints: old cookies must log in again.
    this.deviceKey=createHmac('sha256',this.jwtKey).update('tickets-device-v2').digest()
  }

  private issue(claims:AdminClaims) {
    return new SignJWT(claims).setProtectedHeader({alg:'HS256',typ:'JWT'})
      .setIssuer(issuer).setAudience(audience).setIssuedAt().sign(this.jwtKey)
  }

  private async claims(token:string) {
    if (!token || token.length>2048) throw new HttpError(401,'auth')
    try {
      const {payload}=await jwtVerify<AdminClaims>(token,this.jwtKey,{
        algorithms:['HS256'],typ:'JWT',issuer,audience,maxTokenAge:deviceLifetime,
        requiredClaims:['sub','jti','exp','iat','kind','rev'],
      })
      if ((payload.kind!=='session' && payload.kind!=='device') || typeof payload.sub!=='string' ||
        !Number.isSafeInteger(payload.rev) || typeof payload.jti!=='string' || !/^[a-f0-9]{32}$/.test(payload.jti)) throw new Error()
      return payload
    } catch { throw new HttpError(401,'auth') }
  }

  async login(password: string, address: string, login: string, db: Database) {
    const now = Date.now()
    for (const [ip, entry] of this.attempts) if (entry.until <= now) this.attempts.delete(ip)
    for (const [key, session] of this.sessions) if (session.until <= now) this.sessions.delete(key)
    const attempts = this.attempts.get(address) ?? { count: 0, until: now + 60000 }
    if (attempts.count >= 5) throw new HttpError(429, 'rate')
    attempts.count++
    this.attempts.set(address, attempts)
    let actor = support
    let revision = 0
    if (login === this.loginName) {
      if (!timingSafeEqual(this.hash, digest(password))) throw new HttpError(401, 'password')
    } else {
      const row = await db.prepare("SELECT * FROM staff WHERE id>0 AND login=? AND enabled=1 AND level IN ('manager','agent')").get(login)
      const stored = String(row?.hash || '')
      const hash = await passwordHash(password, stored.split(':')[0] || undefined)
      if (!row || !timingSafeEqual(digest(hash), digest(stored))) throw new HttpError(401, 'password')
      actor = { id: Number(row.id), role: 'admin', name: String(row.name), email: '', level: row.level as Level }
      revision = Number(row.revision)
    }
    this.attempts.delete(address)
    const until=now + sessionLifetime*1000
    const jti=randomBytes(16).toString('hex')
    const key=await this.issue({kind:'session',jti,sub:String(actor.id),rev:revision,exp:Math.floor(until/1000)})
    this.sessions.set(jti, { until, actor, revision })
    return key
  }

  private fingerprint(cookie: string) {
    return createHmac('sha256',this.deviceKey).update('device:'+cookie).digest()
  }

  private deviceToken(id:number, rev:number, expires:number, cookie:string) {
    return this.issue({kind:'device',sub:String(id),rev,exp:Math.floor(expires/1000),
      jti:randomBytes(16).toString('hex'),fp:this.fingerprint(cookie).toString('hex')})
  }

  async remember(key: string, db: Database) {
    const actor = await this.verify(key,db)
    const {jti,rev}=await this.claims(key)
    if (!this.sessions.delete(jti)) throw new HttpError(401,'auth')
    const cookie = randomBytes(32).toString('hex')
    const now = Date.now()
    const expires=now+deviceLifetime*1000
    await db.prepare('DELETE FROM desk_devices WHERE expires<=?').run(now)
    await db.prepare('INSERT INTO desk_devices(fingerprint,staff_id,revision,host_user,expires) VALUES(?,?,?,0,?)')
      .run(this.fingerprint(cookie),actor.id,rev,expires)
    return {cookie,key:await this.deviceToken(actor.id,rev,expires,cookie)}
  }

  private async device(cookie: string, db: Database) {
    const row = await db.prepare(`SELECT d.expires,d.revision,s.id,s.name,s.level FROM desk_devices d
      JOIN staff s ON s.id=d.staff_id AND s.enabled=1 AND s.level IN ('manager','agent') AND (s.id=0 OR s.revision=d.revision)
      WHERE d.fingerprint=? AND d.expires>?`).get(this.fingerprint(cookie),Date.now())
    if (!row) throw new HttpError(401,'auth')
    return row
  }

  async restore(cookie: string, db: Database) {
    const row=await this.device(cookie,db)
    return this.deviceToken(Number(row.id),Number(row.revision),Number(row.expires),cookie)
  }

  async forget(cookie: string, db: Database) {
    if (cookie) await db.prepare('DELETE FROM desk_devices WHERE fingerprint=?').run(this.fingerprint(cookie))
  }

  async verify(key: string, db: Database, cookie = ''): Promise<Actor> {
    const claims=await this.claims(key)
    if (claims.kind==='device') {
      if (!cookie || claims.fp!==this.fingerprint(cookie).toString('hex')) throw new HttpError(401,'auth')
      const row = await this.device(cookie,db)
      if (claims.sub!==String(row.id) || claims.rev!==row.revision || claims.exp!==Math.floor(Number(row.expires)/1000)) throw new HttpError(401,'auth')
      return {id:Number(row.id),role:'admin',name:String(row.name),email:'',level:row.level as Level}
    }
    const session = this.sessions.get(claims.jti)
    if (!session || claims.sub!==String(session.actor.id) || claims.rev!==session.revision) throw new HttpError(401,'auth')
    if (session.until <= Date.now() || (session.actor.id && !await db.prepare(
      "SELECT 1 FROM staff WHERE id=? AND revision=? AND enabled=1 AND level IN ('manager','agent')").get(session.actor.id, session.revision))) {
      this.sessions.delete(claims.jti)
      throw new HttpError(401, 'auth')
    }
    return session.actor
  }

  async logout(key: string) {
    const {jti,kind}=await this.claims(key)
    this.sessions.delete(jti)
    return kind
  }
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
export function customerSession(db: Database, token: string, userId: number) {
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
  async function check() {
    if (until <= Date.now() || await db.prepare('SELECT 1 FROM customer_logouts WHERE fingerprint=? AND expires>?').get(hash,Date.now())) {
      throw new HttpError(401, 'auth')
    }
  }
  async function revoke() {
    await db.prepare('DELETE FROM customer_logouts WHERE expires<=?').run(Date.now())
    await db.prepare(`INSERT INTO customer_logouts VALUES(?,?) ON CONFLICT(fingerprint)
      DO UPDATE SET expires=greatest(customer_logouts.expires,excluded.expires)`).run(hash,until)
  }
  return { check, revoke }
}

type Profile = { id: number; username?: string; email?: string; status?: string }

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
}
