import type { Category, CategoryMap, Priority, Ticket, TicketPage, Message } from './tickets.ts'

export const levels = { manager: '管理员', agent: '客服' } as const
export type Level = keyof typeof levels
export interface Member {
  id: number
  login: string
  name: string
  level: Level | ''
  enabled: number
  load: number
}
export interface Policy {
  minutes: Record<Priority, number>
  routes: Partial<Record<Category, number>>
}
export interface TicketCategory {
  key: string
  zh: string
  en: string
  enabled: number
}
export interface Snippet { id: number; title: string; body: string }
export interface Context {
  me: Member & { level: Level }
  members: Member[]
  policy: Policy
  snippets: Snippet[]
  categories: TicketCategory[]
}
export interface DeskTicket extends Ticket {
  assignee: number | null
  deadline: number | null
  watching: number
}
export interface DeskPage extends TicketPage {
  items: DeskTicket[]
  counts: Record<'all' | 'open' | 'replied' | 'closed' | 'overdue' | 'unassigned' | 'mine' | 'watching', number>
}
export interface Audit { id: number; operator: string; event: string; target: string; detail: string; time: number }
export interface DeskDetail extends DeskTicket {
  hasMore?: boolean
  sourceIP?: string
  messages: Message[]
  notes: { id: number; author: string; body: string; time: number }[]
  history: Ticket[]
  events: Audit[]
}
export const reportDayMs = 86400000
export const reportMaxDays = 366
export const reportDate = (ms = Date.now()) => new Date(ms + 8 * 3600000).toISOString().slice(0,10)
export interface Report {
  totals: { total: number; closed: number; answered: number; avgMinutes: number; onTime: number }
  categories: { category: Category; total: number; closed: number }[]
  categoryLabels: CategoryMap
  days: { day: string; total: number; closed: number; answered: number }[]
  agents: { operator: string; replies: number; closed: number }[]
}
