import type { DatabaseSync } from 'node:sqlite'
import { createTransport } from 'nodemailer'
import { check, permit, type Operations } from './operations.ts'
import { HttpError } from './input.ts'
import { events, type EventKey, type MailSettings } from '../shared/governance.ts'
import type { Actor } from '../shared/tickets.ts'

const email = (value:unknown):value is string => typeof value==='string' && value.length<=254 && /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)
const smtpPort=Number(process.env.SMTP_PORT || 465)
const configured=!!(process.env.SMTP_HOST && email(process.env.SMTP_FROM) && Number.isInteger(smtpPort) && smtpPort>0 && smtpPort<=65535 && !!process.env.SMTP_USER===!!process.env.SMTP_PASSWORD)
const customer = (event:EventKey) => event==='answered' || event==='closed'
type Delivery = { to:string; subject:string; text:string }
type Sender = (item:Delivery)=>Promise<unknown>

export class Notifications {
  private db:DatabaseSync
  private ops:Operations
  private ready:boolean
  constructor(ops:Operations, ready=configured) {
    this.db=ops.db
    this.ops=ops
    this.ready=ready
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notify_config(id INTEGER PRIMARY KEY,value TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS notices(id INTEGER PRIMARY KEY AUTOINCREMENT, ticket TEXT NOT NULL,
        event TEXT NOT NULL, audience INTEGER NOT NULL, created INTEGER NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS inbox ON notices(audience,id);
      CREATE TABLE IF NOT EXISTS mail_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, ticket TEXT NOT NULL,
        recipient TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, retry INTEGER NOT NULL, error TEXT NOT NULL DEFAULT '') STRICT;
      CREATE INDEX IF NOT EXISTS retry_mail ON mail_jobs(status,retry);
      CREATE TABLE IF NOT EXISTS overdue_sent(ticket TEXT PRIMARY KEY, since INTEGER NOT NULL) STRICT;
    `)
  }
  private settings():MailSettings {
    const row=this.db.prepare('SELECT value FROM notify_config WHERE id=1').get()
    return row ? JSON.parse(String(row.value)) : { enabled:false,recipients:[],events:[] }
  }
  private enqueue(event:EventKey|'test',ticket:string,to:string,now:number) {
    if (email(to)) this.db.prepare('INSERT INTO mail_jobs(event,ticket,recipient,created,retry) VALUES(?,?,?,?,?)').run(event,ticket,to,now,now)
  }
  publish(event:EventKey,ticket:string,userId:number,address:string,now:number) {
    this.db.prepare('INSERT INTO notices(ticket,event,audience,created) VALUES(?,?,?,?)').run(ticket,event,customer(event)?userId:0,now)
    const cfg=this.settings()
    if (!cfg.enabled || !cfg.events.includes(event)) return
    for (const recipient of customer(event)?[address]:cfg.recipients) this.enqueue(event,ticket,recipient,now)
  }
  feed(actor:Actor,after:string|null) {
    const audience=actor.role==='admin'?0:actor.id
    if (after===null) return { after:this.db.prepare('SELECT coalesce(max(id),0) n FROM notices WHERE audience=?').get(audience)!.n, items:[] }
    check(/^\d{1,16}$/.test(after))
    const items=this.db.prepare('SELECT id,ticket,event,created FROM notices WHERE audience=? AND id>? ORDER BY id DESC LIMIT 20').all(audience,Number(after))
    return { after:items[0]?.id ?? Number(after),items }
  }
  state(actor:Actor) {
    permit(actor,true)
    const count=(status:string)=>this.db.prepare('SELECT count(*) n FROM mail_jobs WHERE status=?').get(status)!.n
    return {...this.settings(),configured:this.ready,pending:count('pending'),failed:count('failed'),
      items:this.db.prepare('SELECT * FROM mail_jobs ORDER BY id DESC LIMIT 50').all()}
  }
  save(actor:Actor,data:Record<string,unknown>) {
    permit(actor,true)
    const {enabled,recipients,events:selected}=data
    if (data.test===true) {
      if (!this.ready || !email(data.to)) throw new HttpError(400,'mailConfig')
      if (this.db.prepare("SELECT 1 FROM mail_jobs WHERE event='test' AND created>? LIMIT 1").get(Date.now()-30000)) throw new HttpError(429,'rate')
      this.enqueue('test','',data.to,Date.now())
      return this.ops.audit(actor,'发送测试邮件','通知设置')
    }
    if (data.retry!==undefined) {
      check(typeof data.retry==='number' && this.settings().enabled && this.ready)
      const res=this.db.prepare("UPDATE mail_jobs SET status='pending',attempts=0,retry=?,error='' WHERE id=? AND status='failed'").run(Date.now(),data.retry)
      check(res.changes)
      return this.ops.audit(actor,'重试邮件',String(data.retry))
    }
    check(typeof enabled==='boolean' && Array.isArray(recipients) && recipients.length<=10 && recipients.every(email))
    check(Array.isArray(selected) && selected.length<=6 && selected.every(k=>typeof k==='string' && Object.hasOwn(events,k)))
    if (enabled && (!this.ready || !selected.length || (selected.some(k=>!customer(k)) && !recipients.length))) throw new HttpError(400,'mailConfig')
    const cfg={enabled,recipients:[...new Set(recipients)],events:[...new Set(selected)]}
    this.db.prepare('INSERT OR REPLACE INTO notify_config VALUES(1,?)').run(JSON.stringify(cfg))
    this.db.prepare(`UPDATE mail_jobs SET status='cancelled' WHERE status IN ('pending','failed') AND event!='test' AND
      (?=0 OR event NOT IN (SELECT value FROM json_each(?)) OR (event NOT IN ('answered','closed') AND recipient NOT IN (SELECT value FROM json_each(?))))`)
      .run(Number(enabled),JSON.stringify(selected),JSON.stringify(recipients))
    this.ops.audit(actor,'修改邮件提醒','通知设置',`${enabled?'启用':'停用'} · ${selected.join(',')} · ${cfg.recipients.length} 个客服收件人`)
  }
  sweep(now=Date.now()) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows=this.db.prepare(`SELECT q.ticket,o.waitingSince FROM queue_index q JOIN ops o ON o.ticket=q.ticket
        LEFT JOIN overdue_sent s ON s.ticket=q.ticket WHERE q.deadline<=? AND s.since IS NOT o.waitingSince ORDER BY q.deadline LIMIT 100`).all(now)
      for (const row of rows) {
        this.db.prepare('INSERT OR REPLACE INTO overdue_sent VALUES(?,?)').run(row.ticket,row.waitingSince)
        this.publish('overdue',String(row.ticket),0,'',now)
      }
      this.db.prepare('DELETE FROM notices WHERE id IN (SELECT id FROM notices ORDER BY id LIMIT 500) AND created<?').run(now-7*86400000)
      this.db.prepare("DELETE FROM mail_jobs WHERE id IN (SELECT id FROM mail_jobs ORDER BY id LIMIT 500) AND status!='pending' AND created<?").run(now-30*86400000)
      this.db.exec('COMMIT')
    } catch(e) { this.db.exec('ROLLBACK'); throw e }
  }
  async deliver(send:Sender,now=Date.now()) {
    const row=this.db.prepare(`UPDATE mail_jobs SET attempts=attempts+1,retry=? WHERE id=(SELECT id FROM mail_jobs
      WHERE status='pending' AND retry<=? ORDER BY retry,id LIMIT 1) RETURNING *`).get(now+120000,now)
    if (!row) return false
    const title=row.event==='test'?'测试邮件':events[row.event as EventKey]
    try {
      await send({to:String(row.recipient),subject:`工单系统 · ${title}`,text:row.ticket?`${title}：${row.ticket}。请登录系统查看详情。`:'工单系统邮件通道测试。'})
      this.db.prepare("UPDATE mail_jobs SET status='sent',error='' WHERE id=?").run(row.id)
    } catch {
      const count=Number(row.attempts)
      this.db.prepare("UPDATE mail_jobs SET status=?,error='投递失败',retry=? WHERE id=? AND status='pending'").run(count>=4?'failed':'pending',now+60000*5**(count-1),row.id)
    }
    return true
  }
}

export function startMailer(queue:Notifications) {
  const smtp=configured?createTransport({host:process.env.SMTP_HOST,port:smtpPort,secure:smtpPort===465,requireTLS:true,
    auth:process.env.SMTP_USER?{user:process.env.SMTP_USER,pass:process.env.SMTP_PASSWORD}:undefined,
    connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000,disableFileAccess:true,disableUrlAccess:true}):null
  let last=0, running:Promise<void>|undefined
  async function tick() {
    if (Date.now()-last>30000) { queue.sweep(); last=Date.now() }
    if (smtp) await queue.deliver(item=>smtp.sendMail({...item,from:process.env.SMTP_FROM}))
  }
  const timer=setInterval(()=>{
    if (!running) running=tick().catch(()=>console.error('Notification worker failed')).finally(()=>{running=undefined})
  },2000)
  return async ()=>{ clearInterval(timer); await running; smtp?.close() }
}
