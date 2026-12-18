<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { ChevronLeft, ChevronRight, Inbox, LoaderCircle, MessageSquare, Plus, RefreshCw, Search, Pin, PinOff, Bell, BellRing, CircleX, TriangleAlert } from '@lucide/vue'
import { categories as defaultCategories, statuses, PAGE_SIZE, type CategoryMap, type Conversation, type Ticket, type TicketPage, type Status } from '../shared/tickets.ts'
import { useNotices } from '../shared/notifications.ts'
import { notify, clearFeedback } from '../shared/feedback.ts'
import { demo, api, authorized, verifying, verifyCustomer, suspendCustomer, setSession, label, dateTime, errorMessage, t, ticketPage } from '../shared/browser.ts'
import Gate from './Gate.vue'
import StatusTag from './StatusTag.vue'
import Thread from './Thread.vue'
import TicketDialog from './TicketDialog.vue'
import { clearDrafts, rememberView, takeView } from './drafts.ts'

const list = ref<TicketPage>({ items: [], total: 0, active: 0 })
const notices=useNotices(computed(()=>list.value.user?.id),false)
const allowance=computed(()=>list.value.allowance)
const categoryOptions = computed<CategoryMap>(() => list.value.categories || defaultCategories)
const categoryLabels = computed<CategoryMap>(() => ({ ...list.value.retiredCategories, ...categoryOptions.value }))
const reason=computed(()=>{
  const a=allowance.value
  if (!a) return ''
  if (!a.allowCreate) return 'newTicketsDisabled'
  if (a.restrictions.includes('create')) return 'restricted'
  if (a.activeLimit && list.value.active>=a.activeLimit) return 'limit'
  if (a.dailyLimit && a.today>=a.dailyLimit) return 'daily'
  return a.canCreateAt?'cooldown':''
})
let expiryTimer:number
watch(allowance,()=>{
  clearTimeout(expiryTimer)
  const until=list.value.nextDeadline
  if (until) expiryTimer=window.setTimeout(()=>void refresh(false,true),Math.max(1000,until-Date.now()+100))
})
const current = ref<Conversation>()
const mobileThread = ref(false)
const phone = matchMedia('(max-width: 760px)')
const creating = ref(false)
const loading = ref(false)
const selected = ref('')
const query = ref('')
const filter = ref<Status | ''>('')
const page = ref(1)
const failure = ref<unknown>()
const pinning = ref('')
let tag = ''
let listId = 0
let detailId = 0
let searchTimer: number
let pollTimer: number

async function toggleNotices() {
  if (notices.busy.value) return
  const before = notices.enabled.value
  await notices.toggle()
  if (!authorized.value) return
  if (notices.enabled.value) notify(t('已开启浏览器通知','Browser notifications enabled'),'success')
  else if (before) notify(t('已关闭浏览器通知','Browser notifications off'),'info')
  else if (!notices.available.value) notify(notices.label.value,'warning')
  else notify(t('未获得通知权限','Notification permission not granted'),'warning')
}

