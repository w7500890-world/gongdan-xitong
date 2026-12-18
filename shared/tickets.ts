export const categories = {
  account: ['账户问题', 'Account'],
  api: ['API 调用', 'API calls'],
  billing: ['充值与计费', 'Billing'],
  subscription: ['订阅与套餐', 'Subscription'],
  feedback: ['功能建议', 'Feedback'],
  other: ['其他', 'Other'],
} as const
export type CategoryLabels = readonly [string, string]
export type CategoryMap = Record<string, CategoryLabels>
export const priorities = {
  normal: ['标准', 'Standard'],
  high: ['紧急', 'Urgent'],
  low: ['较低', 'Low'],
} as const
export const statuses = {
  replied: ['客服已回复', 'Answered'],
  open: ['工程师处理中', 'In progress'],
  closed: ['已关闭', 'Closed'],
} as const

export type Role = 'admin' | 'client'
export type Status = keyof typeof statuses
export type Priority = keyof typeof priorities
export type Category = string
export type Action = 'reply' | 'close' | 'reopen' | 'process'
export const PAGE_SIZE = 30
export const MESSAGE_PAGE = 40
export const MAX_FILES = 3
export const MAX_BYTES = 8 * 1024 * 1024
export const extensions = ['png', 'jpg', 'jpeg', 'webp', 'txt', 'log', 'json']

export interface Actor {
  role: Role
  level?: import('./desk.ts').Level
  id: number
  name: string
  email: string
}
export interface Ticket {
  id: string
  userId: number
  name: string
  email: string
  category: Category
  title: string
  priority: Priority
  status: Status
  createdAt: number
  updatedAt: number
  version: number
  pinned?: number
  unread?: number
}
export interface Attachment { id: number; name: string; size: number }
export interface Message {
  id: number
  role: Role
  action: Action
  text: string
  createdAt: number
  files: Attachment[]
}
export interface Conversation extends Ticket { messages: Message[]; hasMore?: boolean }
export interface TicketPage {
  allowance?: import('./governance.ts').Allowance
  items: Ticket[]
  total: number
  active: number
  responseMinutes?: Record<Priority, number>
  user?: Pick<Actor,'id'|'name'>
  unreadTotal?: number
  nextDeadline?: number | null
  categories?: CategoryMap
  retiredCategories?: CategoryMap
}
