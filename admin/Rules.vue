<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElAlert, ElButton, ElCheckbox, ElCheckboxGroup, ElDatePicker, ElDialog, ElForm, ElFormItem, ElInput,
  ElPagination, ElSwitch, ElTable, ElTableColumn as Column, ElTabs, ElTabPane, ElTag } from 'element-plus'
import { notify } from '../shared/feedback.ts'
import { Check, Edit, Plus, RefreshLeft, Search, Unlock } from '@element-plus/icons-vue'
import { actions, defaultLimits, limitFields, type Rule, type RuleType, type Rules, type Restriction } from '../shared/governance.ts'
import { api, dateTime, errorMessage } from '../shared/browser.ts'
import { PAGE_SIZE } from '../shared/tickets.ts'
import { confirmAction, fail, save } from './state.ts'
import LimitFields from './LimitFields.vue'

const props=defineProps<{refreshId:number}>()
const ElTableColumn=Column<Rule>
const tabs={ defaults:'全局额度', quota:'用户专属额度', user:'用户黑名单', ip:'IP 黑名单' } as const
const tab=ref<RuleType|'defaults'>('defaults')
const result=ref<Rules>()
const keyword=ref(''), page=ref(1), error=ref(''), busy=ref(false), dialog=ref(false)
const dirty=ref(false), limits=ref({...defaultLimits})
const service=ref({enabled:true,allowCreate:true})
const revision=ref(0)
const subject=computed(()=>tab.value==='ip'?'IP 地址':'Sub2API 用户 ID')
const quota=computed(()=>tab.value==='quota')
const blank=()=>({target:'',kind:tab.value,restrictions:(tab.value==='quota'?[]:['create']) as Restriction[],limits:{...limits.value},expires:null as null|number,
  reason:'',id:undefined as number|undefined, revision:undefined as number|undefined})
const form=ref(blank())
let seq=0
async function load(n=1) {
  const id=++seq
  page.value=n
  const params=new URLSearchParams({kind:tab.value==='defaults'?'quota':tab.value,q:keyword.value,page:String(n)})
  try {
    const data=await api<Rules>('desk/rules?'+params)
    if (id!==seq) return
    if (n>1 && !data.items.length) return void load(n-1)
    result.value=data
    if (!dirty.value) loadDefaults(data)
    error.value=''
  } catch(e) { if (id===seq) error.value=errorMessage(e) }
}
watch(tab,()=>{keyword.value=''; result.value=undefined; void load()})
watch(()=>props.refreshId,()=>load(page.value),{immediate:true})
function edit(row?:Rule) {
  form.value=row?{...row,restrictions:[...row.restrictions],limits:{...(row.limits||limits.value)}}:blank()
  dialog.value=true
}
async function removeRule(row:Rule) {
  const title = quota.value ? '恢复全局额度' : '解除限制'
  const message = quota.value ? `将 ${row.target} 的额度恢复为全局设置？` : `立即解除对 ${row.target} 的限制？`
  if (await confirmAction(title,message,true)) await submit({...row,remove:true})
}
function loadDefaults(data:Rules) {
  limits.value={...data.defaults}
  service.value={...data.service}
  revision.value=data.revision
}
async function saveDefaults() {
  if (busy.value || !result.value || !dirty.value) return
  if (result.value.service.enabled && !service.value.enabled && !await confirmAction('全局停用工单服务',
    '所有用户将无法查看、回复或新建工单。后台仍可处理历史工单，已有数据不会删除。',true,'确认停用')) {
    service.value.enabled=true
    dirty.value=service.value.allowCreate!==result.value.service.allowCreate ||
      (Object.keys(limitFields) as (keyof typeof limitFields)[]).some(k=>limits.value[k]!==result.value!.defaults[k])
    return
  }
  await submit({kind:'defaults',limits:limits.value,service:service.value,revision:revision.value})
}
async function submit(data:object) {
  if (busy.value) return
  busy.value=true
  try {
    await save('rules',data)
    if (tab.value==='defaults') dirty.value=false
    dialog.value=false
    notify('设置已生效','success')
    await load(page.value)
  } catch(e) { fail(e) } finally { busy.value=false }
}
function reset() {
  if (!result.value) return
  dirty.value=false
  loadDefaults(result.value)
  void load()
}
</script>

