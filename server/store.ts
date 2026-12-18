import type { Database } from './database.ts'
import { randomInt } from 'node:crypto'
import { MESSAGE_PAGE, PAGE_SIZE, priorities, type CategoryMap } from '../shared/tickets.ts'
import { Governance } from './governance.ts'
import { Notifications } from './notifications.ts'
import { readFileSync } from 'node:fs'
import { customerList } from './customer.ts'
import { Operations, check, permit, text } from './operations.ts'
import { deskList, deskDetail } from './reports.ts'
import type { Ticket, Conversation, Actor, Message, TicketPage, Status, Action } from '../shared/tickets.ts'
import { HttpError, type NewTicket, type Reply } from './input.ts'

function ticketId(now: number) {
  const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10).replaceAll('-', '')
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
  return day + '-' + Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('')
}

export class Store {
  db: Database
  ops: Operations
  governance: Governance
  notifications: Notifications
  private constructor(db:Database,mailKey:string) {
    this.db = db
    this.ops = new Operations(db)
    this.governance = new Governance(this.ops)
    this.notifications = new Notifications(this.ops,mailKey)
  }
  static async open(db:Database,login:string,mailKey:string,importLegacy?:()=>Promise<void>) {
    const store=new Store(db,mailKey)
    await db.transaction(async()=>{
      await db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'))
      if(!await db.prepare('SELECT 1 FROM ticket_meta WHERE id=1').get()){
        await importLegacy?.()
        await db.exec('INSERT INTO ticket_meta VALUES(1,0)')
      }
      await store.ops.initialize(login)
      await store.governance.initialize()
      await store.notifications.initialize()
    })
    return store
  }
  transaction<T>(fn: () => Promise<T>, write = true) {
    return this.db.transaction(async()=>{
      const result=await fn()
      if(write)await this.db.exec('UPDATE ticket_meta SET generation=generation+1 WHERE id=1')
      return result
    },write)
  }

  list(actor: Actor, query = new URLSearchParams(), ip=''): Promise<TicketPage> {
    return this.transaction(async () => {
      if (actor.role === 'admin') {
        const categories = await this.ops.categoryMap(false)
        return { ...await deskList(this.db, actor, await this.ops.policy(), query, categories), categories }
      }
      const { categories, retiredCategories } = await this.ops.customerCategories(actor.id)
      return { ...await this.governance.snapshot(actor.id,ip), ...await customerList(this.db,actor,query,{...retiredCategories,...categories}),
        responseMinutes:(await this.ops.policy()).minutes, categories, retiredCategories }
    }, false)
  }

  async preference(actor: Actor, id: string, data: Record<string, unknown>) {
    if (actor.role !== 'client') throw new HttpError(403,'forbidden')
    await this.transaction(async () => {
      await this.governance.requireService()
      await this.get(actor,id)
      const { seen, pinned } = data
      if (typeof pinned === 'boolean') {
        await this.db.prepare(`INSERT INTO customer_flags(ticket,pinned) VALUES(?,?)
          ON CONFLICT(ticket) DO UPDATE SET pinned=excluded.pinned`).run(id,Number(pinned))
      } else {
        check(typeof seen === 'number' && Number.isSafeInteger(seen) && await this.db.prepare('SELECT 1 FROM messages WHERE ticket=? AND id=?').get(id,seen))
        await this.db.prepare(`INSERT INTO customer_flags(ticket,seen) VALUES(?,?)
          ON CONFLICT(ticket) DO UPDATE SET seen=excluded.seen WHERE customer_flags.seen<excluded.seen`).run(id,seen)
      }
    })
  }

  private async get(actor: Actor, id: string) {
    const ticket = await this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as unknown as Ticket | undefined
    if (!ticket || (actor.role === 'client' && actor.id !== ticket.userId)) throw new HttpError(404, 'notFound')
    return ticket
  }

