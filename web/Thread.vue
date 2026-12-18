<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue'
import { ArrowLeft, ChevronUp, CircleCheck, CircleX, TriangleAlert, Info, Copy, Download, FileText, LoaderCircle, RotateCw, Send, ShieldCheck, Clock3 } from '@lucide/vue'
import { priorities, type Action, type Attachment, type CategoryMap, type Conversation, type Message } from '../shared/tickets.ts'
import { t, label, dateTime, errorMessage, fileSize, api, downloadFile } from '../shared/browser.ts'
import FilePicker from './FilePicker.vue'
import StatusTag from './StatusTag.vue'
import { sensitive, redact } from '../shared/privacy.ts'
import { restoreDraft, storeDraft } from './drafts.ts'
import type { Tone } from '../shared/feedback.ts'

const props = defineProps<{ ticket: Conversation; categories: CategoryMap; restrictions:string[]; atLimit:boolean }>()
const emit = defineEmits<{ back: []; updated: [Conversation]; notify: [string, Tone?]; refresh: []; older: [Conversation] }>()
const drafts = ref<Record<string, { text: string; files: File[] }>>({})
const draft = computed(() => drafts.value[props.ticket.id])
const history = ref<HTMLElement>()
const closed = computed(() => props.ticket.status === 'closed')
const busy = ref(false)
const fetching = ref(false)
const unsafe = computed(() => sensitive(draft.value.text))
const blocked = computed(()=>props.restrictions.includes('reply') || (closed.value && props.restrictions.includes('reopen')))
const noUpload = computed(()=>props.restrictions.includes('upload'))
const canSend = computed(() => !blocked.value && !(closed.value && props.atLimit) && !busy.value && !unsafe.value && (!!draft.value.text.trim() || (!noUpload.value && draft.value.files.length > 0)))

watch(() => props.ticket, async (ticket, prev) => {
  const el = history.value
  const last = ticket.messages.at(-1)
  const follow = !el || ticket.id !== prev?.id || last?.role === 'client' || el.scrollHeight - el.scrollTop - el.clientHeight < 70
  drafts.value[ticket.id] ??= { text: restoreDraft(ticket.userId,ticket.id)?.text || '', files: [] }
  await nextTick()
  if (follow && history.value) history.value.scrollTop = history.value.scrollHeight
}, { immediate: true })

function input(event: Event) {
  const text = (event.target as HTMLTextAreaElement).value
  storeDraft(props.ticket.userId,props.ticket.id,{ text })
}
function mask() {
  draft.value.text = redact(draft.value.text)
  storeDraft(props.ticket.userId,props.ticket.id,{ text:draft.value.text })
}
async function earlier() {
  const { id, messages } = props.ticket
  const el = history.value
  if (fetching.value || !el || !messages.length) return
  fetching.value = true
  try {
    const page = await api<Conversation>(`tickets/${id}?recent=1&before=${messages[0].id}`)
    if (props.ticket.id !== id || props.ticket.messages[0]?.id !== messages[0].id) return
    const bottom = el.scrollHeight - el.scrollTop
    emit('older',page)
    await nextTick()
    el.scrollTop = el.scrollHeight - bottom
  } catch (e) { emit('notify',errorMessage(e)) } finally { fetching.value = false }
}

async function submit(action: Action) {
  if (busy.value || (action === 'reply' && !canSend.value)) return
  const { id, userId } = props.ticket
  busy.value = true
  let body: FormData | string = ''
  if (action === 'reply') {
    body = new FormData()
    body.set('text', draft.value.text)
    if (!noUpload.value) for (const file of draft.value.files) body.append('files', file)
  }
  try {
    const ticket = await api<Conversation>(`tickets/${id}/${action}?recent=1`, body)
    if (action === 'reply') {
      drafts.value[id] = { text: '', files: [] }
      storeDraft(userId,id)
    }
    emit('updated', ticket)
  } catch (e) {
    emit('notify', errorMessage(e))
    emit('refresh')
  } finally { busy.value = false }
}

async function copyId() {
  try {
    await navigator.clipboard.writeText(props.ticket.id)
    emit('notify', t('工单号已复制', 'Ticket ID copied'),'success')
  } catch { emit('notify', props.ticket.id,'info') }
}

async function download(file: Attachment) {
  try {
    await downloadFile(props.ticket.id, file)
  } catch (e) { emit('notify', errorMessage(e)) }
}

function eventText(m: Message) {
  const who = m.role === 'admin' ? t('客服', 'Support') : t('用户', 'User')
  if (m.action === 'close') return who + t('关闭了工单', ' closed this ticket')
  if (m.action === 'reopen') return who + t('重新打开了工单', ' reopened this ticket')
  return t('工单已转交工程师处理','Ticket forwarded to engineering')
}
</script>

