import { DatabaseSync } from 'node:sqlite'
import { randomInt } from 'node:crypto'
import { categories, MESSAGE_PAGE, PAGE_SIZE, priorities } from '../shared/tickets.ts'
import { Governance } from './governance.ts'
import { Notifications } from './notifications.ts'
import { installQueue } from './queue-index.ts'
import { customerList } from './customer.ts'
import { Operations, check, permit, text } from './operations.ts'
import { initUpdates } from './updates.ts'
import { deskList, deskDetail } from './reports.ts'
import type { Ticket, Conversation, Actor, Message, TicketPage, Status, Action } from '../shared/tickets.ts'
import { HttpError, type NewTicket, type Reply } from './input.ts'

function ticketId(now: number) {
  const day = new Date(now + 8 * 3600000).toISOString().slice(0, 10).replaceAll('-', '')
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
  return day + '-' + Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('')
}

export class Store {
  db: DatabaseSync
  ops: Operations
  governance: Governance
  notifications: Notifications
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS customer_logouts (
        fingerprint BLOB PRIMARY KEY, expires INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS customer_logouts_expiry ON customer_logouts(expires);
      CREATE TABLE IF NOT EXISTS desk_devices (
        fingerprint BLOB PRIMARY KEY, staff_id INTEGER NOT NULL, revision INTEGER NOT NULL,
        host_user INTEGER NOT NULL, expires INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS desk_devices_expiry ON desk_devices(expires);
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY, userId INTEGER NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL,
        title TEXT NOT NULL, category TEXT NOT NULL, priority TEXT NOT NULL,
        status TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_user ON tickets(userId, updatedAt DESC);
      CREATE INDEX IF NOT EXISTS by_time ON tickets(updatedAt DESC);
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id),
        role TEXT NOT NULL, action TEXT NOT NULL, text TEXT NOT NULL, createdAt INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS thread ON messages(ticket, id);
      CREATE INDEX IF NOT EXISTS staff_replies ON messages(ticket,id) WHERE role='admin' AND action='reply';
      CREATE TABLE IF NOT EXISTS customer_flags (
        ticket TEXT PRIMARY KEY REFERENCES tickets(id), pinned INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY, message INTEGER NOT NULL REFERENCES messages(id),
        name TEXT NOT NULL, bytes BLOB NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS by_message ON files(message);
    `)
    this.ops = this.transaction(() => new Operations(this.db))
    initUpdates(this.db)
    this.governance = new Governance(this.ops)
    this.notifications = new Notifications(this.ops)
    this.transaction(() => installQueue(this.db))
  }

  // Acquire the writer lock before checking quotas or changing a ticket in either process.
  transaction<T>(fn: () => T, write = true) {
    this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    try {
      const value = fn()
      this.db.exec('COMMIT')
      return value
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  list(actor: Actor, query = new URLSearchParams(), ip=''): TicketPage {
    if (actor.role === 'admin') return this.transaction(() => deskList(this.db, actor, this.ops.policy(), query), false)
    return this.transaction(() => ({ ...customerList(this.db,actor,query), ...this.governance.snapshot(actor.id,ip), responseMinutes:this.ops.policy().minutes }),false)
  }

  preference(actor: Actor, id: string, data: Record<string, unknown>) {
    if (actor.role !== 'client') throw new HttpError(403,'forbidden')
    this.transaction(() => {
      this.get(actor,id)
      const { seen, pinned } = data
      if (typeof pinned === 'boolean') {
        this.db.prepare(`INSERT INTO customer_flags(ticket,pinned) VALUES(?,?)
          ON CONFLICT(ticket) DO UPDATE SET pinned=excluded.pinned`).run(id,Number(pinned))
      } else {
        check(typeof seen === 'number' && Number.isSafeInteger(seen) && this.db.prepare('SELECT 1 FROM messages WHERE ticket=? AND id=?').get(id,seen))
        this.db.prepare(`INSERT INTO customer_flags(ticket,seen) VALUES(?,?)
          ON CONFLICT(ticket) DO UPDATE SET seen=excluded.seen WHERE seen<excluded.seen`).run(id,seen)
      }
    })
  }

  private get(actor: Actor, id: string) {
    const ticket = this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as unknown as Ticket | undefined
    if (!ticket || (actor.role === 'client' && actor.id !== ticket.userId)) throw new HttpError(404, 'notFound')
    return ticket
  }

  detail(actor: Actor, id: string, recent = false, before?: number): Conversation {
    return this.transaction(() => {
      const ticket = this.get(actor, id)
      const args: (string | number)[] = [id]
      if (before !== undefined) { check(Number.isSafeInteger(before) && before > 0); args.push(before) }
      const messages = this.db.prepare(`SELECT id,role,action,text,createdAt FROM messages WHERE ticket=?
        ${before === undefined ? '' : 'AND id<?'} ORDER BY id DESC ${recent ? `LIMIT ${MESSAGE_PAGE+1}` : ''}`)
        .all(...args) as unknown as Message[]
      const hasMore = recent && messages.length > MESSAGE_PAGE
      if (hasMore) messages.pop()
      messages.reverse()
      const byId = new Map(messages.map(m => [m.id, m]))
      for (const m of messages) m.files = []
      const files = this.db.prepare(`SELECT f.id, f.message, f.name, length(f.bytes) size
          FROM messages m JOIN files f ON m.id=f.message WHERE m.ticket=? AND m.id BETWEEN ? AND ? ORDER BY f.id`)
        .all(id,messages[0]?.id ?? 0,messages.at(-1)?.id ?? 0)
      for (const f of files) {
        byId.get(Number(f.message))!.files.push({ id: Number(f.id), name: String(f.name), size: Number(f.size) })
      }
      const result = { ...ticket, messages, hasMore }
      return actor.role === 'admin' ? deskDetail(this.db, actor, this.ops.policy(), result) : result
    }, false)
  }

  file(actor: Actor, id: string, fileId: number) {
    this.get(actor, id)
    const file = this.db.prepare(`SELECT f.name, f.bytes FROM files f JOIN messages m ON m.id = f.message
      WHERE f.id = ? AND m.ticket = ?`).get(fileId, id)
    if (!file) throw new HttpError(404, 'notFound')
    return { name: String(file.name), bytes: file.bytes as Uint8Array }
  }

  private append(actor: Actor, id: string, action: Action, time: number, reply?: Reply) {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO messages(ticket, role, action, text, createdAt) VALUES(?,?,?,?,?)')
      .run(id, actor.role, action, reply?.text ?? '', time)
    for (const file of reply?.files ?? []) {
      this.db.prepare('INSERT INTO files(message, name, bytes) VALUES(?,?,?)').run(lastInsertRowid, file.name, file.bytes)
    }
  }

  create(actor: Actor, input: NewTicket, now = Date.now(), ip='') {
    if (actor.role !== 'client') throw new HttpError(403, 'forbidden')
    return this.transaction(() => {
      this.governance.enforce(actor,actor.id,ip,now,'create',false,!!input.files.length)
      const id = ticketId(now)
      this.db.prepare(`INSERT INTO tickets(id,userId,name,email,title,category,priority,status,createdAt,updatedAt)
        VALUES(?,?,?,?,?,?,?,'open',?,?)`).run(id, actor.id, actor.name, actor.email,
          input.title, input.category, input.priority, now, now)
      this.append(actor, id, 'reply', now, input)
      this.ops.created(actor, id, input.category, input.priority, now)
      if (ip) this.db.prepare('INSERT INTO ticket_origin VALUES(?,?)').run(id,ip)
      this.notifications.publish('created',id,actor.id,actor.email,now)
      return id
    })
  }

  change(actor: Actor, id: string, action: Action, reply?: Reply, now = Date.now(), version?: number, ip='') {
    this.transaction(() => this.transition(actor, id, action, reply, now, version,ip))
  }

  private transition(actor: Actor, id: string, action: Action, reply: Reply | undefined, now: number, version?: number, ip='') {
      if (actor.role === 'admin') permit(actor)
      const t = this.get(actor, id)
      if (version !== undefined && t.version !== version) throw new HttpError(409, 'stale')
      if (action === 'process' && actor.role !== 'admin') throw new HttpError(403, 'forbidden')
      if (action === 'reply' && !reply) throw new HttpError(400, 'invalid')
      const closed = t.status === 'closed'
      if ((action === 'close' && closed) || (action === 'reopen' && !closed) ||
          (action === 'process' && t.status !== 'replied')) throw new HttpError(409, 'stale')
      if (action!=='process') this.governance.enforce(actor,t.userId,ip,now,action,closed,!!reply?.files.length)
      if (closed) {
        if (action === 'reply') this.append(actor, id, 'reopen', now)
      }
      const status: Status = action === 'close' ? 'closed' : action === 'reply' && actor.role === 'admin' ? 'replied' : 'open'
      this.append(actor, id, action, now, reply)
      this.db.prepare('UPDATE tickets SET status=?, updatedAt=?, version=version+1 WHERE id=?').run(status, now, id)
      this.db.prepare(`UPDATE ops SET waitingSince=CASE WHEN ?='open' THEN coalesce(waitingSince,?) END,
        firstReply=coalesce(firstReply,?), assignee=CASE WHEN assignee IN
          (SELECT id FROM staff WHERE enabled=1 AND level IN ('manager','agent')) THEN assignee ELSE ? END WHERE ticket=?`)
        .run(status, now, status === 'replied' ? now : null, status === 'replied' ? actor.id : null, id)
      this.ops.audit(actor, { close: '关闭工单', reply: '回复工单', process: '转处理中', reopen: '重开工单' }[action], id, '', now)
      const event=actor.role==='admin' ? (action==='reply'?'answered':action==='close'?'closed':null)
        : closed?'reopened':action==='reply'?'followup':null
      if (event) this.notifications.publish(event,id,t.userId,t.email,now)
  }

  configure(actor: Actor, op: string, data: Record<string, unknown>, hash: string | null) {
    this.transaction(() => {
      if (op === 'member') this.ops.saveMember(actor,data,hash)
      else if (op === 'snippet') this.ops.saveSnippet(actor,data)
      else if (op === 'policy') this.ops.savePolicy(actor,data)
      else if (op === 'rules') this.governance.save(actor,data)
      else if (op === 'mail') this.notifications.save(actor,data)
      else throw new HttpError(404, 'notFound')
    })
  }

  batch(actor: Actor, data: Record<string, unknown>) {
    permit(actor)
    const { tickets, action, value } = data
    check(Array.isArray(tickets) && tickets.length > 0 && tickets.length <= PAGE_SIZE)
    const now = Date.now()
    this.transaction(() => {
      for (const item of tickets) {
        check(item && typeof item.id === 'string' && Number.isInteger(item.version))
        const id = item.id as string
        if (action === 'close' || action === 'reopen' || action === 'process') {
          this.transition(actor, id, action, undefined, now, item.version)
          continue
        }
        const t = this.get(actor, id)
        if (action === 'watch' || action === 'unwatch') {
          this.db.prepare(action === 'watch' ? 'INSERT OR IGNORE INTO watches VALUES(?,?)' : 'DELETE FROM watches WHERE ticket=? AND staffId=?').run(id, actor.id)
          continue
        }
        if (t.version !== item.version) throw new HttpError(409, 'stale')
        if (action === 'assign') {
          check(value === null || typeof value === 'number')
          const name = value === null ? '未分派' : this.ops.assignee(value)
          this.db.prepare('UPDATE ops SET assignee=? WHERE ticket=?').run(value, id)
          this.ops.audit(actor, '分派工单', id, name)
        } else if (action === 'note') {
          this.db.prepare('INSERT INTO notes(ticket,author,body,time) VALUES(?,?,?,?)').run(id, actor.name, text(value, 4000), now)
          this.ops.audit(actor, '内部备注', id)
        } else if (action === 'priority' || action === 'category') {
          const labels: Record<string, readonly string[]> = action === 'priority' ? priorities : categories
          check(typeof value === 'string' && Object.hasOwn(labels, value))
          this.db.prepare(`UPDATE tickets SET ${action}=? WHERE id=?`).run(value, id)
          this.ops.audit(actor, action === 'priority' ? '调整优先级' : '修改分类', id, `${labels[t[action]][0]} → ${labels[value][0]}`)
        } else throw new HttpError(400, 'invalid')
        this.db.prepare('UPDATE tickets SET version=version+1 WHERE id=?').run(id)
      }
    })
  }
}
