export const limitFields = {
  active: { title:'同时未关闭', unit:'张', max:1000 },
  daily: { title:'每日新建', unit:'张', max:10000 },
  interval: { title:'两次新建间隔', unit:'秒', max:86400 },
  replies: { title:'每分钟回复', unit:'次', max:1000 },
} as const
export type Limits = Record<keyof typeof limitFields,number>
export const defaultLimits: Limits = { active:3, daily:20, interval:0, replies:30 }
export const actions = { create:'新建', reply:'回复', reopen:'重开', upload:'上传附件', close:'关闭' } as const
export type Restriction = keyof typeof actions
export type RuleType = 'user' | 'ip' | 'quota'
export interface Rule {
  id: number; kind: RuleType; target: string; reason: string; expires: number | null
  revision: number; updated: number; operator: string; restrictions: Restriction[]; limits: Limits | null
}
export interface Rules { items:Rule[]; total:number; defaults: Limits; revision:number; now:number; service:TicketServiceState }
export interface Allowance {
  activeLimit:number; dailyLimit:number; today:number; restrictions:Restriction[]
  canCreateAt:number; resetAt:number; allowCreate:boolean
}
export const events = { created:'新建工单', followup:'客户追问', reopened:'客户重开', overdue:'响应超时', answered:'客服回复', closed:'客服关闭' } as const
export type EventKey = keyof typeof events
export interface MailSettings { enabled:boolean; recipients:string[]; events:EventKey[] }
export interface SmtpSettings {
  host:string; port:number; secure:boolean; user:string; from:string
}
export interface MailState extends MailSettings {
  smtp?:SmtpSettings & {hasPassword:boolean;source:'environment'|'database'|'none'}
  configured:boolean; pending:number; failed:number
  items:{ id:number; event:EventKey|'test'; ticket:string; recipient:string; status:string; attempts:number; created:number; error:string }[]
}
export interface TicketServiceState {
  enabled:boolean
  allowCreate:boolean
}