  async detail(actor: Actor, id: string, recent = false, before?: number): Promise<Conversation> {
    return this.transaction(async () => {
      const ticket = await this.get(actor, id)
      const args: (string | number)[] = [id]
      if (before !== undefined) { check(Number.isSafeInteger(before) && before > 0); args.push(before) }
      const messages = await this.db.prepare(`SELECT id,role,action,text,createdAt FROM messages WHERE ticket=?
        ${before === undefined ? '' : 'AND id<?'} ORDER BY id DESC ${recent ? `LIMIT ${MESSAGE_PAGE+1}` : ''}`)
        .all(...args) as unknown as Message[]
      const hasMore = recent && messages.length > MESSAGE_PAGE
      if (hasMore) messages.pop()
      messages.reverse()
      const byId = new Map(messages.map(m => [m.id, m]))
      for (const m of messages) m.files = []
      const files = await this.db.prepare(`SELECT f.id, f.message, f.name, length(f.bytes) size
          FROM messages m JOIN files f ON m.id=f.message WHERE m.ticket=? AND m.id BETWEEN ? AND ? ORDER BY f.id`)
        .all(id,messages[0]?.id ?? 0,messages.at(-1)?.id ?? 0)
      for (const f of files) {
        byId.get(Number(f.message))!.files.push({ id: Number(f.id), name: String(f.name), size: Number(f.size) })
      }
      const result = { ...ticket, messages, hasMore }
      return actor.role === 'admin' ? await deskDetail(this.db, actor, await this.ops.policy(), result) : result
    }, false)
  }

  async file(actor: Actor, id: string, fileId: number) {
    await this.get(actor, id)
    const file = await this.db.prepare(`SELECT f.name, f.bytes FROM files f JOIN messages m ON m.id = f.message
      WHERE f.id = ? AND m.ticket = ?`).get(fileId, id)
    if (!file) throw new HttpError(404, 'notFound')
    return { name: String(file.name), bytes: file.bytes as Uint8Array }
  }

  private async append(actor: Actor, id: string, action: Action, time: number, reply?: Reply) {
    const inserted = (await this.db.prepare('INSERT INTO messages(ticket, role, action, text, createdAt) VALUES(?,?,?,?,?) RETURNING id')
      .get(id, actor.role, action, reply?.text ?? '', time))!
    for (const file of reply?.files ?? []) {
      await this.db.prepare('INSERT INTO files(message, name, bytes) VALUES(?,?,?)').run(inserted.id, file.name, file.bytes)
    }
  }

  async create(actor: Actor, input: NewTicket, now = Date.now(), ip='') {
    if (actor.role !== 'client') throw new HttpError(403, 'forbidden')
    return this.transaction(async () => {
      await this.ops.requireCategory(input.category)
      await this.governance.enforce(actor,actor.id,ip,now,'create',false,!!input.files.length)
      const id = ticketId(now)
      await this.db.prepare(`INSERT INTO tickets(id,userId,name,email,title,category,priority,status,createdAt,updatedAt)
        VALUES(?,?,?,?,?,?,?,'open',?,?)`).run(id, actor.id, actor.name, actor.email,
          input.title, input.category, input.priority, now, now)
      await this.append(actor, id, 'reply', now, input)
      await this.ops.created(actor, id, input.category, input.priority, now)
      if (ip) await this.db.prepare('INSERT INTO ticket_origin VALUES(?,?)').run(id,ip)
      await this.notifications.publish('created',id,actor.id,now)
      return id
    })
  }

  async change(actor: Actor, id: string, action: Action, reply?: Reply, now = Date.now(), version?: number, ip='') {
    await this.transaction(async () => await this.transition(actor, id, action, reply, now, version,ip))
  }

