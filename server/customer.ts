import type { Database } from './database.ts'
import { priorities, statuses, PAGE_SIZE, type Actor, type CategoryMap, type Ticket } from '../shared/tickets.ts'

const unread = `EXISTS(SELECT 1 FROM messages m WHERE m.ticket=t.id AND m.role='admin'
  AND m.action='reply' AND m.id>coalesce(c.seen,0))`
const joined = ' FROM tickets t LEFT JOIN customer_flags c ON c.ticket=t.id WHERE t.userId=?'

export async function customerList(db: Database, actor: Actor, query: URLSearchParams, categories: CategoryMap) {
  const where: string[] = []
  const args: (string | number)[] = [actor.id]
  for (const [field, labels] of Object.entries({ status: statuses, category: categories, priority: priorities })) {
    const value = query.get(field)
    if (value && Object.hasOwn(labels,value)) { where.push(`t.${field}=?`); args.push(value) }
  }
  if (query.get('unread') === '1') where.push(unread)
  if (query.get('pinned') === '1') where.push('c.pinned=1')
  if (query.get('files') === '1') where.push('EXISTS(SELECT 1 FROM messages m JOIN files f ON f.message=m.id WHERE m.ticket=t.id)')
  const q = query.get('q')?.trim().slice(0,120).toLowerCase()
  if (q) {
    const clauses = [`strpos(lower(t.id||' '||t.title),?)>0`,
      `EXISTS(SELECT 1 FROM messages m LEFT JOIN files f ON m.id=f.message WHERE m.ticket=t.id
      AND (strpos(lower(m.text),?)>0 OR strpos(lower(f.name),?)>0))`]
    args.push(q,q,q)
    for (const [key, names] of Object.entries(categories)) {
      if (names.some(name => name.toLowerCase().includes(q))) { clauses.push('t.category=?'); args.push(key) }
    }
    where.push('('+clauses.join(' OR ')+')')
  }
  const from = joined + (where.length ? ' AND '+where.join(' AND ') : '')
  const page = Math.min(1000000, Math.max(1,parseInt(query.get('page') || '') || 1))
  const sort = query.get('sort') === 'created' ? 't.createdAt DESC' : query.get('sort') === 'priority'
    ? `CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,t.updatedAt DESC` : 't.updatedAt DESC'
  const items = await db.prepare(`SELECT t.*,coalesce(c.pinned,0) pinned,${unread} unread ${from}
    ORDER BY coalesce(c.pinned,0) DESC,${sort},t.id DESC LIMIT ? OFFSET ?`)
    .all(...args, PAGE_SIZE, (page-1)*PAGE_SIZE) as unknown as Ticket[]
  const summary = (await db.prepare(`SELECT count(*) n,count(*) FILTER(WHERE t.status!='closed') active,
    count(*) FILTER(WHERE ${unread}) unreadTotal ${joined}`).get(actor.id))!
  const total = where.length ? (await db.prepare('SELECT count(*) n'+from).get(...args))!.n : summary.n
  return { items, total:Number(total), active:Number(summary.active), unreadTotal:Number(summary.unreadTotal),
    user: { id:actor.id, name:actor.name } }
}
