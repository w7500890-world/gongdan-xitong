<script setup lang="ts">
import { ref, watch } from 'vue'
import { notify } from '../shared/feedback.ts'
import { ElAlert, ElButton, ElCheckbox, ElCheckboxGroup, ElForm, ElFormItem, ElInput, ElInputNumber, ElSwitch,
  ElTable, ElTableColumn as Column, ElTabPane, ElTabs, ElTag } from 'element-plus'
import { Check, Message, RefreshRight } from '@element-plus/icons-vue'
import { api, dateTime, errorMessage } from '../shared/browser.ts'
import { events, type MailState } from '../shared/governance.ts'
import { confirmAction, context, fail, save } from './state.ts'
import Updates from './Updates.vue'
const props=defineProps<{refreshId:number}>()
const ElTableColumn=Column<MailState['items'][number]>
const tab=ref('email'), password=ref(''), error=ref(''), busy=ref(false), test=ref('')
const data=ref<MailState>()
const recipients=ref('')
const statuses:Record<string,string>={sent:'已投递',pending:'待发送',failed:'失败',cancelled:'已取消'}
let seq=0
async function load() {
  const id=++seq
  try {
    const state=await api<MailState>('desk/mail')
    if (id!==seq) return
    password.value=''
    data.value=state
    recipients.value=state.recipients.join(', ')
    error.value=''
  } catch(e) { error.value=errorMessage(e) }
}
watch(()=>props.refreshId,load,{immediate:true})
async function smtp(reset=false) {
  const config=data.value?.smtp
  if (busy.value || !config) return
  busy.value=true
  try {
    if(reset && !await confirmAction('移除 SMTP 配置','删除已保存的授权码并恢复环境配置？',true,'移除'))return
    const {host,port,secure,user,from}=config
    await save('mail',{smtp:reset?null:{host,port,secure,user,from,password:password.value}})
    password.value=''
    notify(reset?'已恢复环境配置':'SMTP 配置已保存','success')
    await load()
  } catch(e) {fail(e)} finally {busy.value=false}
}
async function mail(payload?:object) {
  if (!data.value || busy.value) return
  busy.value=true
  try {
    const {enabled,events}=data.value
    await save('mail',payload||{enabled,events,recipients:recipients.value.split(/[,，;；\s]+/).filter(Boolean)})
    notify(payload?'已加入发送队列':'通知设置已保存','success')
    if (!payload) await load()
    else {
      const {pending,failed,items}=await api<MailState>('desk/mail')
      Object.assign(data.value,{pending,failed,items})
    }
  } catch(e) {fail(e)} finally {busy.value=false}
}
</script>
<template>
  <div class="page-title"><h1>系统设置</h1></div>
  <ElAlert v-if="error" type="error" :title="error" show-icon :closable="false" />
  <ElTabs v-model="tab">
    <ElTabPane name="email" label="邮件提醒">
      <ElForm v-if="data" class="options" label-position="top" :disabled="busy" @submit.prevent>
        <div class="tools"><ElSwitch v-model="data.enabled" active-text="启用邮件提醒" :disabled="!data.configured && !data.enabled" />
          <ElTag :type="data.configured?'success':'warning'">{{ data.configured?'SMTP 已配置':'SMTP 未配置' }}</ElTag>
          <ElButton v-if="data.smtp" link type="primary" @click="tab='smtp'">配置 SMTP</ElButton></div>
        <ElFormItem label="客服收件人"><ElInput v-model="recipients" placeholder="最多 10 个邮箱，以逗号分隔" maxlength="2540" /></ElFormItem>
        <ElFormItem label="通知客服"><ElCheckboxGroup v-model="data.events"><ElCheckbox v-for="k in (['created','followup','reopened','overdue'] as const)" :key="k" :value="k">{{ events[k] }}</ElCheckbox></ElCheckboxGroup></ElFormItem>
        <ElFormItem label="通知工单提交人"><ElCheckboxGroup v-model="data.events"><ElCheckbox value="answered">客服回复</ElCheckbox><ElCheckbox value="closed">客服关闭</ElCheckbox></ElCheckboxGroup></ElFormItem>
        <ElButton :icon="Check" type="primary" @click="mail()">保存邮件设置</ElButton>
        <ElFormItem label="测试收件人" class="test-mail"><ElInput v-model.trim="test" placeholder="测试邮箱" maxlength="254"><template #append><ElButton :icon="Message" :disabled="!data.configured || !test" @click="mail({test:true,to:test})">发送测试</ElButton></template></ElInput></ElFormItem>
      </ElForm>
    </ElTabPane>
    <ElTabPane v-if="data?.smtp" name="smtp" label="SMTP 服务">
      <ElForm class="options" :disabled="busy" label-position="top" @submit.prevent="smtp()">
        <ElFormItem label="SMTP 服务器"><ElInput v-model.trim="data.smtp.host" placeholder="smtp.example.com" maxlength="253" /></ElFormItem>
        <div class="tools">
          <ElFormItem label="端口"><ElInputNumber v-model="data.smtp.port" :controls="false" :precision="0" :min="1" :max="65535" @change="v=>data?.smtp && (data.smtp.secure=v===465)" /></ElFormItem>
          <ElFormItem label="加密方式"><ElSwitch v-model="data.smtp.secure" active-text="TLS" inactive-text="STARTTLS" /></ElFormItem>
        </div>
        <ElFormItem label="发件邮箱"><ElInput v-model.trim="data.smtp.from" placeholder="support@example.com" maxlength="254" /></ElFormItem>
        <ElFormItem label="SMTP 用户名"><ElInput v-model.trim="data.smtp.user" autocomplete="off" maxlength="254" /></ElFormItem>
        <ElFormItem label="SMTP 授权码"><ElInput v-model="password" autocomplete="new-password" type="password" show-password :placeholder="data.smtp.hasPassword?'已保存，留空保留原值':'授权码或应用专用密码'" maxlength="1024" /></ElFormItem>
        <ElButton type="primary" :icon="Check" native-type="submit" :loading="busy">保存 SMTP</ElButton>
        <ElButton v-if="data.smtp.source==='database'" type="danger" plain @click="smtp(true)">移除配置</ElButton>
      </ElForm>
    </ElTabPane>
    <ElTabPane name="log" label="投递记录">
      <div v-if="data" class="tools">待发送 {{ data.pending }} · 失败 {{ data.failed }}<small>最近 50 条</small><ElButton text :icon="RefreshRight" @click="load">刷新</ElButton></div>
      <ElTable :data="data?.items || []" empty-text="暂无邮件记录">
        <ElTableColumn label="时间" width="178"><template #default="{row}">{{ dateTime(row.created) }}</template></ElTableColumn>
        <ElTableColumn label="通知" min-width="145"><template #default="{row}">{{ row.event==='test'?'测试邮件':events[row.event] }}<small>{{ row.ticket }}</small></template></ElTableColumn>
        <ElTableColumn label="收件人" min-width="168" prop="recipient" />
        <ElTableColumn label="尝试次数" width="94" prop="attempts" />
        <ElTableColumn label="状态" width="152"><template #default="{row}">{{ statuses[row.status] }} <ElButton v-if="row.status==='failed' && row.event!=='test'" link type="primary" @click="mail({retry:row.id})">重试</ElButton></template></ElTableColumn>
      </ElTable>
    </ElTabPane>
    <ElTabPane v-if="context?.me.id===0" name="updates" label="系统更新">
      <Updates v-if="tab==='updates'" :refresh-id="refreshId" />
    </ElTabPane>
  </ElTabs>
</template>
<style scoped>.options {max-width:620px;padding-top:12px}.test-mail {margin-top:26px;border-top:1px solid var(--line);padding-top:22px}</style>