  private async transition(actor: Actor, id: string, action: Action, reply: Reply | undefined, now: number, version?: number, ip='') {
      if (actor.role === 'admin') permit(actor)
      const t = await this.get(actor, id)
      if (version !== undefined && t.version !== version) throw new HttpError(409, 'stale')
      if (action === 'process' && actor.role !== 'admin') throw new HttpError(403, 'forbidden')
      if (action === 'reply' && !reply) throw new HttpError(400, 'invalid')
      const closed = t.status === 'closed'
      if ((action === 'close' && closed) || (action === 'reopen' && !closed) ||
          (action === 'process' && t.status !== 'replied')) throw new HttpError(409, 'stale')
      if (action!=='process') await this.governance.enforce(actor,t.userId,ip,now,action,closed,!!reply?.files.length)
      if (closed) {
        if (action === 'reply') await this.append(actor, id, 'reopen', now)
      }
      const status: Status = action === 'close' ? 'closed' : action === 'reply' && actor.role === 'admin' ? 'replied' : 'open'
      await this.append(actor, id, action, now, reply)
      await this.db.prepare('UPDATE tickets SET status=?, updatedAt=?, version=version+1 WHERE id=?').run(status, now, id)
      await this.db.prepare(`UPDATE ops SET waitingSince=CASE WHEN ?='open' THEN coalesce(waitingSince,?) END,
        firstReply=coalesce(firstReply,?), assignee=CASE WHEN assignee IN
          (SELECT id FROM staff WHERE enabled=1 AND level IN ('manager','agent')) THEN assignee ELSE ? END WHERE ticket=?`)
        .run(status, now, status === 'replied' ? now : null, status === 'replied' ? actor.id : null, id)
      await this.ops.audit(actor, { close: '关闭工单', reply: '回复工单', process: '转处理中', reopen: '重开工单' }[action], id, '', now)
      const event=actor.role==='admin' ? (action==='reply'?'answered':action==='close'?'closed':null)
        : closed?'reopened':action==='reply'?'followup':null
      if (event) await this.notifications.publish(event,id,t.userId,now)
  }

  async configure(actor: Actor, op: string, data: Record<string, unknown>, hash: string | null) {
    await this.transaction(async () => {
      if (op === 'member') await this.ops.saveMember(actor,data,hash)
      else if (op === 'snippet') await this.ops.saveSnippet(actor,data)
      else if (op === 'policy') await this.ops.savePolicy(actor,data)
      else if (op === 'rules') await this.governance.save(actor,data)
      else if (op === 'category') await this.ops.saveCategory(actor,data)
      else if (op === 'mail') await this.notifications.save(actor,data)
      else throw new HttpError(404, 'notFound')
    })
  }

  async batch(actor: Actor, data: Record<string, unknown>) {
    permit(actor)
    const { tickets, action, value } = data
    check(Array.isArray(tickets) && tickets.length > 0 && tickets.length <= PAGE_SIZE)
    const now = Date.now()
    await this.transaction(async () => {
      if (action === 'category') await this.ops.requireCategory(value)
      const labels: CategoryMap | Record<string, readonly string[]> = action === 'category' ? await this.ops.categoryMap(false) : priorities
      for (const item of tickets) {
        check(item && typeof item.id === 'string' && Number.isInteger(item.version))
        const id = item.id as string
        if (action === 'close' || action === 'reopen' || action === 'process') {
          await this.transition(actor, id, action, undefined, now, item.version)
          continue
        }
        const t = await this.get(actor, id)
        if (action === 'watch' || action === 'unwatch') {
          await this.db.prepare(action === 'watch' ? 'INSERT INTO watches VALUES(?,?) ON CONFLICT DO NOTHING' : 'DELETE FROM watches WHERE ticket=? AND staffId=?').run(id, actor.id)
          continue
        }
        if (t.version !== item.version) throw new HttpError(409, 'stale')
        if (action === 'assign') {
          check(value === null || typeof value === 'number')
          const name = value === null ? '未分派' : await this.ops.assignee(value)
          await this.db.prepare('UPDATE ops SET assignee=? WHERE ticket=?').run(value, id)
          await this.ops.audit(actor, '分派工单', id, name)
        } else if (action === 'note') {
          await this.db.prepare('INSERT INTO notes(ticket,author,body,time) VALUES(?,?,?,?)').run(id, actor.name, text(value, 4000), now)
          await this.ops.audit(actor, '内部备注', id)
        } else if (action === 'priority' || action === 'category') {
          check(typeof value === 'string' && Object.hasOwn(labels, value))
          await this.db.prepare(`UPDATE tickets SET ${action}=? WHERE id=?`).run(value, id)
          await this.ops.audit(actor, action === 'priority' ? '调整优先级' : '修改分类', id, `${labels[t[action]][0]} → ${labels[value][0]}`)
        } else throw new HttpError(400, 'invalid')
        await this.db.prepare('UPDATE tickets SET version=version+1 WHERE id=?').run(id)
      }
    })
  }
}
