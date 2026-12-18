<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { ElAlert, ElButton, ElDescriptions, ElDescriptionsItem, ElMessageBox, ElTag } from 'element-plus'
import { Download, Refresh } from '@element-plus/icons-vue'
import { api, dateTime, errorMessage } from '../shared/browser.ts'
import { inProgress, repository, stages, type UpdateState } from '../shared/updates.ts'
import { notify } from '../shared/feedback.ts'

const props=defineProps<{refreshId:number}>()
const state=ref<UpdateState>(), error=ref(''), busy=ref(false)
const active=computed(()=>state.value && inProgress(state.value.phase))
const failed=computed(()=>['failed','expired','rolledBack','recovery','changed'].includes(state.value?.phase || ''))
let timer=0, generation=0, disposed=false
async function load() {
  const seq=++generation
  clearTimeout(timer)
  try {
    const next=await api<UpdateState>('desk/update')
    if (seq!==generation) return
    if (active.value && !inProgress(next.phase)) {
      const tone=['current','installed'].includes(next.phase)?'success':next.phase==='ready'?'info':
        ['failed','recovery','rolledBack'].includes(next.phase)?'error':'warning'
      notify(stages[next.phase],tone)
    }
    state.value=next
    error.value=''
  } catch(e) { if(seq===generation) error.value=errorMessage(e) }
  if (seq===generation) timer=window.setTimeout(load,active.value?2500:15000)
}
async function request(install=false) {
  if (!state.value?.online || active.value || busy.value) return
  busy.value=true
  const target=state.value.latest
  try {
    const body=install?{action:'install',target,password:(await ElMessageBox.prompt(
      `将安装 ${target.slice(0,12)}。服务可能短暂中断，请输入管理密码确认。`,'确认更新',{
        inputType:'password',inputPlaceholder:'管理密码',inputValidator:value=>!!value || '请输入管理密码',
        confirmButtonText:'确认更新',cancelButtonText:'取消',closeOnClickModal:false,
      })).value}:{action:'check'}
    if (disposed) return
    state.value=await api<UpdateState>('desk/update',JSON.stringify(body))
    if (disposed) return
    notify(install?'更新任务已提交':'正在检查更新','info')
  } catch(e) { if(!disposed && e instanceof Error && e.message!=='auth') notify(errorMessage(e)) }
  finally { busy.value=false; if (!disposed) void load() }
}
watch(()=>props.refreshId,load,{immediate:true})
onUnmounted(()=>{ disposed=true; generation++; clearTimeout(timer) })
</script>
<template>
  <div class="updates">
    <ElAlert v-if="error" :title="error" type="error" show-icon :closable="false" />
    <template v-if="state">
      <ElDescriptions :column="1" border label-width="100px">
        <ElDescriptionsItem label="更新来源">{{ repository.split('/').slice(-2).join('/').replace('.git','') }} · main</ElDescriptionsItem>
        <ElDescriptionsItem label="运行版本"><code :title="state.current">{{ state.current.slice(0,12) || '未标记' }}</code></ElDescriptionsItem>
        <ElDescriptionsItem label="远端版本"><code :title="state.latest">{{ state.latest.slice(0,12) || '未获取' }}</code></ElDescriptionsItem>
        <ElDescriptionsItem label="任务状态"><ElTag :type="failed?'danger':active?'warning':'info'">{{ stages[state.phase] }}</ElTag> {{ state.at ? dateTime(state.at) : '' }}</ElDescriptionsItem>
      </ElDescriptions>
      <ElAlert v-if="!state.online && !active" title="宿主机更新服务未连接" show-icon type="warning" :closable="false" />
      <div class="tools">
        <ElButton :icon="Refresh" :loading="active && ['checking','fetching'].includes(state.phase)" :disabled="busy || active || !state.online" @click="request()">检查更新</ElButton>
        <ElButton type="primary" :icon="Download" :disabled="busy || !state.online || state.phase!=='ready'" @click="request(true)">立即更新</ElButton>
      </div>
    </template>
  </div>
</template>
<style scoped>
.updates {display:grid;gap:16px;grid-template-columns:minmax(0,1fr);max-width:680px;overflow-wrap:anywhere;padding-block:12px}
</style>
