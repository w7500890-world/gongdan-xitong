import type { DatabaseSync } from 'node:sqlite'
import { normalizeIP } from './auth.ts'
import { HttpError } from './input.ts'
import { check, permit, text, type Operations } from './operations.ts'
import { actions, defaultLimits, limitFields, type Limits, type Restriction, type Rules, type Rule } from '../shared/governance.ts'
import { PAGE_SIZE, type Actor } from '../shared/tickets.ts'
import { sensitive } from '../shared/privacy.ts'

const day = 86400000, offset = 8*3600000
const limitKeys = Object.keys(limitFields) as (keyof Limits)[]
function limits(input: unknown) {
  check(input && typeof input === 'object' && !Array.isArray(input))
  const obj = input as Limits
  for (const k of limitKeys) check(Number.isInteger(obj[k]) && obj[k]>=0 && obj[k]<=limitFields[k].max)
  return JSON.stringify(Object.fromEntries(limitKeys.map(k => [k,obj[k]])))
}
function targetFor(kind: string, input: unknown) {
  const target = text(input,48)
  if (kind === 'ip') {
    const ip = normalizeIP(target)
    if (ip) return ip
  } else if (/^[1-9]\d{0,15}$/.test(target) && Number.isSafeInteger(Number(target))) return target
  throw new HttpError(400,'invalidTarget')
}

