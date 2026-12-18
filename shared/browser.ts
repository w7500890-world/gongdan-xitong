import { computed, ref } from 'vue'
import { initAppearance, t } from './appearance.ts'
export { label, t } from './appearance.ts'
import type { Attachment } from './tickets.ts'

const root = document.documentElement
const params = new URLSearchParams(location.search)
const admin = root.dataset.role === 'admin'
export const demo = !admin && root.dataset.demo === 'true'
export const embedded = self !== top
const sessionKey = 'tickets.admin.session:' + location.pathname
let rememberedDesk = false
const customer = !admin && !demo
let userHint = customer ? params.get('user_id') : null
const authError = ref('')
const hasMenuToken = customer && params.has('token')
let token = customer ? params.get('token') || '' : ''
if (customer && (params.getAll('token').length > 1 || params.getAll('user_id').length > 1 || (hasMenuToken && !token))) {
  authError.value = 'auth'
  token = ''
}
params.delete('token')
params.delete('src_url')

// Keep Sub2API's iframe parameters out of history and subsequent navigation.
if (location.search || location.hash) history.replaceState(null, '', location.pathname)
initAppearance(params, admin, embedded)

function storedToken() {
  try { return localStorage.getItem('auth_token') || '' } catch { return '' }
}
export const canRemember = ref(admin && window.isSecureContext)
const deskEvents = admin && typeof BroadcastChannel!=='undefined' ? new BroadcastChannel('tickets.desk:'+location.pathname) : null
if (admin) {
  // A temporary login stays in its tab. Only an opted-in, server-verified
  // device can be restored in both the menu and a standalone tab.
  if (!embedded) {
    try {
      const saved = sessionStorage.getItem(sessionKey)
      if (saved?.split('.').length===3) token=saved
      else if (saved) sessionStorage.removeItem(sessionKey)
    } catch { /* memory only */ }
  }
  window.addEventListener('pagehide', () => { if (embedded || rememberedDesk) setSession('') })
  window.addEventListener('pageshow', e => { if (e.persisted) void restoreDesk() })
  deskEvents?.addEventListener('message', e => {
    if (e.data==='logout') setSession('')
    if (e.data==='remember') { setSession(''); void restoreDesk() }
  })
} else if (customer && !hasMenuToken && !authError.value) {
  token = storedToken()
}

export const authorized = ref(demo || (admin && !!token))
export const verifying = ref(customer && !!token)
export const retryAuth = ref(false)
let revision = 0
let matchedStorage = false

// A restored page can miss storage events while frozen. Never paint its old conversation.
export function suspendCustomer() {
  if (!customer) return
  matchedStorage = !!token && storedToken() === token
  revision++
  verifying.value = !!token
  authorized.value = false
}

export async function verifyCustomer() {
  if (!customer || !token || authorized.value) return
  const attempt = ++revision
  verifying.value = true
  retryAuth.value = false
  try {
    if (!/^[\x21-\x7e]{1,8192}$/.test(token) || (matchedStorage && storedToken() !== token)) {
      authError.value = 'auth'
      setSession('')
      return
    }
    const profile = await api<{id:number}>('session')
    if (attempt !== revision) return
    if (!Number.isSafeInteger(profile.id) || profile.id < 1) throw new Error('upstream')
    userHint = String(profile.id)
    authError.value = ''
    authorized.value = true
  } catch (e) {
    if (attempt !== revision) return
    authError.value = e instanceof Error && e.message === 'rate' ? 'rate' : 'upstream'
    retryAuth.value = true
  } finally {
    if (attempt === revision) verifying.value = false
  }
}
export function setSession(key: string, remembered=false) {
  revision++
  token = key
  rememberedDesk = remembered
  verifying.value = retryAuth.value = false
  authorized.value = admin && !!token
  if (admin && !embedded) {
    try { key && !remembered ? sessionStorage.setItem(sessionKey,key) : sessionStorage.removeItem(sessionKey) } catch { /* memory only */ }
  }
}