function accept(detail: Conversation) {
  const prev = current.value
  if (prev?.id === detail.id && detail.hasMore) {
    const start = prev.messages.findIndex(m => m.id === detail.messages[0]?.id)
    if (start >= 0) {
      detail.messages = [...prev.messages.slice(0,start),...detail.messages]
      detail.hasMore = prev.hasMore
    }
  }
  current.value = detail
  void markVisible()
}
async function markVisible() {
  const active = current.value
  if (!active || document.hidden || (phone.matches && !mobileThread.value)) return
  const row = list.value.items.find(item => item.id === active.id)
  if (!row?.unread || row.version !== active.version) return
  const seen = active.messages.at(-1)?.id
  try {
    await api(`tickets/${row.id}/preferences`,JSON.stringify({ seen }))
    if (list.value.items.includes(row) && row.unread) {
      row.unread = 0
      list.value.unreadTotal = Math.max(0,(list.value.unreadTotal || 0)-1)
    }
  } catch { tag = '' }
}
async function pin(row: Ticket) {
  if (pinning.value) return
  pinning.value = row.id
  try {
    await api(`tickets/${row.id}/preferences`,JSON.stringify({ pinned: !row.pinned }))
    await refresh(false,true)
  } catch (e) { notify(errorMessage(e)) } finally { pinning.value = '' }
}
function reset() {
  clearTimeout(searchTimer)
  query.value = filter.value = ''
  page.value = 1
}
async function select(id: string, silent = false, showOnPhone = true) {
  const seq = ++detailId
  if (!silent) selected.value = id
  try {
    const detail = await api<Conversation>(`tickets/${id}?recent=1`)
    if (seq !== detailId || !authorized.value) return
    if (!silent) mobileThread.value = showOnPhone
    accept(detail)
  } catch (err) {
    if (seq === detailId) {
      selected.value = current.value?.id || ''
      notify(errorMessage(err))
    }
  }
}

async function refresh(selectVisible = false, silent = false) {
  if (!authorized.value) return
  const seq = ++listId
  if (!silent) loading.value = true
  try {
    const params = new URLSearchParams({ q: query.value, status: filter.value, page: String(page.value) })
    const result = await ticketPage<TicketPage>(params,silent ? tag : '')
    if (seq !== listId || !authorized.value) return
    failure.value = ''
    if (!result) { void markVisible(); return }
    const { data } = result
    tag = result.tag
    const resume = self !== parent && !list.value.user && data.user ? takeView(data.user.id) : undefined
    list.value = data
    if (resume?.creating && !reason.value) creating.value = true
    if (resume?.ticket) {
      await select(resume.ticket, false, phone.matches)
      if (current.value || seq !== listId || !authorized.value) return
    }
    if (!data.items.length && page.value > 1) {
      page.value = Math.max(1,Math.ceil(data.total/PAGE_SIZE))
      return void refresh(true)
    }
    const active = current.value
    const row = data.items.find(item => item.id === selected.value)
    if (selectVisible && !row && !phone.matches) {
      if (data.items.length) await select(data.items[0].id, false, false)
      else {
        detailId++
        selected.value = ''
        mobileThread.value = false
      }
    } else if (active && active.id === selected.value) {
      if (row?.version !== active.version) await select(active.id, true)
      else void markVisible()
    }
  } catch (err) {
    if (seq === listId) failure.value = err
  } finally {
    if (seq === listId) loading.value = false
  }
}

function startNew() {
  if (reason.value) return notify(errorMessage(reason.value),'warning')
  creating.value = true
}
function created(ticket: Conversation) {
  creating.value = false
  reset()
  selected.value = ticket.id
  mobileThread.value = true
  updated(ticket)
}
function updated(ticket: Conversation) {
  if (ticket.id === selected.value) {
    detailId++
    accept(ticket)
  }
  void refresh(false, true)
}
function prepend(page: Conversation) {
  const ticket = current.value
  if (!ticket || page.id !== ticket.id) return
  ticket.messages.unshift(...page.messages)
  ticket.hasMore = page.hasMore
}
function chooseFilter(value: Status | '') {
  filter.value = value
  page.value = 1
  clearTimeout(searchTimer)
  void refresh(true)
}
function goPage(offset: number) {
  page.value += offset
  void refresh(true)
}
function search() {
  page.value = 1
  clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => refresh(true), 250)
}
watch(authorized, value => {
  if (value) void refresh(true)
  else {
    tag = ''
    listId++
    detailId++
    list.value = { items: [], total: 0, active: 0 }
    query.value = filter.value = selected.value = failure.value = ''
    clearFeedback()
    page.value = 1
    current.value = undefined
    creating.value = mobileThread.value = loading.value = false
  }
}, { immediate: true })
watch([authorized, verifying], ([active, pending]) => {
  if (!active && !pending) clearDrafts()
}, { immediate: true })