export class Governance {
  private db: DatabaseSync
  private ops: Operations
  constructor(ops: Operations) {
    this.ops=ops
    this.db=ops.db
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS quota_defaults (id INTEGER PRIMARY KEY, value TEXT NOT NULL, revision INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS access_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, target TEXT NOT NULL, reason TEXT NOT NULL,
        expires INTEGER, revision INTEGER NOT NULL DEFAULT 1, updated INTEGER NOT NULL, operator TEXT NOT NULL,
        restrictions TEXT NOT NULL, limits TEXT, UNIQUE(kind,target)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ticket_origin (ticket TEXT PRIMARY KEY REFERENCES tickets(id), ip TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS quota_created ON tickets(userId,createdAt DESC);
      CREATE INDEX IF NOT EXISTS quota_active ON tickets(userId) WHERE status!='closed';
      CREATE INDEX IF NOT EXISTS reply_time ON messages(createdAt,ticket) WHERE role='client' AND action='reply';
    `)
    this.db.prepare('INSERT OR IGNORE INTO quota_defaults VALUES(1,?,1)').run(JSON.stringify(defaultLimits))
  }
  private defaults() {
    const row=this.db.prepare('SELECT * FROM quota_defaults WHERE id=1').get()!
    return { defaults:JSON.parse(String(row.value)) as Limits, revision:Number(row.revision) }
  }
  list(actor:Actor, query:URLSearchParams, now=Date.now()):Rules {
    permit(actor,true)
    const kind=query.get('kind') || 'user'
    check(['user','ip','quota'].includes(kind))
    const q=(query.get('q') || '').trim().slice(0,120)
    const page=Math.min(1000000,Math.max(1,parseInt(query.get('page') || '') || 1))
    const where=` FROM access_rules WHERE kind=? AND instr(lower(target||' '||reason),lower(?))>0`
    const rows=this.db.prepare('SELECT *'+where+' ORDER BY updated DESC,id DESC LIMIT ? OFFSET ?').all(kind,q,PAGE_SIZE,(page-1)*PAGE_SIZE)
    const items=rows.map(row=>({...row, restrictions:JSON.parse(String(row.restrictions)),limits:JSON.parse(String(row.limits))})) as Rule[]
    return {items,total:Number(this.db.prepare('SELECT count(*) n'+where).get(kind,q)!.n),now,...this.defaults()}
  }
  save(actor:Actor,data:Record<string,unknown>,now=Date.now()) {
    permit(actor,true)
    const {kind,id,revision,expires}=data
    if (kind==='defaults') {
      if (revision!==this.defaults().revision) throw new HttpError(409,'conflict')
      const value=limits(data.limits)
      this.db.prepare('UPDATE quota_defaults SET value=?,revision=revision+1 WHERE id=1').run(value)
      return this.ops.audit(actor,'修改全局额度','工单额度',value)
    }
    check(kind==='user'||kind==='ip'||kind==='quota')
    const target=targetFor(kind,data.target)
    const subject=kind==='ip' ? 'IP '+target : '用户 #'+target
    const old=this.db.prepare('SELECT id,revision FROM access_rules WHERE kind=? AND target=?').get(kind,target)
    if (id!==undefined) {
      if (!old || old.id!==id || old.revision!==revision) throw new HttpError(409,'conflict')
      if (data.remove===true) {
        this.db.prepare('DELETE FROM access_rules WHERE id=?').run(Number(id))
        return this.ops.audit(actor,kind==='quota'?'恢复默认额度':'解除黑名单',subject)
      }
    } else if (old) throw new HttpError(409,'ruleExists')
    check(!data.remove && (expires===null || (typeof expires==='number' && Number.isSafeInteger(expires) && expires>now && expires<8640000000000000)))
    const reason=text(data.reason,200)
    if (sensitive(reason)) throw new HttpError(400,'sensitive')
    const selected=kind==='quota'?[]:data.restrictions
    check(Array.isArray(selected) && (kind==='quota'||selected.length>0) && selected.length<=Object.keys(actions).length &&
      selected.every(k=>typeof k==='string' && Object.hasOwn(actions,k)))
    const restrictions=JSON.stringify([...new Set(selected)])
    const value=kind==='quota'?limits(data.limits):null
    this.db.prepare(`INSERT INTO access_rules(kind,target,reason,expires,updated,operator,restrictions,limits) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(kind,target) DO UPDATE SET reason=excluded.reason,expires=excluded.expires,revision=revision+1,
      updated=excluded.updated,operator=excluded.operator,restrictions=excluded.restrictions,limits=excluded.limits`)
      .run(kind,target,reason,expires,now,actor.name,restrictions,value)
    this.ops.audit(actor,(old?'修改':'新增')+(kind==='quota'?'专属额度':'黑名单'),subject,
      `${value || selected.map(k=>actions[k as Restriction]).join('、')} · ${expires?new Date(expires).toISOString():'永久'} · ${reason}`)
  }
  effective(userId:number,ip:string,now:number) {
    const rows=this.db.prepare(`SELECT restrictions,limits,expires FROM access_rules WHERE (expires IS NULL OR expires>?) AND
      ((kind IN ('quota','user') AND target=?) OR (kind='ip' AND target=?))`).all(now,String(userId),ip)
    const restricted=new Set<Restriction>()
    let nextDeadline=Infinity, custom:Limits|undefined
    for (const row of rows) {
      if (row.limits) custom=JSON.parse(String(row.limits))
      for (const action of JSON.parse(String(row.restrictions))) restricted.add(action)
      if (row.expires) nextDeadline=Math.min(nextDeadline,Number(row.expires))
    }
    return { restricted,limits:custom || this.defaults().defaults,nextDeadline }
  }
  usage(id:number,interval:number,now:number) {
    const midnight=Math.floor((now+offset)/day)*day-offset
    const today=Number(this.db.prepare('SELECT count(*) n FROM tickets WHERE userId=? AND createdAt>=? AND createdAt<?').get(id,midnight,midnight+day)!.n)
    const last=interval?Number(this.db.prepare('SELECT max(createdAt) n FROM tickets WHERE userId=?').get(id)!.n):0
    return { today,resetAt:midnight+day,canCreateAt:last && last+interval*1000>now ? last+interval*1000 : 0 }
  }
  snapshot(id:number,ip:string,now=Date.now()) {
    const { restricted,limits,nextDeadline }=this.effective(id,ip,now)
    const usage=this.usage(id,limits.interval,now)
    return { allowance:{...usage,activeLimit:limits.active,dailyLimit:limits.daily,restrictions:[...restricted]},
      nextDeadline:Math.min(nextDeadline,usage.resetAt,usage.canCreateAt||Infinity) }
  }
  // Must run in the same BEGIN IMMEDIATE transaction as the mutation.
  enforce(actor:Actor,userId:number,ip:string,now:number,action:Restriction,closed=false,upload=false) {
    if (actor.role==='admin' && !closed) return
    const { restricted,limits }=this.effective(userId,ip,now)
    if (actor.role==='client' && (restricted.has(action) || (upload && restricted.has('upload')) || (closed && restricted.has('reopen')))) {
      throw new HttpError(403,'restricted')
    }
    if ((action==='create'||closed) && limits.active && Number(this.db.prepare("SELECT count(*) n FROM tickets WHERE status!='closed' AND userId=?").get(userId)!.n)>=limits.active) throw new HttpError(409,'limit')
    if (action==='create') {
      const usage=this.usage(userId,limits.interval,now)
      if (limits.daily && usage.today>=limits.daily) throw new HttpError(429,'daily')
      if (usage.canCreateAt) throw new HttpError(429,'cooldown')
    } else if (actor.role==='client' && action==='reply' && limits.replies) {
      const n=this.db.prepare(`SELECT count(*) n FROM messages m INDEXED BY reply_time JOIN tickets t ON t.id=m.ticket
        WHERE m.createdAt>? AND role='client' AND action='reply' AND t.userId=? AND m.id!=(SELECT min(id) FROM messages WHERE ticket=m.ticket)`)
        .get(now-60000,userId)!.n
      if (Number(n)>=limits.replies) throw new HttpError(429,'rate')
    }
  }
}
