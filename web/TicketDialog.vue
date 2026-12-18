<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Plus, X, LoaderCircle, ChevronDown, Info, CircleX } from '@lucide/vue'
import { notify } from '../shared/feedback.ts'
import { priorities, type CategoryMap, type Conversation, type Category, type Priority } from '../shared/tickets.ts'
import { api, errorMessage, label, t } from '../shared/browser.ts'
import FilePicker from './FilePicker.vue'
import { sensitive, redact } from '../shared/privacy.ts'
import { restoreDraft, storeDraft } from './drafts.ts'

const props = defineProps<{ userId: number; minutes?: Record<Priority, number>; categories: CategoryMap; noUpload?:boolean; blocked:string }>()
const emit = defineEmits<{ close: []; created: [Conversation]; refresh:[] }>()
const dialog = ref<HTMLDialogElement>()
const saved = restoreDraft(props.userId,'new',props.categories)
const firstCategory = () => Object.keys(props.categories)[0] || ''
const category = ref<Category>(saved?.category ?? firstCategory())
watch(() => props.categories, options => {
  if (!Object.hasOwn(options, category.value)) category.value = ''
})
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
  category.value = firstCategory()
  priority.value = 'normal'
  files.value = []
  fileError.value = ''
  restored.value = false
  storeDraft(props.userId,'new')
}
const files = ref<File[]>([])
const fileError = ref('')
const scrollArea = ref<HTMLDivElement>()
watch(fileError, value => {
  const area = scrollArea.value
  if (value && area) area.scrollTop = area.scrollHeight
}, { flush: 'post' })
watch(() => props.noUpload, disabled => { if (disabled) fileError.value = '' })
const busy = ref(false)
const error = ref<unknown>()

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

async function submit() {
  if (busy.value || unsafe.value || props.blocked || !category.value) return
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
      <div ref="scrollArea" class="form-scroll">
        <fieldset :disabled="busy" class="fields">
          <div v-if="restored" class="draft-note ticket-note" role="status"><Info :size="18" />{{ t('已恢复文字草稿','Text draft restored') }}<button type="button" @click="resetDraft">{{ t('清空','Discard') }}</button></div>
          <label>
            <span class="required">{{ t('工单分类','Category') }}</span>
            <span class="select-wrap">
              <select v-model="category" required>
                <option v-if="!category" disabled value="">{{ t('原分类已删除，请重新选择','Category removed. Select another.') }}</option>
                <option v-for="(name, key) in props.categories" :key="key" :value="key">{{ label(name) }}</option>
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
              :placeholder="t('请描述遇到的问题、发生时间和复现步骤。请勿包含 API 密钥或密码。','Describe the issue, when it occurred and how to reproduce it. Omit passwords and API keys.')" />
          </label>
          <div v-if="!noUpload" class="field">
            {{ t('附件与抓包日志','Attachments and logs') }}
            <FilePicker v-model="files" v-model:error="fileError" external-error />
          </div>
        </fieldset>
      </div>
      <small v-if="fileError" class="ticket-note error attachment-alert" role="alert"><CircleX :size="18" />{{ errorMessage(fileError) }}</small>
      <div v-if="unsafe" role="alert" class="draft-note ticket-note error">
        <CircleX :size="18" />{{ t('检测到疑似凭据','Possible credentials detected') }}
        <button type="button" @click="title=redact(title); text=redact(text)">{{ t('一键脱敏','Redact') }}</button>
      </div>
      <div v-else-if="error || blocked" role="alert" class="draft-note ticket-note error"><CircleX :size="18" />{{ errorMessage(blocked || error) }}</div>
      <footer>
        <button type="button" class="btn" :disabled="busy" @click="emit('close')">{{ t('取消','Cancel') }}</button>
        <button class="btn primary" :disabled="busy || unsafe || !!blocked || !category"><LoaderCircle v-if="busy" class="spin" :size="16" /><Plus v-else :size="16" />{{ t('提交工单','Submit ticket') }}</button>
      </footer>
    </form>
  </dialog>
</template>
