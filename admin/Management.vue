<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { notify } from '../shared/feedback.ts'
import { ElAlert, ElButton, ElDialog, ElForm, ElFormItem, ElInput, ElInputNumber, ElOption, ElPagination,
  ElSelect, ElSwitch, ElTable, ElTableColumn, ElTag, ElRadioGroup, ElRadioButton } from 'element-plus'
import { Check, Delete, Edit, Plus, RefreshLeft, Search } from '@element-plus/icons-vue'
import { api, dateTime, errorMessage } from '../shared/browser.ts'
import { levels, type Audit, type Member, type Policy, type Snippet, type TicketCategory } from '../shared/desk.ts'
import { PAGE_SIZE, priorities } from '../shared/tickets.ts'
import { activeCategories, confirmAction, context, fail, manager, operators, save } from './state.ts'

const props = defineProps<{ page: string; title: string; refreshId: number }>()
const MemberColumn = ElTableColumn<Member>
const SnippetColumn = ElTableColumn<Snippet>
const CategoryColumn = ElTableColumn<TicketCategory>
const emit = defineEmits<{ changed: [] }>()
const query = ref('')
const pageNo = ref(1)
const audit = ref<{ total: number; items: Audit[] }>({ total: 0, items: [] })
const dialog = ref(false)
const busy = ref(false)
const error = ref('')
const policy = ref<Policy>()
const dirty = ref(false)
const member = ref<Omit<Member,'id'|'load'> & { id?: number; password: string }>({ name: '', login: '', level: 'agent', enabled: 1, password: '' })
const snippet = ref<Omit<Snippet,'id'> & { id?: number }>({ title: '', body: '' })
const category = ref<Omit<TicketCategory,'enabled'>>({ key: '', zh: '', en: '' })
const categoryStatus = ref(1)
const editing = ref(false)
const team = computed(() => props.page === 'team')
const categoryRows = computed(() => context.value?.categories.filter(item => item.enabled === categoryStatus.value &&
  (item.zh+' '+item.en+' '+item.key).toLowerCase().includes(keyword.value)))
const subject = computed(() => team.value ? '成员' : props.page === 'categories' ? '工单分类' : '快捷回复')
const keyword = computed(() => query.value.trim().toLowerCase())
const members = computed(() => context.value?.members.filter(m => (m.login+' '+m.name).toLowerCase().includes(keyword.value)))
const snippets = computed(() => context.value?.snippets.filter(s => (s.title+' '+s.body).toLowerCase().includes(keyword.value)))
let seq = 0
async function logs(page = 1) {
  if (props.page !== 'audit') return
  pageNo.value = page
  const current = ++seq
  try {
    const data = await api<typeof audit.value>(`desk/audit?q=${encodeURIComponent(query.value)}&page=${page}`)
    if (current === seq) { audit.value = data; error.value = '' }
  } catch (e) { if (current === seq) error.value = errorMessage(e) }
}
watch(() => props.refreshId, () => logs(pageNo.value), { immediate: true })
watch(() => context.value?.policy, value => {
  if (value && !dirty.value) policy.value = { minutes: { ...value.minutes }, routes: { ...value.routes } }
}, { immediate: true })
function edit(row?: Member | TicketCategory | Snippet) {
  editing.value = !!row
  if (team.value) member.value = row && 'login' in row ? { ...row, password: '' } : { name: '', login: '', level: 'agent', enabled: 1, password: '' }
  else if (props.page === 'categories') category.value = row && 'key' in row ? { key: row.key, zh: row.zh, en: row.en } : { key: '', zh: '', en: '' }
  else snippet.value = row && 'title' in row ? { ...row } : { title: '', body: '' }
  dialog.value = true
}
async function removeSnippet(row: Snippet) {
  if (await confirmAction('删除快捷回复',`确定删除「${row.title}」？`,true)) await submit('snippet',{ id: row.id, remove: true })
}
async function changeCategoryStatus(row: TicketCategory) {
  const remove = !!row.enabled
  const action = remove ? '删除' : '恢复'
  const effect = remove ? '历史工单仍会保留该分类记录。' : '用户将可再次选择此分类。'
  if (await confirmAction(action+'工单分类',`确定${action}「${row.zh}」？${effect}`,remove,'确认'+action)) {
    await submit('category',{ key: row.key, action: remove ? 'remove' : 'restore' })
  }
}
function saveCategory() {
  const { key, zh, en } = category.value
  if (!/^[a-z][a-z0-9_-]{1,31}$/.test(key.trim()) || !zh.trim() || !en.trim()) {
    return notify('标识需为 2 至 32 位小写字母、数字、下划线或短横线，以字母开头，并填写中英文名称','warning')
  }
  return submit('category', { ...category.value, action: editing.value ? 'edit' : 'create' })
}
async function submit(path: string, data: unknown) {
  if (busy.value) return
  if (path === 'member') {
    const { id, password, name, login } = member.value
    if (!member.value.level) return notify('请选择角色','warning')
    if (!name.trim() || !/^[\w.@-]{2,48}$/.test(login.trim()) || login.trim().toLowerCase() === 'admin') return notify('请输入显示名称及有效的登录账号','warning')
    if ((!id || password) && password.trim().length < 16) return notify('密码至少需要 16 位','warning')
  }
  busy.value = true
  try {
    await save(path,data)
    if (path === 'category' && dialog.value) { categoryStatus.value = 1; query.value = '' }
    dirty.value = dialog.value = false
    emit('changed')
    notify('已保存','success')
  } catch (e) { fail(e) } finally { busy.value = false }
}
</script>

