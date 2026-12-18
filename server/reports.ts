import type { DatabaseSync } from 'node:sqlite'
import { categories, priorities, statuses, PAGE_SIZE, type Actor, type Conversation } from '../shared/tickets.ts'
import { reportDate, reportDayMs, reportMaxDays, type DeskPage, type DeskDetail, type Policy, type Report } from '../shared/desk.ts'
import { HttpError } from './input.ts'

// Use server time and the current policy for the live queue. Initial targets are kept for reports.
function queue(policy: Policy) {
  const { high, low, normal } = policy.minutes
  return `WITH queue AS (SELECT t.*,o.assignee,
    waitingSince+60000*CASE priority WHEN 'high' THEN ${high} WHEN 'low' THEN ${low} ELSE ${normal} END deadline,
    EXISTS(SELECT 1 FROM watches w WHERE w.ticket=t.id AND w.staffId=?) watching
    FROM tickets t JOIN ops o ON o.ticket=t.id)`
}

export function deskList(db: DatabaseSync, actor: Actor, policy: Policy, query: URLSearchParams): DeskPage {
  const prefix = queue(policy)
  const now = Date.now()
  const { nextDeadline, ...counts } = db.prepare(`SELECT
    coalesce((SELECT n FROM queue_counts WHERE bucket='open'),0) open,
    coalesce((SELECT n FROM queue_counts WHERE bucket='replied'),0) replied,
    coalesce((SELECT n FROM queue_counts WHERE bucket='closed'),0) closed,
    coalesce((SELECT n FROM queue_counts WHERE bucket='unassigned'),0) unassigned,
    coalesce((SELECT n FROM queue_counts WHERE bucket=?),0) mine,
    (SELECT min(deadline) FROM queue_index WHERE deadline>?) nextDeadline,
    (SELECT count(*) FROM queue_index WHERE deadline<=?) overdue,
    (SELECT count(*) FROM watches WHERE staffId=?) watching`)
    .get(String(actor.id),now,now,actor.id) as unknown as DeskPage['counts'] & {nextDeadline:number|null}
  counts.all=counts.open+counts.replied+counts.closed
  const where = ['1']
  const params: (string | number)[] = [actor.id]
  const view = query.get('view')
  if (view === 'mine') { where.push("status!='closed' AND assignee=?"); params.push(actor.id) }
  if (view === 'unassigned') where.push("status!='closed' AND assignee IS NULL")
  if (view === 'overdue') { where.push('id IN (SELECT ticket FROM queue_index WHERE deadline<=?)'); params.push(now) }
  if (view === 'watching') { where.push('id IN (SELECT ticket FROM watches WHERE staffId=?)'); params.push(actor.id) }
  const preset = where.length===1 ? counts.all : counts[view as keyof typeof counts]
  const base=where.length
  for (const [col, labels] of Object.entries({ category: categories, priority: priorities, status: statuses })) {
    const val = query.get(col)
    if (val && Object.hasOwn(labels, val)) { where.push(col + '=?'); params.push(val) }
  }
  const owner = query.get('assignee')
  if (owner && /^\d+$/.test(owner)) { where.push('assignee=?'); params.push(Number(owner)) }
  const q = query.get('q')?.trim().toLowerCase().slice(0,120)
  if (q) {
    where.push(`(instr(lower(id||' '||title||' '||name||' '||email||' '||'#'||userId),?)>0
      OR EXISTS(SELECT 1 FROM messages m WHERE m.ticket=queue.id AND instr(lower(m.text),?)>0))`)
    params.push(q,q)
  }
  for (const key of ['from','to']) {
    const time = Number(query.get(key))
    if (time > 0 && Number.isSafeInteger(time)) { where.push(key === 'from' ? 'createdAt>=?' : 'createdAt<?'); params.push(time) }
  }
  const from = ` FROM queue WHERE ${where.join(' AND ')}`
  const total = where.length===base ? preset : Number(db.prepare(prefix+' SELECT count(*) n'+from).get(...params)!.n)
  const exporting = query.get('export') === '1'
  if (exporting && actor.level !== 'manager') throw new HttpError(403, 'forbidden')
  if (exporting && total > 5000) throw new HttpError(400, 'exportLimit')
  const page = Math.min(1000000, Math.max(1, parseInt(query.get('page') || '') || 1))
  const sort = query.get('sort') === 'deadline' ? 'deadline IS NULL,deadline ASC' : query.get('sort') === 'created' ? 'createdAt DESC' : 'updatedAt DESC'
  const items = db.prepare(prefix+' SELECT *'+from+` ORDER BY ${sort},id DESC LIMIT ? OFFSET ?`)
    .all(...params, exporting ? 5000 : PAGE_SIZE, exporting ? 0 : (page-1)*PAGE_SIZE) as unknown as DeskPage['items']
  return { items, total, active: counts.all-counts.closed, counts, nextDeadline }
}

