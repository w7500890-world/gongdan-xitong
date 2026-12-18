<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Plus, X, LoaderCircle, Activity, ChevronDown, Info, CircleX } from '@lucide/vue'
import { notify } from '../shared/feedback.ts'
import { categories, priorities, type Conversation, type Usage, type Category, type Priority } from '../shared/tickets.ts'
import { api, dateTime, errorMessage, label, t } from '../shared/browser.ts'
import FilePicker from './FilePicker.vue'
import { sensitive, redact } from '../shared/privacy.ts'
import { restoreDraft, storeDraft } from './drafts.ts'

const props = defineProps<{ userId: number; minutes?: Record<Priority, number>; noUpload?:boolean; blocked:string }>()
const emit = defineEmits<{ close: []; created: [Conversation]; refresh:[] }>()
const dialog = ref<HTMLDialogElement>()
const saved = restoreDraft(props.userId,'new')
const category = ref<Category>(saved?.category || 'account')
const priority = ref<Priority>(saved?.priority || 'normal')
const title = ref(saved?.title || '')
const text = ref(saved?.text || '')
const unsafe = computed(() => sensitive(title.value) || sensitive(text.value))
const restored = ref(!!saved)
watch([title,text,category,priority], () => {
  storeDraft(props.userId,'new',{ title:title.value,text:text.value,category:category.value,priority:priority.value })
})
function resetDraft() {
  title.value = text.value = ''
  category.value = 'account'
  priority.value = 'normal'
  files.value = []
  restored.value = false
  storeDraft(props.userId,'new')
}
const files = ref<File[]>([])
const busy = ref(false)
const error = ref<unknown>()
const calls = ref<Usage[]>()
const loading = ref(false)
const usageError = ref(false)

onMounted(() => dialog.value!.showModal())
let validation:ReturnType<typeof notify> | undefined
onBeforeUnmount(() => validation?.close())

function priorityLabel(key: Priority) {
  const name = label(priorities[key])
  const minutes = props.minutes?.[key]
  if (!minutes) return name
  const duration = minutes % 60 ? `${minutes} ${t('分钟','min')}` : `${minutes/60} ${t('小时','h')}`
  return name + t(`（${duration}内首次响应）`, ` (first response in ${duration})`)
}

async function loadUsage() {
  loading.value = true
  usageError.value = false
  try { calls.value = await api<Usage[]>('usage') }
  catch { usageError.value = true }
  finally { loading.value = false }
}
function addUsage(event: Event) {
  const select = event.target as HTMLSelectElement
  const call = calls.value?.[Number(select.value)]
  if (!call || !select.value) return
  const details = `${t('模型', 'Model')}: ${call.model}\nRequest ID: ${call.requestId}\n${t('请求时间', 'Time')}: ${new Date(call.time).toISOString()}`
  if (!text.value.includes(details)) text.value = [text.value, details].filter(Boolean).join('\n\n')
  select.value = ''
}
async function submit() {
  if (busy.value || unsafe.value || props.blocked) return
  error.value = ''
  validation?.close()
  if (!title.value.trim() || !text.value.trim()) {
    const missingTitle = !title.value.trim()
    dialog.value?.querySelector<HTMLElement>(missingTitle ? 'input[required]' : 'textarea[required]')?.focus()
    validation = notify(missingTitle ? t('请输入工单主题','Enter a subject.') : t('请填写问题详情','Enter the details.'),'warning')
    return
  }
  busy.value = true
  try {
    const data = new FormData()
    data.set('category', category.value)
    data.set('priority', priority.value)
    data.set('title', title.value)
    data.set('text', text.value)
    if (!props.noUpload) for (const file of files.value) data.append('files', file)
    const created = await api<Conversation>('tickets', data)
    storeDraft(props.userId,'new')
    emit('created',created)
  } catch (e) { error.value = e;emit('refresh') }
  finally { busy.value = false }
}
</script>

