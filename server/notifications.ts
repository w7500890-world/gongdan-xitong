import type { Database } from './database.ts'
import { Smtp, email } from './smtp.ts'
import { check, permit, type Operations } from './operations.ts'
import { HttpError } from './input.ts'
import { events, type EventKey, type MailSettings } from '../shared/governance.ts'
import type { Actor } from '../shared/tickets.ts'

const customer = (event:EventKey) => event==='answered' || event==='closed'
const mailEvents:readonly EventKey[] = ['created','followup','reopened','overdue']
type Delivery = { to:string; subject:string; text:string }
type Sender = (item:Delivery)=>Promise<unknown>

export class Notifications {
  private db:Database
  private ops:Operations
  readonly smtp:Smtp
  constructor(ops:Operations, key:string) {
    this.db=ops.db
    this.ops=ops
    this.smtp=new Smtp(this.db,key)
  }
  async initialize() {
    // Preserve delivery history, but never send legacy submitter jobs on upgrade.
    await this.db.exec(`UPDATE mail_jobs SET status='cancelled' WHERE event IN ('answered','closed') AND status IN ('pending','failed')`)
  }
  private async settings():Promise<MailSettings> {
    const row=await this.db.prepare('SELECT value FROM notify_config WHERE id=1').get()
    const value=row ? JSON.parse(String(row.value)) as MailSettings : { enabled:false,recipients:[],events:[] }
    const selected=value.events.filter(event=>mailEvents.includes(event))
    return {...value,enabled:value.enabled && selected.length>0,events:selected}
  }
  private async enqueue(event:EventKey|'test',ticket:string,to:string,now:number) {
    if (email(to)) await this.db.prepare('INSERT INTO mail_jobs(event,ticket,recipient,created,retry) VALUES(?,?,?,?,?)').run(event,ticket,to,now,now)
  }
  async publish(event:EventKey,ticket:string,userId:number,now:number) {
    await this.db.prepare('INSERT INTO notices(ticket,event,audience,created) VALUES(?,?,?,?)').run(ticket,event,customer(event)?userId:0,now)
    if (customer(event)) return
    const cfg=await this.settings()
    if (!cfg.enabled || !cfg.events.includes(event)) return
    for (const recipient of cfg.recipients) await this.enqueue(event,ticket,recipient,now)
  }
  async feed(actor:Actor,after:string|null) {
    const audience=actor.role==='admin'?0:actor.id
    if (after===null) return { after:(await this.db.prepare('SELECT coalesce(max(id),0) n FROM notices WHERE audience=?').get(audience))!.n, items:[] }
    check(/^\d{1,16}$/.test(after))
    const items=await this.db.prepare('SELECT id,ticket,event,created FROM notices WHERE audience=? AND id>? ORDER BY id DESC LIMIT 20').all(audience,Number(after))
    return { after:items[0]?.id ?? Number(after),items }
  }
  async state(actor:Actor) {
    permit(actor,true)
    const count=async (status:string)=>(await this.db.prepare('SELECT count(*) n FROM mail_jobs WHERE status=?').get(status))!.n
    const {source,config:{password,...fields}}=await this.smtp.load()
    const smtp=actor.id===0?{...fields,source,hasPassword:!!password}:undefined
    return {...await this.settings(),smtp,configured:source!=='none',pending:await count('pending'),failed:await count('failed'),
      items:await this.db.prepare('SELECT * FROM mail_jobs ORDER BY id DESC LIMIT 50').all()}
  }
  async save(actor:Actor,data:Record<string,unknown>) {
    permit(actor,true)
    if(data.smtp!==undefined){
      if(actor.id!==0) throw new HttpError(403,'forbidden')
      await this.smtp.save(data.smtp)
      return this.ops.audit(actor,data.smtp===null?'移除 SMTP 配置':'修改 SMTP 配置','通知设置')
    }
    const ready=(await this.smtp.load()).source!=='none'
    const {enabled,recipients,events:selected}=data
    if (data.test===true) {
      if (!ready || !email(data.to)) throw new HttpError(400,'mailConfig')
      if (await this.db.prepare("SELECT 1 FROM mail_jobs WHERE event='test' AND created>? LIMIT 1").get(Date.now()-30000)) throw new HttpError(429,'rate')
      await this.enqueue('test','',data.to,Date.now())
      return this.ops.audit(actor,'发送测试邮件','通知设置')
    }
    if (data.retry!==undefined) {
      check(typeof data.retry==='number' && (await this.settings()).enabled && ready)
      const res=await this.db.prepare(`UPDATE mail_jobs SET status='pending',attempts=0,retry=?,error=''
        WHERE id=? AND status='failed' AND event NOT IN ('answered','closed')`).run(Date.now(),data.retry)
      check(res.changes)
      return this.ops.audit(actor,'重试邮件',String(data.retry))
    }
    check(typeof enabled==='boolean' && Array.isArray(recipients) && recipients.length<=10 && recipients.every(email))
    check(Array.isArray(selected) && selected.length<=mailEvents.length && selected.every(k=>mailEvents.includes(k)))
    if (enabled && (!ready || !selected.length || !recipients.length)) throw new HttpError(400,'mailConfig')
    const cfg={enabled,recipients:[...new Set(recipients)],events:[...new Set(selected)]}
    await this.db.prepare('INSERT INTO notify_config VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(JSON.stringify(cfg))
    await this.db.prepare(`UPDATE mail_jobs SET status='cancelled' WHERE status IN ('pending','failed') AND event!='test' AND
      (?=0 OR event NOT IN (SELECT jsonb_array_elements_text(?::jsonb)) OR recipient NOT IN (SELECT jsonb_array_elements_text(?::jsonb)))`)
      .run(Number(enabled),JSON.stringify(selected),JSON.stringify(recipients))
    await this.ops.audit(actor,'修改邮件提醒','通知设置',`${enabled?'启用':'停用'} · ${selected.join(',')} · ${cfg.recipients.length} 个客服收件人`)
  }
  async sweep(now=Date.now()) {
    await this.db.transaction(async()=>{
      const rows=await this.db.prepare(`SELECT q.ticket,o.waitingSince FROM queue_index q JOIN ops o ON o.ticket=q.ticket
        LEFT JOIN overdue_sent s ON s.ticket=q.ticket WHERE q.deadline<=? AND s.since IS DISTINCT FROM o.waitingSince ORDER BY q.deadline LIMIT 100`).all(now)
      for (const row of rows) {
        await this.db.prepare('INSERT INTO overdue_sent VALUES(?,?) ON CONFLICT(ticket) DO UPDATE SET since=excluded.since').run(row.ticket,row.waitingSince)
        await this.publish('overdue',String(row.ticket),0,now)
      }
      await this.db.prepare('DELETE FROM notices WHERE id IN (SELECT id FROM notices ORDER BY id LIMIT 500) AND created<?').run(now-7*86400000)
      await this.db.prepare("DELETE FROM mail_jobs WHERE id IN (SELECT id FROM mail_jobs ORDER BY id LIMIT 500) AND status!='pending' AND created<?").run(now-30*86400000)
    })
  }
  async deliver(send:Sender,now=Date.now()) {
    const row=await this.db.prepare(`UPDATE mail_jobs SET attempts=attempts+1,retry=? WHERE id=(SELECT id FROM mail_jobs
      WHERE status='pending' AND retry<=? ORDER BY retry,id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`).get(now+120000,now)
    if (!row) return false
    if (customer(String(row.event) as EventKey)) {
      await this.db.prepare("UPDATE mail_jobs SET status='cancelled',error='' WHERE id=?").run(row.id)
      return true
    }
    const title=row.event==='test'?'测试邮件':events[row.event as EventKey]
    try {
      await send({to:String(row.recipient),subject:`工单系统 · ${title}`,text:row.ticket?`${title}：${row.ticket}。请登录系统查看详情。`:'工单系统邮件通道测试。'})
      await this.db.prepare("UPDATE mail_jobs SET status='sent',error='' WHERE id=?").run(row.id)
    } catch {
      const count=Number(row.attempts)
      await this.db.prepare("UPDATE mail_jobs SET status=?,error='投递失败',retry=? WHERE id=? AND status='pending'").run(count>=4?'failed':'pending',now+60000*5**(count-1),row.id)
    }
    return true
  }
}

export function startMailer(queue:Notifications) {
  let last=0, running:Promise<void>|undefined
  async function tick() {
    if (Date.now()-last>30000) { await queue.sweep(); last=Date.now() }
    if ((await queue.smtp.load()).source!=='none') await queue.deliver(item=>queue.smtp.send(item))
  }
  const timer=setInterval(()=>{
    if (!running) running=tick().catch(()=>console.error('Notification worker failed')).finally(()=>{running=undefined})
  },2000)
  return async ()=>{ clearInterval(timer); await running }
}