function poll() {
  if (!authorized.value || document.hidden || loading.value) return
  void refresh(false, true)
}
function resize() {
  if (!phone.matches && authorized.value && !creating.value) void refresh(true, true)
}
function pageHidden(event: PageTransitionEvent) {
  if (self !== parent && authorized.value && list.value.user) {
    const ticket = !phone.matches || mobileThread.value ? selected.value : ''
    rememberView(list.value.user.id, ticket, creating.value)
  }
  if (event.persisted) suspendCustomer()
}
function pageRestored(event: PageTransitionEvent) {
  if (event.persisted) void verifyCustomer()
}
function accountChanged(e: StorageEvent) {
  if (!demo && e.storageArea === localStorage && (e.key === null || e.key === 'auth_token')) {
    setSession('')
    clearDrafts()
    location.reload()
  }
}
onMounted(() => {
  void verifyCustomer()
  window.addEventListener('pagehide',pageHidden)
  window.addEventListener('pageshow',pageRestored)
  window.addEventListener('storage',accountChanged)
  pollTimer = window.setInterval(poll, 12000)
  phone.addEventListener('change', resize)
  document.addEventListener('visibilitychange', poll)
})
onUnmounted(() => {
  window.removeEventListener('pagehide',pageHidden)
  window.removeEventListener('pageshow',pageRestored)
  window.removeEventListener('storage',accountChanged)
  clearInterval(pollTimer)
  clearTimeout(expiryTimer)
  clearTimeout(searchTimer)
  clearFeedback()
  phone.removeEventListener('change', resize)
  document.removeEventListener('visibilitychange', poll)
})
</script>

