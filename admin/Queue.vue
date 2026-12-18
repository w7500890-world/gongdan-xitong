<script setup lang="ts">
import { computed, defineAsyncComponent, onUnmounted, reactive, ref, watch } from 'vue'
import { notify } from '../shared/feedback.ts'
import { ElAlert, ElButton, ElDatePicker, ElIcon, ElInput, ElOption, ElPagination,
  ElSelect, ElTable, ElTableColumn as Column, ElTag, ElTooltip, ElTabs, ElTabPane, ElDropdown, ElDropdownItem, ElDropdownMenu, type TableInstance } from 'element-plus'
import { ArrowDown, Download, Filter, RefreshLeft, Search, StarFilled, Timer, User, CircleCheck, RefreshRight } from '@element-plus/icons-vue'
import { ticketPage, dateTime, errorMessage } from '../shared/browser.ts'
import { priorities, statuses, PAGE_SIZE } from '../shared/tickets.ts'
import type { DeskPage, DeskTicket } from '../shared/desk.ts'
import { batch, categoryName, confirmAction, context, counts, editable, exportCsv, fail, manager, operators, owner, remaining, statusType } from './state.ts'

const TicketDrawer = defineAsyncComponent(() => import('./TicketDrawer.vue'))
const ElTableColumn = Column<DeskTicket>
const props = defineProps<{ view: string; title: string; refreshId: number }>()
const emit = defineEmits<{ changed: [] }>()
const rows = ref<DeskTicket[]>([])
const selected = ref<DeskTicket[]>([])
const table = ref<TableInstance>()
const total = ref(0)
const page = ref(1)
const now = ref(Date.now())
const error = ref('')
const loading = ref(true)
const exporting = ref(false)
const busy = ref(false)
const advanced = ref(false)
const active = ref('')
const initial = () => ({ q: '', status: 'all', category: '', priority: '', assignee: '', dates: null as Date[] | null, sort: 'updated' })
const filters = reactive(initial())
const extra = computed(() => Boolean(filters.dates || filters.category || filters.priority || filters.assignee))
const available = computed(() => context.value?.members || [])
let generation = 0
let debounce = 0
let tag = ''

function params() {
  const { q, status, category, priority, assignee, dates, sort } = filters
  const search = new URLSearchParams({ view: props.view, q, status, category, priority, assignee, sort, page: String(page.value) })
  if (dates?.length === 2) {
    const end = new Date(dates[1])
    end.setDate(end.getDate() + 1)
    search.set('from', String(dates[0].getTime()))
    search.set('to', String(end.getTime()))
  }
  return search
}
async function load(quiet = false) {
  const seq = ++generation
  if (!quiet) loading.value = true
  try {
    const result = await ticketPage<DeskPage>(params(),quiet ? tag : '')
    if (seq !== generation) return
    if (!result) { now.value = Date.now(); error.value = ''; return }
    const { data } = result
    tag = result.tag
    if (page.value > 1 && !data.items.length) {
      page.value = Math.max(1, Math.ceil(data.total / PAGE_SIZE))
      return void load()
    }
    counts.value = data.counts
    total.value = data.total
    rows.value = data.items
    now.value = Date.now()
    error.value = ''
  } catch (e) { if (seq === generation) error.value = errorMessage(e) }
  finally { if (seq === generation) loading.value = false }
}
function changePage(n = 1) {
  clearTimeout(debounce)
  table.value?.clearSelection()
  page.value = n
  void load()
}
function reset() { Object.assign(filters, initial()); changePage() }
function search() {
  clearTimeout(debounce)
  debounce = window.setTimeout(() => changePage(), 300)
}
async function download() {
  exporting.value = true
  try { await exportCsv(params()) } catch (e) { fail(e) } finally { exporting.value = false }
}
function changed() { emit('changed'); void load(true) }
function open(row: DeskTicket) { active.value = row.id }
async function apply(action: string, label: string, value?: string | number | null) {
  const tickets = [...selected.value]
  if (!tickets.length || busy.value) return
  busy.value = true
  try {
    if (!await confirmAction('批量操作',`确认对所选 ${tickets.length} 张工单执行「${label}」？`,action==='close','确认')) return
    await batch(tickets, action, value)
    notify(`已更新 ${tickets.length} 张工单`,'success')
    changed()
  } catch (e) {
    if (e instanceof Error) { fail(e); void load(true) }
  } finally { busy.value = false }
}
watch(() => props.view, () => { advanced.value = false; reset() }, { immediate: true })
watch(() => props.refreshId, () => {
  // Keep the selected snapshots and versions stable until a batch is submitted.
  if (!selected.value.length && !busy.value && !loading.value) void load(true)
})
onUnmounted(() => { generation++; clearTimeout(debounce) })
</script>