<template>
  <dialog ref="dialog" aria-labelledby="create-title" @cancel.prevent="!busy && emit('close')">
    <form novalidate @submit.prevent="submit">
      <header>
        <h2 id="create-title">{{ t('新建工单咨询', 'New ticket') }}</h2>
        <button type="button" class="icon push" :aria-label="t('关闭','Close')" :disabled="busy" @click="emit('close')"><X :size="18" /></button>
      </header>
      <fieldset :disabled="busy" class="fields">
        <div v-if="restored" class="draft-note ticket-note" role="status"><Info :size="18" />{{ t('已恢复文字草稿','Text draft restored') }}<button type="button" @click="resetDraft">{{ t('清空','Discard') }}</button></div>
        <label>
          <span class="required">{{ t('工单分类','Category') }}</span>
          <span class="select-wrap">
            <select v-model="category" required>
              <option v-for="(name, key) in categories" :key="key" :value="key">{{ label(name) }}</option>
            </select><ChevronDown :size="16" />
          </span>
        </label>
        <label>
          <span class="required">{{ t('工单主题','Subject') }}</span>
          <input v-model="title" required maxlength="100" :placeholder="t('一句话概括您的问题或诉求','Summarize your issue')" />
        </label>
        <label>
          {{ t('优先级与紧急程度','Priority') }}
          <span class="select-wrap">
            <select v-model="priority">
              <option v-for="(_, key) in priorities" :key="key" :value="key">{{ priorityLabel(key) }}</option>
            </select><ChevronDown :size="16" />
          </span>
        </label>
        <label>
          <span class="required">{{ t('问题详情与排查线索','Details') }}</span>
          <textarea v-model="text" required rows="4" maxlength="8000"
            :placeholder="t('请描述异常现象、发生时间、模型名称和相关的 Request ID。请勿包含 API 密钥或密码。','Include symptoms, time, model and Request ID. Omit passwords and API keys.')" />
        </label>
        <div v-if="category === 'api'" class="calls">
          <button v-if="!calls" type="button" class="btn" :disabled="loading" @click="loadUsage">
            <LoaderCircle v-if="loading" class="spin" :size="15" /><Activity v-else :size="15" />{{ t('关联最近调用','Link a recent request') }}
          </button>
          <div v-else-if="calls.length" class="select-wrap">
            <select :aria-label="t('关联最近调用','Recent requests')" @change="addUsage">
              <option value="">{{ t('选择最近调用','Select a recent request') }}</option>
              <option v-for="(item, i) of calls" :key="i" :value="i">{{ dateTime(item.time) }} · {{ item.model }} · {{ item.requestId }}</option>
            </select><ChevronDown :size="16" />
          </div>
          <small v-else>{{ t('暂无调用记录','No recent calls') }}</small>
          <small v-if="usageError" class="ticket-note error" role="alert"><CircleX :size="18" />{{ t('无法读取最近调用，可手动填写 Request ID。','Recent calls unavailable. Enter a Request ID manually.') }}</small>
        </div>
        <div v-if="!noUpload" class="field">
          {{ t('附件与抓包日志','Attachments and logs') }}
          <FilePicker v-model="files" />
        </div>
      </fieldset>
      <div v-if="unsafe" role="alert" class="draft-note ticket-note error">
        <CircleX :size="18" />{{ t('检测到疑似凭据','Possible credentials detected') }}
        <button type="button" @click="title=redact(title); text=redact(text)">{{ t('一键脱敏','Redact') }}</button>
      </div>
      <div v-else-if="error || blocked" role="alert" class="draft-note ticket-note error"><CircleX :size="18" />{{ errorMessage(blocked || error) }}</div>
      <footer>
        <button type="button" class="btn" :disabled="busy" @click="emit('close')">{{ t('取消','Cancel') }}</button>
        <button class="btn primary" :disabled="busy || unsafe || !!blocked"><LoaderCircle v-if="busy" class="spin" :size="16" /><Plus v-else :size="16" />{{ t('提交工单','Submit ticket') }}</button>
      </footer>
    </form>
  </dialog>
</template>
