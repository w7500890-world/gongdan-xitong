import type { Database } from './database.ts'
import { categories as builtInCategories, priorities, type Actor, type Category, type CategoryMap, type Priority } from '../shared/tickets.ts'
import { type Member, type Policy, type Context, type Snippet, type TicketCategory } from '../shared/desk.ts'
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

// Keep password derivation outside the write transaction.
export async function memberHash(actor: Actor, data: Record<string, unknown>) {
  permit(actor, true)
  const password = data.password
  if (data.id && (password === undefined || password === '')) return null
  check(typeof password === 'string' && password.trim().length >= 16 && password.length <= 128)
  return passwordHash(password)
}

export class Operations {
  db: Database
  constructor(db: Database) {
    this.db = db
  }
  async initialize(login:string) {
    const db=this.db
    if(!/^[a-z0-9_.@-]{2,48}$/.test(login)||login==='admin')throw Error('请设置独立的 TICKETS_ADMIN')
    await db.prepare(`INSERT INTO staff(id,login,name,hash,level,enabled) VALUES(0,?,'管理员','','manager',1)
      ON CONFLICT(id) DO UPDATE SET login=excluded.login WHERE staff.login<>excluded.login`).run(login)

    const now = Date.now()
    for (const [key, names] of Object.entries(builtInCategories)) {
      await db.prepare(`INSERT INTO ticket_categories(key,zh,en,enabled,created_at,updated_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING`).run(key, names[0], names[1], 1, now, now)
    }

    const diagnosticReply = '您好，请提供出错时间、模型名称和复现步骤，方便我们定位问题。请勿发送密钥或密码。'
    if (!await db.prepare('SELECT 1 FROM policy').get()) {
      const initial: Policy = { minutes: { high: 60, normal: 240, low: 1440 }, routes: {} }
      await db.prepare('INSERT INTO policy VALUES(1,?)').run(JSON.stringify(initial))
      await db.prepare('INSERT INTO snippets(title,body) VALUES(?,?)').run('补充排查信息',diagnosticReply)
      await db.prepare('INSERT INTO snippets(title,body) VALUES(?,?)').run('确认恢复','您好，相关问题已处理，请您重新尝试，如仍有异常请在本工单中继续反馈。')
      // Backfill existing installations without touching customer-visible messages.
      await db.exec(`INSERT INTO ops(ticket,waitingSince,firstReply,firstDue)
        SELECT id, CASE WHEN status='open' THEN updatedAt END,
          (SELECT min(m.createdAt) FROM messages m WHERE m.ticket=t.id AND m.role='admin' AND action='reply'),
          createdAt + 60000 * CASE priority WHEN 'high' THEN 60 WHEN 'low' THEN 1440 ELSE 240 END FROM tickets t`)
    } else {
      // Migrate only the untouched built-in reply, not edited templates or sent messages.
      await db.prepare('UPDATE snippets SET body=? WHERE id=1 AND title=? AND body=?').run(diagnosticReply,'补充排查信息',
        '您好，请提供出错时间、模型名称与 Request ID，方便我们定位问题。请勿发送密钥或密码。')
    }
  }

  async audit(actor: Actor, event: string, target: string, detail = '', now = Date.now()) {
    const who = actor.role === 'admin' ? `${actor.name} #${actor.id}` : `用户 #${actor.id}`
    await this.db.prepare('INSERT INTO audit(operator,event,target,detail,time) VALUES(?,?,?,?,?)').run(who, event, target, detail, now)
  }

  async policy(): Promise<Policy> { return JSON.parse(String((await this.db.prepare('SELECT json FROM policy WHERE id=1').get())!.json)) }

  async categoryRows(includeDisabled = true) {
    const where = includeDisabled ? '' : ' WHERE enabled=1'
    return await this.db.prepare(`SELECT key,zh,en,enabled FROM ticket_categories${where} ORDER BY created_at,key`).all() as unknown as TicketCategory[]
  }

  async categoryMap(activeOnly = true): Promise<CategoryMap> {
    const rows = await this.categoryRows(!activeOnly)
    return Object.fromEntries(rows.map(row => [row.key, [row.zh, row.en] as const]))
  }