<template>
  <div class="page-title">
    <h1>{{ title }}</h1><div class="spacer" />
    <ElButton v-if="manager && (team || page === 'snippets' || page === 'categories')" type="primary" :icon="Plus" @click="edit()">新增{{ subject }}</ElButton>
    <ElButton v-if="page === 'policy'" type="primary" :icon="Check" :disabled="!dirty" :loading="busy" @click="submit('policy',policy)">保存策略</ElButton>
  </div>
  <div v-if="page !== 'policy'" class="tools">
    <ElRadioGroup v-if="page === 'categories'" v-model="categoryStatus" aria-label="分类状态">
      <ElRadioButton :value="1">启用中</ElRadioButton><ElRadioButton :value="0">已删除</ElRadioButton>
    </ElRadioGroup>
    <ElInput v-model="query" class="search" :prefix-icon="Search" clearable maxlength="120" :placeholder="team ? '搜索账号、姓名' : page==='audit' ? '搜索操作人、事件、对象或详情' : page==='categories' ? '搜索分类名称或标识' : '搜索标题、回复内容'" @keydown.enter="logs()" @clear="logs()" />
    <ElButton v-if="page === 'audit'" type="primary" @click="logs()">查询</ElButton>
  </div>
  <ElAlert v-if="error" :title="error" type="error" show-icon :closable="false" />
  <ElTable v-if="team" :data="members" empty-text="没有匹配的成员">
    <ElTableColumn label="成员" min-width="170" show-overflow-tooltip><template #default="{ row }">{{ row.name }}<small>{{ row.login }}</small></template></ElTableColumn>
    <MemberColumn label="角色" min-width="110"><template #default="{ row }">{{ row.level ? levels[row.level] : '待分配' }}</template></MemberColumn>
    <ElTableColumn label="未关闭工单" prop="load" min-width="118" sortable />
    <ElTableColumn label="账号状态" min-width="98"><template #default="{ row }"><ElTag :type="row.enabled ? 'success' : 'info'">{{ row.enabled ? '启用' : '停用' }}</ElTag></template></ElTableColumn>
    <MemberColumn label="操作" width="110" fixed="right"><template #default="{ row }">
      <ElButton v-if="row.id && row.id !== context?.me.id" link type="primary" :icon="Edit" @click="edit(row)">编辑</ElButton>
      <span v-else class="muted">{{ row.id === context?.me.id ? '当前账号' : '系统账号' }}</span>
    </template></MemberColumn>
  </ElTable>
  <ElTable v-else-if="page === 'categories'" :data="categoryRows" row-key="key" empty-text="暂无匹配的分类">
    <ElTableColumn label="中文名称" prop="zh" min-width="150" />
    <ElTableColumn label="英文名称" prop="en" min-width="150" />
    <ElTableColumn label="标识" prop="key" min-width="150" />
    <CategoryColumn label="操作" width="154" fixed="right"><template #default="{ row }">
      <ElButton v-if="row.enabled" link type="primary" :icon="Edit" :disabled="busy" @click="edit(row)">编辑</ElButton>
      <ElButton link :type="row.enabled ? 'danger' : 'primary'" :icon="row.enabled ? Delete : RefreshLeft" :disabled="busy" @click="changeCategoryStatus(row)">{{ row.enabled ? '删除' : '恢复' }}</ElButton>
    </template></CategoryColumn>
  </ElTable>
  <ElTable v-else-if="page === 'snippets'" :data="snippets" empty-text="暂无快捷回复">
    <ElTableColumn label="标题" prop="title" min-width="136" />
    <ElTableColumn label="回复内容" prop="body" min-width="250" />
    <SnippetColumn v-if="manager" label="操作" width="154" fixed="right"><template #default="{ row }">
      <ElButton link type="primary" :icon="Edit" @click="edit(row)">编辑</ElButton>
      <ElButton link type="danger" :icon="Delete" :disabled="busy" @click="removeSnippet(row)">删除</ElButton>
    </template></SnippetColumn>
  </ElTable>
  <ElForm v-else-if="page === 'policy' && policy" class="policy" label-position="left" label-width="106px" :disabled="busy">
    <section>
      <h2>响应时限</h2>
      <ElFormItem v-for="(v,k) in priorities" :key="k" :label="v[0]">
        <ElInputNumber v-model="policy.minutes[k]" :min="1" :max="43200" :precision="0" controls-position="right" @change="dirty=true" /> 分钟
      </ElFormItem>
    </section>
    <section>
      <h2>新工单自动分派</h2>
      <ElFormItem v-for="item in activeCategories" :key="item.key" :label="item.zh">
        <ElSelect v-model="policy.routes[item.key]" placeholder="待分派" clearable filterable @change="dirty=true">
          <ElOption v-for="m in operators" :key="m.id" :value="m.id" :label="m.name+' · '+m.login" />
        </ElSelect>
      </ElFormItem>
    </section>
  </ElForm>
  <template v-else-if="page==='audit'">
    <ElTable :data="audit.items" empty-text="暂无匹配记录">
      <ElTableColumn label="时间" width="180"><template #default="{ row }">{{ dateTime(row.time) }}</template></ElTableColumn>
      <ElTableColumn label="操作人" prop="operator" min-width="135" />
      <ElTableColumn label="事件" prop="event" min-width="132" />
      <ElTableColumn label="对象" prop="target" min-width="172" />
      <ElTableColumn label="详情" prop="detail" min-width="190" />
    </ElTable>
    <ElPagination class="pager" v-model:current-page="pageNo" :total="audit.total" :page-size="PAGE_SIZE" :pager-count="5" layout="total, prev, pager, next" @current-change="logs" />
  </template>
  <ElDialog v-model="dialog" :title="(editing ? '编辑' : '新增')+subject" width="min(480px, 94vw)" align-center :close-on-click-modal="false" @closed="member.password=''">
    <ElForm v-if="team" label-position="top" @submit.prevent="submit('member',member)">
      <ElFormItem label="登录账号" required><ElInput v-model="member.login" maxlength="48" :disabled="!!member.id" placeholder="2 至 48 位字母、数字或 _ . @ -" autocomplete="off" /></ElFormItem>
      <ElFormItem label="显示名称" required><ElInput v-model="member.name" maxlength="40" /></ElFormItem>
      <ElFormItem label="角色"><ElSelect v-model="member.level"><ElOption v-for="(v,k) in levels" :key="k" :label="v" :value="k" /></ElSelect></ElFormItem>
      <ElFormItem :label="member.id ? '重置密码' : '初始密码'" :required="!member.id"><ElInput v-model="member.password" type="password" autocomplete="new-password" maxlength="128" show-password :placeholder="member.id ? '留空则不修改' : '至少 16 位'" /></ElFormItem>
      <ElFormItem label="启用账号"><ElSwitch v-model="member.enabled" :active-value="1" :inactive-value="0" /></ElFormItem>
    </ElForm>
    <ElForm v-else-if="page === 'categories'" label-position="top" @submit.prevent="saveCategory">
      <ElFormItem label="分类标识" required><ElInput v-model="category.key" maxlength="32" :disabled="editing" placeholder="例如 product_issue" autocomplete="off" /></ElFormItem>
      <ElFormItem label="中文名称" required><ElInput v-model="category.zh" maxlength="40" /></ElFormItem>
      <ElFormItem label="英文名称" required><ElInput v-model="category.en" maxlength="40" /></ElFormItem>
    </ElForm>
    <ElForm v-else label-position="top" @submit.prevent="submit('snippet',snippet)">
      <ElFormItem label="标题" required><ElInput v-model="snippet.title" maxlength="60" /></ElFormItem>
      <ElFormItem label="回复内容" required><ElInput v-model="snippet.body" type="textarea" :rows="6" maxlength="4000" show-word-limit /></ElFormItem>
    </ElForm>
    <template #footer>
      <ElButton @click="dialog=false">取消</ElButton>
      <ElButton type="primary" :loading="busy" @click="team ? submit('member',member) : page === 'categories' ? saveCategory() : submit('snippet',snippet)">保存</ElButton>
    </template>
  </ElDialog>
</template>
