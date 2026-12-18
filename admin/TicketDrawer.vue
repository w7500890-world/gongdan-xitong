<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { notify } from '../shared/feedback.ts'
import { ElAlert, ElButton, ElDrawer, ElEmpty, ElForm, ElFormItem, ElInput, ElOption,
  ElSelect, ElSkeleton, ElTabPane, ElTable, ElTableColumn as Column, ElTabs, ElTag, ElTimeline, ElTimelineItem,
  ElTooltip, ElUpload, type UploadUserFile } from 'element-plus'
import { Star, StarFilled, Paperclip, Download, Refresh, CircleCheck, RefreshRight, Promotion, EditPen, Timer } from '@element-plus/icons-vue'
import { api, dateTime, downloadFile, errorMessage, fileSize } from '../shared/browser.ts'
import { priorities, statuses, extensions, MAX_FILES, MAX_BYTES, type Ticket } from '../shared/tickets.ts'
import type { DeskDetail } from '../shared/desk.ts'
import { activeCategories, batch, categoryName, confirmAction, context, editable, fail, manager, operators, owner, statusType } from './state.ts'

const props = defineProps<{ id: string; refreshId: number }>()
const ElTableColumn = Column<Ticket>
const emit = defineEmits<{ close: []; changed: []; open: [string] }>()
const ticket = ref<DeskDetail>()
const tab = ref('chat')
const log = ref<HTMLElement>()
const busy = ref(false)
const loadingOlder=ref(false)
const stale = ref(false)
const error = ref('')
const events = { close: '关闭了工单', reopen: '重新打开了工单', process: '转为处理中' }
const drafts = ref<Record<string,{ text: string; note: string; files: UploadUserFile[] }>>({})
const draft = computed(() => drafts.value[props.id])
const canSend = computed(() => draft.value.text.trim() || draft.value.files.length)
const accept = extensions.map(ext => '.' + ext).join(',')
let seq = 0

function acceptPage(data:DeskDetail) {
  const old=ticket.value
  if (old?.id===data.id && data.hasMore) {
    const overlap=old.messages.findIndex(m=>m.id===data.messages[0]?.id)
    if (overlap>=0) {
      data.messages=[...old.messages.slice(0,overlap),...data.messages]
      data.hasMore=old.hasMore
    }
  }
  ticket.value=data
}
async function earlier() {
  const row=ticket.value
  if (!row?.hasMore || loadingOlder.value || !log.value) return
  const first=row.messages[0].id
  loadingOlder.value=true
  try {
    const data=await api<DeskDetail>(`tickets/${row.id}?recent=1&before=${first}`)
    if (ticket.value?.id!==row.id || ticket.value.messages[0]?.id!==first) return
    const bottom=log.value.scrollHeight-log.value.scrollTop
    ticket.value.messages.unshift(...data.messages)
    ticket.value.hasMore=data.hasMore
    await nextTick()
    if(log.value) log.value.scrollTop=log.value.scrollHeight-bottom
  } catch(e) { fail(e) } finally { loadingOlder.value=false }
}

async function load(poll = false) {
  if (poll && (busy.value || stale.value)) return
  const current = ++seq
  try {
    const data = await api<DeskDetail>('tickets/' + props.id+'?recent=1')
    if (current !== seq) return
    error.value = ''
    if (poll && ticket.value?.version !== data.version && (canSend.value || draft.value.note)) {
      stale.value = true
      return
    }
    acceptPage(data)
    stale.value = false
  } catch (e) { if (current === seq) error.value = errorMessage(e) }
}
watch(() => props.id, id => {
  drafts.value[id] ??= { text: '', note: '', files: [] }
  ticket.value = undefined
  tab.value = 'chat'
  stale.value = false
  error.value = ''
  void load()
}, { immediate: true })
watch(() => props.refreshId, () => load(true))
watch([() => ticket.value?.messages.at(-1)?.id, tab], async () => {
  await nextTick()
  if (log.value) log.value.scrollTop = log.value.scrollHeight
})
function insert(body: string) {
  const text = [draft.value.text, body].filter(Boolean).join('\n')
  if (text.length > 8000) return notify('回复不能超过 8000 字','warning')
  draft.value.text = text
}
function filesChanged(files: UploadUserFile[]) {
  const invalid = files.some(f => !f.size || !extensions.includes(f.name.split('.').pop()!.toLowerCase()))
  if (invalid || files.reduce((n,f) => n + (f.size || 0), 0) > MAX_BYTES) {
    draft.value.files = [...draft.value.files]
    return fail(new Error(invalid ? 'badFile' : 'tooLarge'))
  }
  draft.value.files = files
}
async function closeTicket() {
  const row=ticket.value
  if (row && await confirmAction('关闭工单',`确认关闭工单 ${row.id}？`,true) && row===ticket.value) await mutate('close')
}
async function mutate(action: string, value?: string | number | null) {
  const row = ticket.value
  if (!row || busy.value || !editable.value || stale.value) return
  if ((action === 'reply' && !canSend.value) || (action === 'note' && !draft.value.note.trim())) return
  busy.value = true
  seq++
  try {
    if (action === 'reply' || Object.hasOwn(events,action)) {
      let body: FormData | string = ''
      if (action === 'reply') {
        body = new FormData()
        body.set('text',draft.value.text)
        for (const file of draft.value.files) if (file.raw) body.append('files',file.raw)
      }
      acceptPage(await api<DeskDetail>(`tickets/${row.id}/${action}?recent=1`,body,row.version))
      if (action === 'reply') { draft.value.text = ''; draft.value.files = [] }
    } else {
      await batch([row],action,action === 'note' ? draft.value.note : value)
      if (action === 'note') draft.value.note = ''
      await load()
    }
    emit('changed')
    notify(action === 'reply' ? '回复已发送' : action === 'note' ? '内部备注已保存' : '已更新','success')
  } catch (e) {
    if (e instanceof Error && e.message === 'stale') stale.value = true
    else fail(e)
  } finally { busy.value = false }
}
</script>