export function deskDetail(db: DatabaseSync, actor: Actor, policy: Policy, ticket: Conversation): DeskDetail {
  const { id, userId } = ticket
  const meta = db.prepare(queue(policy)+' SELECT assignee,deadline,watching FROM queue WHERE id=?').get(actor.id,id)
  const notes = db.prepare('SELECT * FROM notes WHERE ticket=? ORDER BY id DESC').all(id)
  const history = db.prepare('SELECT * FROM tickets WHERE userId=? AND id!=? ORDER BY updatedAt DESC LIMIT 20').all(userId,id)
  const events = db.prepare('SELECT * FROM audit WHERE target=? ORDER BY id DESC LIMIT 100').all(id)
  const origin = actor.level==='manager' ? db.prepare('SELECT ip sourceIP FROM ticket_origin WHERE ticket=?').get(id) : undefined
  return { ...ticket, ...meta, ...origin, notes, history, events } as unknown as DeskDetail
}

function midnight(value: string | null) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new HttpError(400,'reportRange')
  const time = Date.parse(value+'T00:00:00+08:00')
  if (!Number.isFinite(time) || reportDate(time)!==value) throw new HttpError(400,'reportRange')
  return time
}

export function report(db: DatabaseSync, query: URLSearchParams, now=Date.now()): Report {
  const tomorrow = midnight(reportDate(now)) + reportDayMs
  const custom = query.has('from') || query.has('to')
  const until = custom ? midnight(query.get('to')) + reportDayMs : tomorrow
  const preset = query.get('days') ?? '7'
  if ((custom && query.has('days')) || !['1','7','30'].includes(preset)) throw new HttpError(400,'reportRange')
  const since = custom ? midnight(query.get('from')) : until - Number(preset) * reportDayMs
  const days = (until-since)/reportDayMs
  if (days<1 || days>reportMaxDays || until>tomorrow) throw new HttpError(400,'reportRange')
  const metrics = `count(*) total,count(*) FILTER(WHERE status='closed') closed,count(firstReply) answered`
  const from = ' FROM tickets JOIN ops ON ticket=id WHERE createdAt>=? AND createdAt<?'
  const totals = db.prepare(`SELECT ${metrics},coalesce(round(avg((firstReply-createdAt)/60000.0),1),0) avgMinutes,
    count(*) FILTER(WHERE firstReply<=firstDue) onTime ${from}`).get(since,until)
  const categories = db.prepare(`SELECT category,${metrics} ${from} GROUP BY category ORDER BY total DESC`).all(since,until)
  const groups = db.prepare(`SELECT date(createdAt/1000,'unixepoch','+8 hours') day,${metrics} ${from} GROUP BY day`).all(since,until)
  const byDay = new Map(groups.map(row=>[row.day,row]))
  const daily = Array.from({ length: days }, (_, i) => {
    const day = reportDate(until - (i+1)*reportDayMs)
    return byDay.get(day) ?? { day, total: 0, closed: 0, answered: 0 }
  })
  const agents = db.prepare(`SELECT operator,count(*) FILTER(WHERE event='回复工单') replies,count(*) FILTER(WHERE event='关闭工单') closed
    FROM audit WHERE time>=? AND time<? AND operator NOT GLOB '用户 #[0-9]*' AND event IN ('回复工单','关闭工单')
    GROUP BY operator ORDER BY replies DESC`).all(since,until)
  return { totals, categories, days: daily, agents } as unknown as Report
}
