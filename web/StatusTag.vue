<script setup lang="ts">
import { CircleCheck, Clock3, MessageCircleCheck } from '@lucide/vue'
import { statuses, type Status } from '../shared/tickets.ts'
import { label } from '../shared/browser.ts'
defineProps<{ status: Status }>()
</script>

<template>
  <span class="badge status" :class="status">
    <component :is="status === 'open' ? Clock3 : status === 'replied' ? MessageCircleCheck : CircleCheck" :size="12" />
    {{ label(statuses[status]) }}
  </span>
</template>
