<script setup lang="ts">
import { authFailure, demo, retryAuth, serviceDisabled, verifyCustomer, t } from '../shared/browser.ts'
import { CircleX, TriangleAlert } from '@lucide/vue'

function retry() {
  if (demo) location.reload()
  else void verifyCustomer()
}
</script>

<template>
  <main class="gate">
    <h1>{{ serviceDisabled?t('工单服务暂未开放','Tickets unavailable'):retryAuth?t('暂时无法核验身份','Verification unavailable'):t('需要登录 Sub2API', 'Sign in to Sub2API') }}</h1>
    <p v-if="authFailure" role="alert" class="ticket-note" :class="retryAuth?'warn':'error'">
      <TriangleAlert v-if="retryAuth" :size="18" /><CircleX v-else :size="18" />{{ authFailure }}
    </p>
    <p v-else>{{ t('请登录后从自定义菜单重新进入工单。', 'Sign in and reopen Tickets from your dashboard.') }}</p>
    <button v-if="retryAuth" class="btn primary" @click="retry">{{ serviceDisabled?t('重试','Retry'):t('重新验证','Retry') }}</button>
    <a v-else class="btn primary" href="/login" target="_top">{{ t('前往登录','Sign in') }}</a>
  </main>
</template>