<template>
  <main v-if="verifying" class="welcome" role="status"><LoaderCircle class="spin" :size="22" />{{ t('正在验证登录状态','Verifying session') }}</main>
  <Gate v-else-if="!authorized" />
  <main v-else-if="!list.user" class="welcome">
    <template v-if="failure"><p class="ticket-note error" role="alert"><CircleX :size="18" />{{ errorMessage(failure) }}</p><button class="btn" @click="refresh(true)">{{ t('重试','Retry') }}</button></template>
    <LoaderCircle v-else class="spin" :size="24" />
  </main>
  <main v-else class="workspace" :class="{ reading: mobileThread && current }">
    <aside>
      <header class="toolbar">
        <h1>{{ t('工单对话','Tickets') }}</h1>
        <span class="badge total">{{ list.total }}{{ t(' 条','') }}</span>
        <button class="notify-toggle" :aria-label="notices.label.value" :title="notices.label.value"
          :disabled="notices.busy.value" :aria-pressed="notices.enabled.value" @click="toggleNotices">
          <BellRing v-if="notices.enabled.value" :size="20" /><Bell v-else :size="20" />
          <span>{{ notices.enabled.value ? t('通知已开启','Notifications on') : notices.available.value ? t('开启通知','Enable alerts') : t('通知不可用','Alerts unavailable') }}</span>
        </button>
        <button class="btn soft refresh" :disabled="loading" :aria-busy="loading" :title="t('刷新','Refresh')" :aria-label="t('刷新','Refresh')" @click="refresh()">
          <RefreshCw :size="20" :class="{spin:loading}" />
        </button>
        <button class="btn primary new" :disabled="!!reason" @click="startNew"><Plus :size="20" />{{ t('新建','New') }}</button>
      </header>
      <div class="filters">
        <div class="search">
          <Search :size="15" />
          <input v-model="query" @input="search" maxlength="120" type="search" :aria-label="t('搜索工单','Search tickets')"
            :placeholder="t('搜索单号、主题、消息、附件…','Search tickets, messages, files…')" />
        </div>
        <nav :aria-label="t('工单状态','Ticket status')">
          <button :aria-pressed="filter === ''" @click="chooseFilter('')">{{ t('全部','All') }}</button>
          <button v-for="(value, key) in statuses" :key="key" :aria-pressed="filter === key" @click="chooseFilter(key)">{{ label(value) }}</button>
        </nav>
      </div>
      <div v-if="reason" role="status" class="quota-notice ticket-note warn"><TriangleAlert :size="18" />{{ errorMessage(reason) }}</div>
      <div class="ticket-list">
        <button v-if="failure" class="ticket-note error banner" @click="refresh()"><CircleX :size="18" />{{ errorMessage(failure) }} <RefreshCw :size="14" /></button>
        <div v-for="row in list.items" :key="row.id" class="ticket-item">
        <button class="ticket-row" :aria-current="selected === row.id" @click="select(row.id)">
          <div class="row-top">
            <span class="code">{{ row.id }}</span>
            <span v-if="row.unread" class="unread">{{ t('未读','Unread') }}</span>
            <time :title="dateTime(row.updatedAt)">{{ dateTime(row.updatedAt,true) }}</time>
          </div>
          <strong class="clip" :title="row.title">{{ row.title }}</strong>
          <div class="tags">
            <span class="badge">{{ label(categoryLabels[row.category] || [row.category, row.category]) }}</span>
            <StatusTag :status="row.status" />
            <small v-if="row.priority === 'high'" class="high">{{ t('紧急','Urgent') }}</small>
            <time class="mobile-time" :title="dateTime(row.updatedAt)" :aria-label="dateTime(row.updatedAt)">{{ dateTime(row.updatedAt,true) }}</time>
          </div>
        </button>
        <button class="icon pin" :class="{ applied:row.pinned }" :aria-pressed="!!row.pinned" :disabled="!!pinning"
          :title="row.pinned ? t('取消置顶','Unpin') : t('置顶','Pin')" :aria-label="row.pinned ? t('取消置顶','Unpin') : t('置顶','Pin')" @click="pin(row)">
          <PinOff v-if="row.pinned" :size="15" /><Pin v-else :size="15" />
        </button>
        </div>
        <div v-if="!failure && !list.items.length" class="nothing">
          <LoaderCircle v-if="loading" class="spin" :size="22" />
          <template v-else><Inbox :size="24" />{{ query || filter ? t('没有匹配的工单','No matches') : t('暂无工单','No tickets yet') }}<button v-if="query || filter" class="btn" @click="reset(); refresh(true)">{{ t('清除筛选','Clear filters') }}</button></template>
        </div>
      </div>
      <div v-if="list.total > PAGE_SIZE || page > 1" class="pagination">
        <button class="icon" :disabled="page <= 1" :aria-label="t('上一页','Previous')" @click="goPage(-1)"><ChevronLeft :size="16" /></button>
        {{ page }} / {{ Math.ceil(list.total / PAGE_SIZE) }}
        <button class="icon" :disabled="page * PAGE_SIZE >= list.total" :aria-label="t('下一页','Next')" @click="goPage(1)"><ChevronRight :size="16" /></button>
      </div>
    </aside>
    <Thread v-if="current" v-show="!!selected" :ticket="current" :categories="categoryLabels" :restrictions="allowance?.restrictions || []" :at-limit="!!allowance?.activeLimit && list.active>=allowance.activeLimit" @back="mobileThread = false" @updated="updated" @older="prepend" @notify="notify" @refresh="refresh()" />
    <div v-if="!current || !selected" class="welcome">
      <LoaderCircle v-if="loading" class="spin" :size="24" />
      <template v-else>
        <div class="logo"><MessageSquare :size="29" /></div>
        <h2>{{ t('请选择或创建一个工单','Select or create a ticket') }}</h2>
        <button class="btn primary" :disabled="!!reason" @click="startNew"><Plus :size="16" />{{ t('立即创建工单','Create ticket') }}</button>
      </template>
    </div>
    <TicketDialog v-if="creating" :user-id="list.user.id" :minutes="list.responseMinutes" :categories="categoryOptions" :no-upload="allowance?.restrictions.includes('upload')" :blocked="reason" @refresh="refresh()" @created="created" @close="creating = false" />
  </main>
</template>