  async customerCategories(user: number) {
    // Retired labels are only visible on the owner's historical tickets, never as new choices.
    const rows = await this.db.prepare(`SELECT key,zh,en,enabled FROM ticket_categories c
      WHERE enabled=1 OR EXISTS(SELECT 1 FROM tickets t WHERE t.userId=? AND t.category=c.key)
      ORDER BY created_at,key`).all(user) as unknown as TicketCategory[]
    const categories: CategoryMap = {}, retiredCategories: CategoryMap = {}
    for (const row of rows) {
      const group = row.enabled ? categories : retiredCategories
      group[row.key] = [row.zh,row.en]
    }
    return { categories, retiredCategories }
  }

  async requireCategory(key: unknown, active = true) {
    check(typeof key === 'string' && /^[a-z][a-z0-9_-]{1,31}$/.test(key))
    const row = await this.db.prepare('SELECT enabled FROM ticket_categories WHERE key=?').get(key)
    check(row && (!active || Number(row.enabled) === 1))
    return key
  }

  async context(actor: Actor): Promise<Context> {
    // Retired roles stay visible for reassignment without granting any new privileges.
    const members = await this.db.prepare(`SELECT s.id, login, s.name,
      CASE WHEN level IN ('manager','agent') THEN level ELSE '' END level,
      CASE WHEN level IN ('manager','agent') THEN enabled ELSE 0 END enabled, coalesce(c.n,0) load FROM staff s
      LEFT JOIN queue_counts c ON c.bucket=cast(s.id AS TEXT) ORDER BY s.id`)
      .all() as unknown as Member[]
    const snippets = await this.db.prepare('SELECT * FROM snippets ORDER BY id DESC').all() as unknown as Snippet[]
    const me = members.find(m => m.id === actor.id)
    if (!me?.level) throw new HttpError(401,'auth')
    return { me: { ...me, level:me.level }, members, snippets, policy: await this.policy(), categories: await this.categoryRows() }
  }

  async assignee(id: unknown) {
    check(typeof id === 'number' && Number.isSafeInteger(id))
    const member = await this.db.prepare("SELECT name FROM staff WHERE id=? AND enabled=1 AND level IN ('manager','agent')").get(id)
    check(member)
    return String(member.name)
  }

  async savePolicy(actor: Actor, data: Record<string, unknown>) {
    permit(actor, true)
    const policy = data as unknown as Policy
    check(policy.minutes && typeof policy.minutes === 'object' && Object.keys(policy.minutes).length === Object.keys(priorities).length)
    check(policy.routes && typeof policy.routes === 'object' && !Array.isArray(policy.routes))
    for (const p of Object.keys(priorities) as Priority[]) {
      const n = policy.minutes[p]
      check(Number.isInteger(n) && n >= 1 && n <= 43200)
    }
    const categoryMap = await this.categoryMap()
    for (const [category, id] of Object.entries(policy.routes)) {
      check(Object.hasOwn(categoryMap, category))
      await this.assignee(id)
    }
    const json = JSON.stringify({ minutes: policy.minutes, routes: policy.routes })
    await this.db.prepare('UPDATE policy SET json=? WHERE id=1').run(json)
    await this.audit(actor, '更新策略', '响应时限与路由', json)
  }

  async saveMember(actor: Actor, data: Record<string, unknown>, hash: string | null) {
    permit(actor, true)
    const name = text(data.name, 40)
    const login = text(data.login, 48).toLowerCase()
    const { id, level, enabled } = data
    check(/^[a-z0-9_.@-]{2,48}$/.test(login) && login !== 'admin')
    check(level === 'manager' || level === 'agent')
    check(enabled === 0 || enabled === 1)
    check(id === undefined || (typeof id === 'number' && id > 0 && id !== actor.id))
    check(id || hash)
    const row = await this.db.prepare('SELECT id FROM staff WHERE login=?').get(login)
    if (row && row.id !== id) throw new HttpError(409, 'duplicate')
    if (id) {
      check(row?.id === id)
      if (!enabled && (Object.values((await this.policy()).routes).includes(id) || await this.db.prepare(
        "SELECT 1 FROM ops o JOIN tickets t ON t.id=o.ticket WHERE assignee=? AND status!='closed'").get(id))) {
        throw new HttpError(409, 'assigned')
      }
      await this.db.prepare('UPDATE staff SET name=?,level=?,enabled=?,hash=coalesce(?,hash),revision=revision+1 WHERE id=?')
        .run(name, level, enabled, hash, id)
    } else {
      await this.db.prepare('INSERT INTO staff(login,name,level,enabled,hash) VALUES(?,?,?,?,?)').run(login, name, level, enabled, hash)
    }
    await this.audit(actor, id ? '编辑账号' : '新增账号', login, `${level} · ${enabled ? '启用' : '停用'}${id && hash ? ' · 重置密码' : ''}`)
  }