export async function restoreDesk() {
  if (!canRemember.value || authorized.value) return
  const start = revision
  verifying.value = true
  try {
    const {key} = await api<{key:string}>('restore','')
    if (start===revision && key) setSession(key,true)
  } catch { /* A failed restore never grants access. Allow a fresh login. */ }
  finally { if (start===revision) verifying.value = false }
}

export async function signIn(login:string, password:string, remember:boolean) {
  const start = revision
  const res = await request('login',password,undefined,{login,remember})
  const {key} = await res.json()
  if (start===revision) {
    setSession(key,remember)
    if (remember) {
      try { sessionStorage.removeItem(sessionKey) } catch { /* memory only */ }
      deskEvents?.postMessage('remember')
    }
  }
}

export async function signOut() {
  const remembered = rememberedDesk
  await api('logout','')
  setSession('')
  if (remembered) deskEvents?.postMessage('logout')
}

const errors = computed<Record<string, string>>(() => ({
  accountMismatch: t('菜单账号与登录身份不一致，请重新打开工单菜单。','Account mismatch. Reopen Tickets from your dashboard.'),
  sensitive: t('检测到疑似密钥或登录凭据，请先脱敏。','Possible credentials detected. Redact them first.'),
  sensitiveFile: t('附件可能含有密钥或登录凭据，请脱敏后重新选择。','Attachment may contain credentials. Redact and attach it again.'),
  limit: t('未关闭工单数量已达上限，请先关闭一张。', 'Active ticket limit reached. Close a ticket first.'),
  smtpInvalid: '请检查 SMTP 域名、端口、发件人和授权码。变更连接信息后需重新填写授权码。',
  restricted: t('此操作暂不可用，请联系管理员。','This action is restricted. Contact your administrator.'),
  daily: t('今日新建额度已用完，北京时间零点重置。','Daily limit reached. Resets at midnight UTC+8.'),
  cooldown: t('距上次新建工单时间过短，请稍后再试。','Wait a moment before creating another ticket.'),
  ruleExists: '此对象已存在规则，请编辑原规则。',
  invalidTarget: '请填写有效的用户 ID、IPv4 或 IPv6 地址。',
  updateBusy: '已有更新任务正在执行。',
  updateStale: '版本已变化或确认已过期，请重新检查更新。',
  updateOffline: '宿主机更新服务未连接。',
  conflict: '设置已被修改，请刷新后重试。',
  mailConfig: '请先配置 SMTP 服务和有效的收件地址。',
  serviceDisabled: t('工单服务暂未开放，请稍后再试。','Tickets are temporarily unavailable. Try again later.'),
  newTicketsDisabled: t('当前暂不允许新建工单。','New tickets are currently disabled.'),
  invalid: t('请检查必填内容和字数限制。', 'Check required fields and text length.'),
  password: t('账号或密码不正确', 'Incorrect credentials'),
  forbidden: t('无权执行此操作', 'Permission denied'),
  duplicate: t('该登录账号已存在', 'Login already exists'),
  duplicateCategory: t('分类标识已存在，请编辑已有分类或从“已删除”中恢复。', 'This ID is already in use. Edit or restore the existing category.'),
  categoryInUse: t('该分类仍配置在自动分派规则中，请先移除路由。', 'Remove this category from automatic routing before deleting it.'),
  lastCategory: t('至少需要保留一个启用中的工单分类。', 'Keep at least one enabled ticket category.'),
  exportLimit: t('请将导出结果筛选至 5000 条以内', 'Limit the export to 5,000 rows'),
  assigned: t('请先转交该成员的未关闭工单并移除分派规则。','Reassign active tickets and remove routing rules first.'),
  rate: t('请求过于频繁，请稍后再试。', 'Too many requests. Try again shortly.'),
  auth: t('登录已失效', 'Session expired'),
  tooLarge: t('每次最多添加 3 个文件，合计不超过 8 MB。', 'Up to 3 files and 8 MB in total.'),
  badFile: t('仅支持非空 PNG、JPG、WebP 图片或 UTF-8 的 TXT、LOG、JSON 文件。', 'Use non-empty PNG, JPG, WebP or UTF-8 TXT, LOG or JSON files.'),
  notFound: t('找不到对应的工单或附件', 'Ticket or attachment not found'),
  upstream: t('暂时无法连接 Sub2API', 'Cannot reach Sub2API'),
  stale: t('工单状态已变更，请刷新重试。', 'Ticket status changed. Please refresh.'),
  internal: t('请求失败，请稍后重试。', 'Request failed. Please try again.'),
}))
export const authFailure = computed(() => authError.value && errors.value[authError.value])
export const serviceDisabled = computed(() => authError.value === 'serviceDisabled')
export function errorMessage(err: unknown) {
  const code = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  return Object.hasOwn(errors.value, code) ? errors.value[code] : errors.value.internal
}

