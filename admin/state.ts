import { computed, ref } from 'vue'
import { ElMessageBox } from 'element-plus'
import { notify } from '../shared/feedback.ts'
import { api, dateTime, errorMessage, saveBlob } from '../shared/browser.ts'
import { categories as builtInCategories, priorities, statuses, type Status } from '../shared/tickets.ts'
import type { Context, DeskTicket, DeskPage } from '../shared/desk.ts'

export const context = ref<Context>()
export const manager = computed(() => context.value?.me.level === 'manager')
export const editable = computed(() => manager.value || context.value?.me.level === 'agent')
export const operators = computed(() => context.value?.members.filter(m => m.enabled) || [])
export const activeCategories = computed(() => context.value?.categories.filter(item => item.enabled) || [])
export const counts = ref<DeskPage['counts']>()
export const statusType = { open: 'warning', replied: 'success', closed: 'info' } as const satisfies Record<Status, string>

export function owner(id: number | null) {
  return id == null ? '未分派' : context.value?.members.find(m => m.id === id)?.name || '#' + id
}
export function categoryName(key: string) {
  const item = context.value?.categories.find(row => row.key === key)
  const fallback = Object.hasOwn(builtInCategories, key)
    ? builtInCategories[key as keyof typeof builtInCategories][0] : key
  return item?.zh || fallback
}
export function fail(e: unknown) { notify(errorMessage(e)) }
export async function confirmAction(title:string, message:string, danger=false, confirmButtonText='确定') {
  try {
    await ElMessageBox.confirm(message,title,{
      confirmButtonText, cancelButtonText:'取消', confirmButtonType:danger?'danger':'primary', closeOnClickModal:false,
    })
    return true
  } catch (error) {
    if (error instanceof Error) fail(error)
    return false
  }
}
export function save(path: string, data: unknown) { return api(`desk/${path}`, JSON.stringify(data)) }
export function batch(rows: DeskTicket[], action: string, value?: unknown) {
  const tickets = rows.map(({ id, version }) => ({ id, version }))
  return save('batch', { tickets, action, value })
}
export function remaining(deadline: number, now: number) {
  const delta = Math.ceil(Math.abs(deadline-now)/60000)
  const duration = delta >= 1440 ? Math.floor(delta/1440)+' 天 '+Math.floor(delta%1440/60)+' 小时'
    : delta >= 60 ? Math.floor(delta/60)+' 小时 '+delta%60+' 分' : `${delta} 分钟`
  return (deadline <= now ? '超时 ' : '剩余 ') + duration
}

export async function exportCsv(params: URLSearchParams) {
  params.set('export', '1')
  const { items } = await api<DeskPage>('tickets?' + params)
  const rows = items.map(r => [r.id,r.title,r.userId,r.name,r.email,categoryName(r.category),priorities[r.priority][0],
    statuses[r.status][0],owner(r.assignee),dateTime(r.createdAt),dateTime(r.updatedAt), r.deadline ? dateTime(r.deadline) : ''])
  rows.unshift(['工单号','主题','用户 ID','用户名','邮箱','分类','优先级','状态','负责人','创建时间','更新时间','响应截止'])
  const csv = rows.map(row => row.map(value => {
    const s = String(value).replaceAll('"','""')
    return `"${/^\s*[=+@-]/.test(s) ? "'" : ''}${s}"`
  }).join(',')).join('\r\n')
  saveBlob(new Blob(['\ufeff',csv], { type: 'text/csv;charset=utf-8' }),`工单-${Date.now()}.csv`)
}
