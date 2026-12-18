import type { DatabaseSync } from 'node:sqlite'
import { categories, priorities, type Actor, type Category, type Priority } from '../shared/tickets.ts'
import { type Member, type Policy, type Context, type Snippet } from '../shared/desk.ts'
import { HttpError } from './input.ts'
import { passwordHash } from './auth.ts'

export function check(value: unknown): asserts value {
  if (!value) throw new HttpError(400, 'invalid')
}
export function text(value: unknown, limit: number) {
  check(typeof value === 'string' && value.trim() && value.length <= limit)
  return value.trim()
}
export function permit(actor: Actor, manager = false) {
  if (actor.role !== 'admin' || (actor.level !== 'manager' && (manager || actor.level !== 'agent'))) {
    throw new HttpError(403, 'forbidden')
  }
}

// Keep expensive password derivation outside the SQLite write lock.
export async function memberHash(actor: Actor, data: Record<string, unknown>) {
  permit(actor, true)
  const password = data.password
  if (data.id && (password === undefined || password === '')) return null
  check(typeof password === 'string' && password.trim().length >= 16 && password.length <= 128)
  return passwordHash(password)
}

export class Operations {
  db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS staff (
        id INTEGER PRIMARY KEY, login TEXT NOT NULL UNIQUE, name TEXT NOT NULL, hash TEXT NOT NULL,
        level TEXT NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      INSERT OR IGNORE INTO staff(id,login,name,hash,level,enabled) VALUES(0,'admin','管理员','','manager',1);
      CREATE TABLE IF NOT EXISTS ops (
        ticket TEXT PRIMARY KEY REFERENCES tickets(id), assignee INTEGER REFERENCES staff(id),
        waitingSince INTEGER, firstReply INTEGER, firstDue INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS assigned ON ops(assignee);
      CREATE TABLE IF NOT EXISTS watches (
        ticket TEXT REFERENCES tickets(id), staffId INTEGER REFERENCES staff(id), PRIMARY KEY(ticket,staffId)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY, ticket TEXT NOT NULL REFERENCES tickets(id), author TEXT NOT NULL, body TEXT NOT NULL, time INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS notes_by_ticket ON notes(ticket,id);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, operator TEXT NOT NULL, event TEXT NOT NULL, target TEXT NOT NULL, detail TEXT NOT NULL, time INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS audit_by_target ON audit(target,id);
      CREATE INDEX IF NOT EXISTS audit_by_time ON audit(time);
      CREATE TABLE IF NOT EXISTS snippets (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS policy (id INTEGER PRIMARY KEY, json TEXT NOT NULL) STRICT;
    `)
    const diagnosticReply = '您好，请提供出错时间、模型名称和复现步骤，方便我们定位问题。请勿发送密钥或密码。'
    if (!db.prepare('SELECT 1 FROM policy').get()) {
      const initial: Policy = { minutes: { high: 60, normal: 240, low: 1440 }, routes: {} }
      db.prepare('INSERT INTO policy VALUES(1,?)').run(JSON.stringify(initial))
      db.prepare('INSERT INTO snippets(title,body) VALUES(?,?)').run('补充排查信息',diagnosticReply)
      db.prepare('INSERT INTO snippets(title,body) VALUES(?,?)').run('确认恢复','您好，相关问题已处理，请您重新尝试，如仍有异常请在本工单中继续反馈。')
      // Backfill existing installations without touching customer-visible messages.
      db.exec(`INSERT INTO ops(ticket,waitingSince,firstReply,firstDue)
        SELECT id, CASE WHEN status='open' THEN updatedAt END,
          (SELECT min(m.createdAt) FROM messages m WHERE m.ticket=t.id AND m.role='admin' AND action='reply'),
          createdAt + 60000 * CASE priority WHEN 'high' THEN 60 WHEN 'low' THEN 1440 ELSE 240 END FROM tickets t`)
    } else {
      // Migrate only the untouched built-in reply, not edited templates or sent messages.
      db.prepare('UPDATE snippets SET body=? WHERE id=1 AND title=? AND body=?').run(diagnosticReply,'补充排查信息',
        '您好，请提供出错时间、模型名称与 Request ID，方便我们定位问题。请勿发送密钥或密码。')
    }
  }

  audit(actor: Actor, event: string, target: string, detail = '', now = Date.now()) {
    const who = actor.role === 'admin' ? `${actor.name} #${actor.id}` : `用户 #${actor.id}`
    this.db.prepare('INSERT INTO audit(operator,event,target,detail,time) VALUES(?,?,?,?,?)').run(who, event, target, detail, now)
  }

  policy(): Policy { return JSON.parse(String(this.db.prepare('SELECT json FROM policy WHERE id=1').get()!.json)) }

  context(actor: Actor): Context {
    // Retired roles stay visible for reassignment without granting any new privileges.
    const members = this.db.prepare(`SELECT s.id, login, s.name,
      CASE WHEN level IN ('manager','agent') THEN level ELSE '' END level,
      CASE WHEN level IN ('manager','agent') THEN enabled ELSE 0 END enabled, coalesce(c.n,0) load FROM staff s
      LEFT JOIN queue_counts c ON c.bucket=cast(s.id AS TEXT) ORDER BY s.id`)
      .all() as unknown as Member[]
    const snippets = this.db.prepare('SELECT * FROM snippets ORDER BY id DESC').all() as unknown as Snippet[]
    const me = members.find(m => m.id === actor.id)
    if (!me?.level) throw new HttpError(401,'auth')
    return { me: { ...me, level:me.level }, members, snippets, policy: this.policy() }
  }

  assignee(id: unknown) {
    check(typeof id === 'number' && Number.isSafeInteger(id))
    const member = this.db.prepare("SELECT name FROM staff WHERE id=? AND enabled=1 AND level IN ('manager','agent')").get(id)
    check(member)
    return String(member.name)
  }

  savePolicy(actor: Actor, data: Record<string, unknown>) {
    permit(actor, true)
    const policy = data as unknown as Policy
    check(policy.minutes && typeof policy.minutes === 'object' && Object.keys(policy.minutes).length === Object.keys(priorities).length)
    check(policy.routes && typeof policy.routes === 'object' && !Array.isArray(policy.routes))
    for (const p of Object.keys(priorities) as Priority[]) {
      const n = policy.minutes[p]
      check(Number.isInteger(n) && n >= 1 && n <= 43200)
    }
    for (const [category, id] of Object.entries(policy.routes)) {
      check(Object.hasOwn(categories, category))
      this.assignee(id)
    }
    const json = JSON.stringify({ minutes: policy.minutes, routes: policy.routes })
    this.db.prepare('UPDATE policy SET json=? WHERE id=1').run(json)
    this.audit(actor, '更新策略', '响应时限与路由', json)
  }

  saveMember(actor: Actor, data: Record<string, unknown>, hash: string | null) {
    permit(actor, true)
    const name = text(data.name, 40)
    const login = text(data.login, 48).toLowerCase()
    const { id, level, enabled } = data
    check(/^[a-z0-9_.@-]{2,48}$/.test(login) && login !== 'admin')
    check(level === 'manager' || level === 'agent')
    check(enabled === 0 || enabled === 1)
    check(id === undefined || (typeof id === 'number' && id > 0 && id !== actor.id))
    check(id || hash)
    const row = this.db.prepare('SELECT id FROM staff WHERE login=?').get(login)
    if (row && row.id !== id) throw new HttpError(409, 'duplicate')
    if (id) {
      check(row?.id === id)
      if (!enabled && (Object.values(this.policy().routes).includes(id) || this.db.prepare(
        "SELECT 1 FROM ops o JOIN tickets t ON t.id=o.ticket WHERE assignee=? AND status!='closed'").get(id))) {
        throw new HttpError(409, 'assigned')
      }
      this.db.prepare('UPDATE staff SET name=?,level=?,enabled=?,hash=coalesce(?,hash),revision=revision+1 WHERE id=?')
        .run(name, level, enabled, hash, id)
    } else {
      this.db.prepare('INSERT INTO staff(login,name,level,enabled,hash) VALUES(?,?,?,?,?)').run(login, name, level, enabled, hash)
    }
    this.audit(actor, id ? '编辑账号' : '新增账号', login, `${level} · ${enabled ? '启用' : '停用'}${id && hash ? ' · 重置密码' : ''}`)
  }

  saveSnippet(actor: Actor, data: Record<string, unknown>) {
    permit(actor, true)
    const id = data.id
    if (id !== undefined) check(typeof id === 'number' && this.db.prepare('SELECT 1 FROM snippets WHERE id=?').get(id))
    if (data.remove) {
      check(typeof id === 'number')
      this.db.prepare('DELETE FROM snippets WHERE id=?').run(id)
    }
    else {
      const title = text(data.title, 60), body = text(data.body, 4000)
      if (id) this.db.prepare('UPDATE snippets SET title=?,body=? WHERE id=?').run(title, body, id)
      else this.db.prepare('INSERT INTO snippets(title,body) VALUES(?,?)').run(title, body)
    }
    this.audit(actor, data.remove ? '删除快捷回复' : '保存快捷回复', String(id || data.title))
  }

  created(actor: Actor, id: string, category: Category, priority: Priority, now: number) {
    const policy = this.policy()
    const owner = policy.routes[category] ?? null
    this.db.prepare('INSERT INTO ops(ticket,assignee,waitingSince,firstDue) VALUES(?,?,?,?)').run(id, owner, now, now + policy.minutes[priority]*60000)
    this.audit(actor, '创建工单', id, owner === null ? '' : '自动分派给 ' + this.assignee(owner), now)
  }
}