<template>
  <div class="page-title"><h1>额度与黑名单</h1></div>
  <ElTabs v-model="tab" class="rule-tabs"><ElTabPane v-for="(v,k) in tabs" :key="k" :label="v" :name="k" /></ElTabs>
  <ElAlert v-if="error" type="error" :title="error" show-icon :closable="false"><ElButton link @click="load()">重试</ElButton></ElAlert>
  <ElForm v-if="tab==='defaults'" class="limits-default" label-position="top" :disabled="busy || !result" @submit.prevent>
    <h2>每位用户的工单额度</h2>
    <div class="service-switches">
      <ElSwitch v-model="service.enabled" aria-label="工单服务启用" inactive-text="全局停用" active-text="工单服务启用" @change="dirty=true" />
      <ElSwitch v-model="service.allowCreate" aria-label="允许新建工单" active-text="允许新建工单" :disabled="!service.enabled" @change="dirty=true" />
    </div>
    <ElAlert v-if="!service.enabled || !service.allowCreate" class="service-alert" :type="service.enabled?'warning':'error'" show-icon :closable="false"
      :title="service.enabled?'暂停新建，用户仍可查看和回复已有工单。':'全局停用，所有用户均无法访问工单。后台不受影响。'" />
    <LimitFields v-model="limits" @update:model-value="dirty=true" />
    <div class="tools"><ElButton type="primary" :icon="Check" :loading="busy" :disabled="!dirty" @click="saveDefaults">保存额度</ElButton>
      <ElButton :icon="RefreshLeft" :disabled="!dirty" @click="reset">放弃更改</ElButton></div>
  </ElForm>
  <template v-else>
    <div class="tools">
      <ElInput v-model="keyword" class="search" clearable maxlength="120" :prefix-icon="Search" :placeholder="'搜索'+subject+'或原因'" @keydown.enter="load()" @clear="load()" />
      <ElButton @click="load()">查询</ElButton><div class="spacer" />
      <ElButton :disabled="!result" :icon="Plus" type="primary" @click="edit()">{{ quota?'新增专属额度':'加入黑名单' }}</ElButton>
    </div>
    <ElTable :data="result?.items || []" empty-text="暂无匹配规则">
      <ElTableColumn :label="subject" prop="target" min-width="150" />
      <ElTableColumn :label="quota?'专属额度':'限制操作'" min-width="170"><template #default="{row}">
        <template v-if="row.limits"><small v-for="(field,k) in limitFields" :key="k">{{ field.title }}：{{ row.limits[k] || '不限' }}</small></template>
        <ElTag v-for="k in row.restrictions" :key="k" type="warning" class="rule-tag">禁止{{ actions[k] }}</ElTag>
      </template></ElTableColumn>
      <ElTableColumn label="有效期至" min-width="160"><template #default="{row}">{{ row.expires?dateTime(row.expires):'永久' }}<small v-if="row.expires && row.expires<=(result?.now || 0)">已过期</small></template></ElTableColumn>
      <ElTableColumn label="原因 / 操作人" min-width="180"><template #default="{row}">{{ row.reason }}<small>{{ row.operator }} · {{ dateTime(row.updated) }}</small></template></ElTableColumn>
      <ElTableColumn label="操作" width="151" fixed="right"><template #default="{row}">
        <ElButton link type="primary" :icon="Edit" @click="edit(row)">编辑</ElButton>
        <ElButton link type="danger" :disabled="busy" :icon="Unlock" @click="removeRule(row)">{{ quota?'恢复':'解禁' }}</ElButton>
      </template></ElTableColumn>
    </ElTable>
    <ElPagination v-model:current-page="page" class="pager" :total="result?.total || 0" :page-size="PAGE_SIZE" :pager-count="5" layout="total, prev, pager, next" @current-change="load" />
  </template>
  <ElDialog v-model="dialog" :title="(form.id?'编辑':'新增')+tabs[tab]" width="min(510px,94vw)" align-center :close-on-click-modal="false">
    <ElForm label-position="top" :disabled="busy" @submit.prevent="submit(form)">
      <ElFormItem :label="subject" required><ElInput v-model.trim="form.target" :disabled="!!form.id" maxlength="48" :placeholder="tab==='ip'?'IPv4 或 IPv6':'数字 ID'" /></ElFormItem>
      <LimitFields v-if="quota" v-model="form.limits" />
      <ElFormItem v-else label="禁止操作" required><ElCheckboxGroup v-model="form.restrictions"><ElCheckbox v-for="(name,k) in actions" :key="k" :value="k">{{ name }}</ElCheckbox></ElCheckboxGroup></ElFormItem>
      <ElFormItem v-if="quota"><ElSwitch :model-value="!form.restrictions.includes('create')" active-text="允许该用户新建工单" aria-label="允许该用户新建工单" @change="v=>form.restrictions=v?[]:['create']" />
        <small v-if="!result?.service.enabled || !result.service.allowCreate">全局限制生效中</small></ElFormItem>
      <ElFormItem label="到期时间"><ElDatePicker :model-value="form.expires" type="datetime" value-format="x" placeholder="永久有效" clearable @update:model-value="(v:unknown)=>form.expires=v?Number(v):null" /></ElFormItem>
      <ElFormItem label="内部原因" required><ElInput v-model="form.reason" type="textarea" maxlength="200" show-word-limit :rows="3" /></ElFormItem>
    </ElForm>
    <template #footer><ElButton @click="dialog=false">取消</ElButton><ElButton type="primary" :loading="busy" :disabled="!form.target || !form.reason.trim() || (!quota && !form.restrictions.length)" @click="submit(form)">保存规则</ElButton></template>
  </ElDialog>
</template>

<style scoped>
.limits-default {max-width:660px;padding-top:10px}
.limits-default h2 {margin-bottom:12px}
.service-switches {display:flex;gap:6px 28px;flex-wrap:wrap;margin-bottom:16px}
.service-alert {margin-bottom:16px}
.rule-tag {margin:2px 4px 2px 0}
</style>