  async saveSnippet(actor: Actor, data: Record<string, unknown>) {
    permit(actor, true)
    const id = data.id
    if (id !== undefined) check(typeof id === 'number' && await this.db.prepare('SELECT 1 FROM snippets WHERE id=?').get(id))
    if (data.remove) {
      check(typeof id === 'number')
      await this.db.prepare('DELETE FROM snippets WHERE id=?').run(id)
    }
    else {
      const title = text(data.title, 60), body = text(data.body, 4000)
      if (id) await this.db.prepare('UPDATE snippets SET title=?,body=? WHERE id=?').run(title, body, id)
      else await this.db.prepare('INSERT INTO snippets(title,body) VALUES(?,?)').run(title, body)
    }
    await this.audit(actor, data.remove ? '删除快捷回复' : '保存快捷回复', String(id || data.title))
  }

  async saveCategory(actor: Actor, data: Record<string, unknown>) {
    permit(actor, true)
    const key = text(data.key, 32).toLowerCase()
    check(/^[a-z][a-z0-9_-]{1,31}$/.test(key))
    // Older admin pages send remove:true for deletion and enabled:1 for edits.
    const action = data.action ?? (data.remove === true ? 'remove' : data.enabled === 1 ? 'edit' : 'create')
    check(action === 'create' || action === 'edit' || action === 'remove' || action === 'restore')
    const existing = await this.db.prepare('SELECT enabled FROM ticket_categories WHERE key=?').get(key)
    if (action === 'create' && existing) throw new HttpError(409, 'duplicateCategory')
    if (action !== 'create' && existing?.enabled !== (action === 'restore' ? 0 : 1)) throw new HttpError(409, 'conflict')
    if (action === 'remove' || action === 'restore') {
      if (action === 'remove') {
        if (Object.hasOwn((await this.policy()).routes,key)) throw new HttpError(409, 'categoryInUse')
        if (Number((await this.db.prepare('SELECT count(*) n FROM ticket_categories WHERE enabled=1').get())!.n) <= 1) {
          throw new HttpError(409, 'lastCategory')
        }
      }
      await this.db.prepare('UPDATE ticket_categories SET enabled=?,updated_at=? WHERE key=?').run(Number(action === 'restore'),Date.now(),key)
      await this.audit(actor, action === 'remove' ? '删除工单分类' : '恢复工单分类', key)
      return
    }
    const zh = text(data.zh, 40)
    const en = text(data.en, 40)
    const now = Date.now()
    if (existing) await this.db.prepare('UPDATE ticket_categories SET zh=?,en=?,updated_at=? WHERE key=?').run(zh,en,now,key)
    else await this.db.prepare('INSERT INTO ticket_categories(key,zh,en,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?)').run(key,zh,en,1,now,now)
    await this.audit(actor, existing ? '编辑工单分类' : '新增工单分类', key, `${zh} / ${en}`)
  }

  async created(actor: Actor, id: string, category: Category, priority: Priority, now: number) {
    const policy = await this.policy()
    const owner = Object.hasOwn(policy.routes,category) ? policy.routes[category] : null
    await this.db.prepare('INSERT INTO ops(ticket,assignee,waitingSince,firstDue) VALUES(?,?,?,?)').run(id, owner, now, now + policy.minutes[priority]*60000)
    await this.audit(actor, '创建工单', id, owner === null ? '' : '自动分派给 ' + await this.assignee(owner), now)
  }
}
