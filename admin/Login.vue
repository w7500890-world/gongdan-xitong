<script setup lang="ts">
import { ref } from 'vue'
import { ElButton, ElCheckbox, ElForm, ElFormItem, ElInput, ElAlert, ElIcon } from 'element-plus'
import { Headset, Lock, User } from '@element-plus/icons-vue'
import { canRemember, signIn, errorMessage } from '../shared/browser.ts'

const login = ref('')
const password = ref('')
const remember = ref(false)
const busy = ref(false)
const error = ref('')
async function submit() {
  if (busy.value) return
  if (!/^[a-zA-Z0-9_.@-]{2,48}$/.test(login.value.trim()) || !password.value) {
    error.value = '请输入有效账号和管理密码'
    return
  }
  busy.value = true
  try {
    await signIn(login.value.trim(),password.value,remember.value)
  } catch (e) { error.value = errorMessage(e) }
  finally { busy.value = false }
}
</script>

<template>
  <main class="login">
    <ElForm label-position="top" size="large" @submit.prevent="submit">
      <h1><ElIcon color="var(--el-color-primary)"><Headset /></ElIcon> 工单系统</h1>
      <ElFormItem label="登录账号"><ElInput v-model="login" placeholder="请输入登录账号" autocomplete="username" maxlength="48" :prefix-icon="User" /></ElFormItem>
      <ElFormItem label="管理密码"><ElInput v-model="password" type="password" placeholder="请输入管理密码" autocomplete="current-password" :prefix-icon="Lock" show-password /></ElFormItem>
      <div v-if="canRemember" class="remember">
        <ElCheckbox v-model="remember" :disabled="busy" aria-describedby="device-term">记住密码</ElCheckbox>
        <small id="device-term">在此设备上保持登录 30 天</small>
      </div>
      <ElAlert v-if="error" type="error" :title="error" show-icon :closable="false" />
      <ElButton type="primary" native-type="submit" :loading="busy">登录后台</ElButton>
    </ElForm>
  </main>
</template>