async function request(path: string, body?: FormData | string, version?: number, options: {login?:string; remember?:boolean; etag?:string} = {}) {
  const {login,remember,etag} = options
  if (customer && !authorized.value && path !== 'session') throw new Error('auth')
  const start = revision
  const headers = new Headers({ 'X-Ticket-Request': '1' })
  if (userHint !== null) headers.set('X-Ticket-Expected-User', /^\d{1,16}$/.test(userHint) ? userHint : 'invalid')
  if (login) headers.set('X-Ticket-Login', login)
  if (remember) headers.set('X-Ticket-Remember','1')
  if (etag) headers.set('If-None-Match',etag)
  if (token) headers.set('Authorization', 'Bearer ' + token)
  if (version !== undefined) headers.set('If-Match', `"${version}"`)
  const res = await fetch(`./api/${path}`, {
    method: body === undefined ? 'GET' : 'POST', body, headers,
    credentials: admin ? 'same-origin' : 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000),
  })
  if (start !== revision) throw new Error('auth')
  if (etag && res.status === 304) return res
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    if (res.status === 423 && data?.error === 'serviceDisabled' && !admin && start === revision) {
      revision++
      authError.value = 'serviceDisabled'
      verifying.value = false
      retryAuth.value = true
      authorized.value = false
      throw new Error(authError.value)
    }
    if (res.status === 401 && path !== 'login' && start === revision) {
      authError.value = data?.error === 'accountMismatch' ? 'accountMismatch' : 'auth'
      setSession('')
      throw new Error(authError.value)
    }
    throw new Error(data?.error || (res.status === 413 ? 'tooLarge' : 'internal'))
  }
  return res
}

export async function ticketPage<T>(params: URLSearchParams, tag = '') {
  const res = await request('tickets?'+params,undefined,undefined,{etag:tag})
  if (res.status === 304) return null
  return { data:await res.json() as T, tag:res.headers.get('etag') || '' }
}

export async function api<T>(path: string, body?: FormData | string, version?: number): Promise<T> {
  return (await request(path, body, version)).json()
}

export function saveBlob(blob: Blob, name: string) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}

export async function downloadFile(id: string, file: Attachment) {
  const res = await request(`tickets/${id}/files/${file.id}`)
  saveBlob(await res.blob(), file.name)
}

const pad = (n: number) => String(n).padStart(2, '0')
export function dateTime(value: number, short = false) {
  const d = new Date(value)
  const now = new Date()
  const md = `${pad(d.getMonth()+1)}/${pad(d.getDate())}`
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  if (short && d.getFullYear() === now.getFullYear()) return d.toDateString() === now.toDateString() ? hm : md
  return `${d.getFullYear()}/${md}` + (short ? '' : ` ${hm}:${pad(d.getSeconds())}`)
}
export function fileSize(bytes: number) {
  return bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB'
}