<template>
  <ElDrawer :model-value="true" class="ticket-drawer" size="min(790px, 100%)" :before-close="done => !busy && done()" @closed="emit('close')">
    <template #header>
      <div class="tools">
        <strong class="number">{{ id }}</strong>
        <ElTag v-if="ticket" :type="statusType[ticket.status]">{{ statuses[ticket.status][0] }}</ElTag>
        <div class="spacer" />
        <ElTooltip v-if="ticket && editable" :content="ticket.watching ? '取消关注' : '关注工单'">
          <ElButton :icon="ticket.watching ? StarFilled : Star" :aria-label="ticket.watching ? '取消关注' : '关注工单'" :disabled="busy || stale" text @click="mutate(ticket.watching ? 'unwatch' : 'watch')" />
        </ElTooltip>
        <ElTooltip content="刷新工单"><ElButton :icon="Refresh" aria-label="刷新工单" text :disabled="busy" @click="load()" /></ElTooltip>
      </div>
    </template>
    <ElAlert v-if="error || stale" :type="stale ? 'warning' : 'error'" :closable="false" show-icon :title="error || '工单有新变更，草稿已保留。请刷新核对后再提交。'">
      <ElButton link type="primary" @click="load()">重新加载</ElButton>
    </ElAlert>
    <ElSkeleton v-if="!ticket && !error" :rows="6" animated />
    <template v-if="ticket">
      <div class="detail-head">
        <h2>{{ ticket.title }}</h2>
        <div class="tools muted"><span>{{ ticket.name }} #{{ ticket.userId }}</span><span>{{ ticket.email }}</span><span>创建于 {{ dateTime(ticket.createdAt) }}</span><span v-if="manager && ticket.sourceIP">来源 IP：{{ ticket.sourceIP }}</span></div>
      </div>
      <ElForm v-if="editable" class="attributes" label-position="top" :disabled="busy || stale">
        <ElFormItem label="负责人">
          <ElSelect :model-value="ticket.assignee ?? -1" @change="mutate('assign',$event === -1 ? null : $event)">
            <ElOption label="未分派" :value="-1" />
            <ElOption v-for="m in operators" :key="m.id" :value="m.id" :label="m.name">{{ m.name }} · {{ m.login }} ({{ m.load }})</ElOption>
          </ElSelect>
        </ElFormItem>
        <ElFormItem label="分类"><ElSelect :model-value="ticket.category" @change="mutate('category',$event)">
          <ElOption v-if="!activeCategories.some(c => c.key === ticket?.category)" :label="categoryName(ticket.category)+'（已删除）'" :value="ticket.category" disabled />
          <ElOption v-for="item in activeCategories" :key="item.key" :label="item.zh" :value="item.key" />
        </ElSelect></ElFormItem>
        <ElFormItem label="优先级"><ElSelect :model-value="ticket.priority" @change="mutate('priority',$event)">
          <ElOption v-for="(v,k) in priorities" :key="k" :label="v[0]" :value="k" />
        </ElSelect></ElFormItem>
      </ElForm>
      <div v-else class="muted">{{ owner(ticket.assignee) }} · {{ categoryName(ticket.category) }} · {{ priorities[ticket.priority][0] }}</div>
      <div class="tools status-actions">
        <span v-if="ticket.deadline" :class="{ danger: ticket.deadline <= Date.now() }">响应截止 {{ dateTime(ticket.deadline) }}</span>
        <div class="spacer" />
        <template v-if="editable">
          <ElButton v-if="ticket.status==='replied'" :disabled="busy || stale" :icon="Timer" @click="mutate('process')">转处理中</ElButton>
          <ElButton v-if="ticket.status==='closed'" :disabled="busy || stale" :icon="RefreshRight" @click="mutate('reopen')">重新打开</ElButton>
          <ElButton v-else :disabled="busy || stale" :icon="CircleCheck" @click="closeTicket">关闭工单</ElButton>
        </template>
      </div>
      <ElTabs v-model="tab" class="detail-tabs">
        <ElTabPane label="会话" name="chat">
          <div ref="log" class="messages" role="log">
            <div v-if="ticket.hasMore" class="change"><ElButton link type="primary" :loading="loadingOlder" @click="earlier">加载更早的消息</ElButton></div>
            <template v-for="m in ticket.messages" :key="m.id">
              <div v-if="m.action !== 'reply'" class="change muted">{{ m.role==='admin' ? '客服' : '用户' }}{{ events[m.action] }} · {{ dateTime(m.createdAt) }}</div>
              <article v-else :class="{ staff: m.role==='admin' }">
                <div class="muted">{{ m.role==='admin' ? '客服' : ticket.name || '用户' }} · {{ dateTime(m.createdAt) }}</div>
                <p v-if="m.text">{{ m.text }}</p>
                <ElButton v-for="f in m.files" :key="f.id" link type="primary" :icon="Download" @click="downloadFile(id,f).catch(fail)">{{ f.name }} ({{ fileSize(f.size) }})</ElButton>
              </article>
            </template>
          </div>
          <div v-if="editable" class="editor">
            <ElInput v-model="draft.text" aria-label="回复内容" :disabled="busy" type="textarea" :rows="3" maxlength="8000" show-word-limit resize="none"
              :placeholder="ticket.status==='closed' ? '发送公开回复将重开工单' : '公开回复，用户可见'" @keydown.ctrl.enter.prevent="mutate('reply')" @keydown.meta.enter.prevent="mutate('reply')" />
            <div class="tools">
              <ElUpload :file-list="draft.files" :disabled="busy" action="" :auto-upload="false" :limit="MAX_FILES" :accept="accept" multiple
                @update:file-list="filesChanged" @exceed="fail(new Error('tooLarge'))">
                <ElButton :icon="Paperclip" :disabled="busy">附件</ElButton>
              </ElUpload>
              <ElSelect class="quick" filterable :disabled="busy" placeholder="快捷回复" aria-label="快捷回复" :model-value="undefined" @change="insert">
                <ElOption v-for="s in context?.snippets" :key="s.id" :label="s.title" :value="s.body" />
              </ElSelect>
              <div class="spacer" />
              <ElButton type="primary" :icon="Promotion" :loading="busy" :disabled="!canSend || stale" @click="mutate('reply')">发送回复</ElButton>
            </div>
          </div>
        </ElTabPane>
        <ElTabPane :label="'内部备注 ('+ticket.notes.length+')'" name="notes">
          <div v-if="editable" class="note-editor">
            <ElInput v-model="draft.note" type="textarea" aria-label="内部备注内容" placeholder="仅后台可见" :rows="3" maxlength="4000" show-word-limit :disabled="busy" />
            <ElButton :icon="EditPen" type="warning" :loading="busy" :disabled="!draft.note.trim() || stale" @click="mutate('note')">保存内部备注</ElButton>
          </div>
          <ElEmpty v-if="!ticket.notes.length" description="暂无内部备注" :image-size="68" />
          <ElTimeline v-else><ElTimelineItem v-for="n in ticket.notes" :key="n.id" :timestamp="n.author+' · '+dateTime(n.time)" placement="top"><p>{{ n.body }}</p></ElTimelineItem></ElTimeline>
        </ElTabPane>
        <ElTabPane label="历史工单" name="history">
          <ElTable :data="ticket.history" empty-text="暂无其他工单">
            <ElTableColumn label="工单主题" min-width="170"><template #default="{ row }"><ElButton link type="primary" class="ticket-title" :disabled="busy" @click="emit('open',row.id)">{{ row.title }}</ElButton><small>{{ row.id }}</small></template></ElTableColumn>
            <ElTableColumn label="状态" width="124"><template #default="{ row }">{{ statuses[row.status][0] }}</template></ElTableColumn>
            <ElTableColumn label="更新时间" width="174"><template #default="{ row }">{{ dateTime(row.updatedAt) }}</template></ElTableColumn>
          </ElTable>
        </ElTabPane>
        <ElTabPane label="操作记录" name="events">
          <ElTimeline><ElTimelineItem v-for="e in ticket.events" :key="e.id" :timestamp="dateTime(e.time)" placement="top">{{ e.operator }} · {{ e.event }} {{ e.detail }}</ElTimelineItem></ElTimeline>
        </ElTabPane>
      </ElTabs>
    </template>
  </ElDrawer>
</template>