<template>
  <div class="page-title">
    <h1>{{ title }} <small>{{ total }}</small></h1>
    <div class="spacer" />
    <ElButton v-if="manager" :icon="Download" :loading="exporting" :disabled="!total" @click="download">导出 CSV</ElButton>
  </div>
  <ElTabs v-model="filters.status" class="status-tabs" @tab-change="changePage()">
    <ElTabPane name="all" label="全部状态" />
    <ElTabPane v-for="(names,key) in statuses" :key="key" :name="key" :label="names[0]" />
  </ElTabs>
  <div class="tools">
    <ElInput v-model="filters.q" :prefix-icon="Search" clearable maxlength="120" class="search" placeholder="搜索工单号、主题、用户、邮箱或消息" aria-label="搜索工单" @input="search" @keydown.enter="changePage()" />
    <ElSelect v-model="filters.sort" aria-label="排序方式" class="sort" @change="changePage()">
      <ElOption value="updated" label="最近更新" /><ElOption value="created" label="最近创建" /><ElOption value="deadline" label="响应最紧迫" />
    </ElSelect>
    <ElButton :icon="Filter" :type="advanced || extra ? 'primary' : 'default'" plain @click="advanced=!advanced">筛选</ElButton>
    <ElTooltip content="重置筛选"><ElButton :icon="RefreshLeft" aria-label="重置筛选" @click="reset" /></ElTooltip>
  </div>
  <div v-if="advanced" class="tools filters">
    <ElSelect v-model="filters.category" placeholder="全部分类" clearable @change="changePage()">
      <ElOption v-for="item in context?.categories" :key="item.key" :value="item.key" :label="item.enabled ? item.zh : item.zh+'（已删除）'" />
    </ElSelect>
    <ElSelect v-model="filters.priority" placeholder="全部优先级" clearable @change="changePage()">
      <ElOption v-for="(v,k) in priorities" :key="k" :value="k" :label="v[0]" />
    </ElSelect>
    <ElSelect v-model="filters.assignee" placeholder="全部负责人" filterable clearable @change="changePage()">
      <ElOption v-for="m in available" :key="m.id" :value="String(m.id)" :label="m.name + ' · ' + m.login" />
    </ElSelect>
    <ElDatePicker v-model="filters.dates" type="daterange" start-placeholder="创建日期" end-placeholder="截止日期" range-separator="至" @change="changePage()" />
  </div>
  <ElAlert v-if="error" type="error" :title="error" :closable="false" show-icon><ElButton link @click="load()">重试</ElButton></ElAlert>
  <div v-if="selected.length" class="tools bulk">
    <strong>已选 {{ selected.length }} 张</strong>
    <ElDropdown trigger="click" :disabled="busy">
      <ElButton :icon="User">批量分派<ElIcon><ArrowDown /></ElIcon></ElButton>
      <template #dropdown><ElDropdownMenu>
        <ElDropdownItem v-for="m in operators" :key="m.id" @click="apply('assign','分派给 ' + m.name,m.id)">{{ m.name }} · {{ m.load }} 张</ElDropdownItem>
        <ElDropdownItem divided @click="apply('assign','取消分派',null)">取消分派</ElDropdownItem>
      </ElDropdownMenu></template>
    </ElDropdown>
    <ElDropdown trigger="click" :disabled="busy"><ElButton>优先级<ElIcon><ArrowDown /></ElIcon></ElButton>
      <template #dropdown><ElDropdownMenu>
        <ElDropdownItem v-for="(v,k) in priorities" :key="k" @click="apply('priority','优先级改为' + v[0],k)">{{ v[0] }}</ElDropdownItem>
      </ElDropdownMenu></template>
    </ElDropdown>
    <ElButton :icon="CircleCheck" :disabled="busy || selected.some(r => r.status === 'closed')" @click="apply('close','关闭工单')">关闭</ElButton>
    <ElButton :icon="RefreshRight" :disabled="busy || selected.some(r => r.status !== 'closed')" @click="apply('reopen','重开工单')">重开</ElButton>
    <ElButton link @click="table?.clearSelection()">取消选择</ElButton>
  </div>
  <ElTable ref="table" class="tickets" :data="rows" row-key="id" :empty-text="loading ? '正在加载…' : '暂无匹配工单'"
    @row-click="open" @selection-change="selected=$event">
    <ElTableColumn v-if="editable" type="selection" width="42" />
    <ElTableColumn label="工单主题 / 单号" min-width="232">
      <template #default="{ row }">
        <ElButton link class="ticket-title" @click.stop="open(row)"><ElIcon v-if="row.watching" color="var(--el-color-warning)"><StarFilled /></ElIcon>{{ row.title }}</ElButton>
        <small class="number">{{ row.id }}</small>
      </template>
    </ElTableColumn>
    <ElTableColumn label="提交人" min-width="125" show-overflow-tooltip>
      <template #default="{ row }">{{ row.name || row.email }}<small>#{{ row.userId }}</small></template>
    </ElTableColumn>
    <ElTableColumn label="分类" min-width="102"><template #default="{ row }">{{ categoryName(row.category) }}</template></ElTableColumn>
    <ElTableColumn label="状态" width="126"><template #default="{ row }">
      <ElTag :type="statusType[row.status]" effect="light" disable-transitions>{{ statuses[row.status][0] }}</ElTag>
    </template></ElTableColumn>
    <ElTableColumn label="优先级" width="82"><template #default="{ row }">
      <span :class="{ danger: row.priority === 'high', muted: row.priority === 'low' }">{{ priorities[row.priority][0] }}</span>
    </template></ElTableColumn>
    <ElTableColumn label="负责人" min-width="94" show-overflow-tooltip><template #default="{ row }">
      <span :class="{ muted: row.assignee === null }">{{ owner(row.assignee) }}</span>
    </template></ElTableColumn>
    <ElTableColumn label="响应时限" min-width="150"><template #default="{ row }">
      <span v-if="row.deadline" :title="dateTime(row.deadline)" class="deadline" :class="{ danger: row.deadline <= now }"><ElIcon><Timer /></ElIcon>{{ remaining(row.deadline,now) }}</span>
      <span v-else class="muted">{{ row.status === 'closed' ? '已结束' : '已响应' }}</span>
    </template></ElTableColumn>
    <ElTableColumn label="更新时间" min-width="118"><template #default="{ row }"><time :title="dateTime(row.updatedAt)">{{ dateTime(row.updatedAt).slice(5,16) }}</time></template></ElTableColumn>
  </ElTable>
  <ElPagination class="pager" v-model:current-page="page" :page-size="PAGE_SIZE" :total="total" :pager-count="5" layout="total, prev, pager, next" @current-change="changePage" />
  <TicketDrawer v-if="active" :id="active" :refresh-id="refreshId" @open="active=$event" @close="active=''" @changed="changed" />
</template>
