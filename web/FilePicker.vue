<script setup lang="ts">
import { ref } from 'vue'
import { Paperclip, X, FileText, CircleX } from '@lucide/vue'
import { MAX_FILES, MAX_BYTES, extensions } from '../shared/tickets.ts'
import { t, fileSize, errorMessage } from '../shared/browser.ts'

defineProps<{ externalError?: boolean }>()
const files = defineModel<File[]>({ required: true })
const error = defineModel<string>('error', { default: '' })
const input = ref<HTMLInputElement>()
function choose() {
  const element = input.value!
  const next = [...files.value, ...Array.from(element.files || [])]
  element.value = ''
  error.value = ''
  if (next.length > MAX_FILES || next.reduce((size, f) => size + f.size, 0) > MAX_BYTES) {
    error.value = 'tooLarge'
  } else if (next.some(f => !f.size || !extensions.includes(f.name.split('.').pop()!.toLowerCase()))) {
    error.value = 'badFile'
  } else files.value = next
}
</script>

<template>
  <div class="file-picker">
    <input ref="input" type="file" multiple hidden :accept="extensions.map(e => '.' + e).join(',')" @change="choose" />
    <button type="button" class="btn soft attach" :aria-label="t('添加附件','Attach')" :title="t('添加附件','Attach')" :disabled="files.length >= MAX_FILES" @click="input?.click()">
      <Paperclip :size="16" /><span>{{ t('添加附件','Attach') }}</span>
    </button>
    <small v-if="!files.length" class="file-hint">{{ t('图片、日志文件','Images, logs') }} · 8 MB</small>
    <button v-for="(file, i) in files" :key="i" type="button" class="file-chip" :title="t('移除','Remove') + ' ' + file.name"
      @click="files = files.filter((_, index) => i !== index); error = ''">
      <FileText :size="14" /><span class="clip">{{ file.name }}</span><small>{{ fileSize(file.size) }}</small><X :size="13" />
    </button>
    <small v-if="error && !externalError" role="alert" class="ticket-note error"><CircleX :size="18" />{{ errorMessage(error) }}</small>
  </div>
</template>