<template>
  <section class="thread">
    <header class="thread-head">
      <button class="icon back" :aria-label="t('返回工单列表','Back to tickets')" @click="emit('back')"><ArrowLeft :size="19" /></button>
      <div class="subject">
        <div class="ticket-meta">
          <button class="copy code" :title="t('复制工单号','Copy ticket ID')" @click="copyId">{{ ticket.id }} <Copy :size="13" /></button>
          <StatusTag :status="ticket.status" />
        </div>
        <h2>{{ ticket.title }}</h2>
        <div class="ticket-meta secondary">
          {{ label(props.categories[ticket.category] || [ticket.category, ticket.category]) }} <span>·</span>
          <time :title="t('创建于','Created') + ' ' + dateTime(ticket.createdAt)"><span>{{ t('创建于','Created') }} </span>{{ dateTime(ticket.createdAt) }}</time>
          <span v-if="ticket.priority !== 'normal'" :class="ticket.priority">· {{ label(priorities[ticket.priority]) }}</span>
        </div>
      </div>
      <div class="actions">
        <button class="btn soft" :disabled="busy || (closed && atLimit) || restrictions.includes(closed?'reopen':'close')" :aria-label="closed ? t('重新打开工单','Reopen') : t('关闭工单','Close ticket')" :title="closed ? t('重新打开工单','Reopen') : t('关闭工单','Close ticket')" @click="submit(closed ? 'reopen' : 'close')">
          <RotateCw v-if="closed" :size="15" /><CircleCheck v-else :size="15" />
          <span>{{ closed ? t('重新打开工单', 'Reopen') : t('关闭工单','Close ticket') }}</span>
        </button>
      </div>
    </header>

    <div ref="history" role="log" :aria-label="t('对话记录','Conversation')" class="history">
      <button v-if="ticket.hasMore" class="btn earlier" :disabled="fetching" @click="earlier"><ChevronUp :size="14" />{{ t('加载更早的消息','Load earlier messages') }}</button>
      <template v-for="m in ticket.messages" :key="m.id">
        <div v-if="m.action !== 'reply'" class="event">
          <component :is="m.action === 'close' ? CircleCheck : m.action === 'process' ? Clock3 : RotateCw" :size="13" />
          {{ eventText(m) }}<time>· {{ dateTime(m.createdAt) }}</time>
        </div>
        <article v-else class="message" :class="{ mine: m.role === 'client' }">
          <header>
            <ShieldCheck v-if="m.role === 'admin'" :size="14" />
            <strong>{{ m.role === 'client' ? t('我','You') : t('客服','Support') }}</strong>
            <time>{{ dateTime(m.createdAt) }}</time>
          </header>
          <p v-if="m.text">{{ m.text }}</p>
          <button v-for="file in m.files" :key="file.id" class="file-chip saved" :title="file.name" @click="download(file)">
            <FileText :size="16" /><span class="clip">{{ file.name }}</span><small>{{ fileSize(file.size) }}</small><Download :size="14" />
          </button>
        </article>
      </template>
    </div>

    <form class="composer" @submit.prevent="submit('reply')">
      <div v-if="unsafe" role="alert" class="draft-note ticket-note error"><CircleX :size="18" />{{ t('检测到疑似凭据','Possible credentials detected') }}<button type="button" @click="mask">{{ t('一键脱敏','Redact') }}</button></div>
      <div v-if="blocked || (closed && atLimit)" role="alert" class="notice ticket-note warn"><TriangleAlert :size="16" />{{ errorMessage(blocked?'restricted':'limit') }}</div>
      <div v-else-if="closed" role="status" class="notice ticket-note"><Info :size="16" />{{ t('工单已关闭，回复将重新打开。', 'Replying will reopen this ticket.') }}</div>
      <fieldset class="composer-row" :disabled="busy || blocked">
        <textarea v-model="draft.text" @input="input" rows="3" maxlength="8000" :aria-label="t('回复内容','Message')"
          :placeholder="t('输入回复…','Write a reply…')"
          @keydown.ctrl.enter.prevent="submit('reply')" @keydown.meta.enter.prevent="submit('reply')" />
        <FilePicker v-if="!noUpload" v-model="draft.files" />
        <button type="submit" class="btn primary send" :disabled="!canSend">
          <LoaderCircle v-if="busy" class="spin" :size="16" /><Send v-else :size="15" />{{ t('发送','Send') }}
        </button>
      </fieldset>
    </form>
  </section>
</template>
