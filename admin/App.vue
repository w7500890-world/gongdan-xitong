<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { ElConfigProvider, ElContainer, ElHeader, ElAside, ElMain, ElMenu, ElMenuItem, ElMenuItemGroup, ElIcon,
  ElButton, ElAvatar, ElTooltip, ElAlert, ElSkeleton, ElBreadcrumb, ElBreadcrumbItem, ElSwitch, ElMessageBox } from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import { Tickets, Timer, ChatLineSquare, Headset, Guide, User, List, Setting, SwitchButton, Histogram,
  Star, Sunny, Moon, Refresh, Fold, Expand, Avatar, Lock, Bell, BellFilled, Tools } from '@element-plus/icons-vue'
import { useNotices } from '../shared/notifications.ts'
import { clearFeedback, notify } from '../shared/feedback.ts'
import { levels, type Context } from '../shared/desk.ts'
import { api, authorized, embedded, restoreDesk, verifying, signOut, errorMessage } from '../shared/browser.ts'
import { context, counts, fail, manager } from './state.ts'
import Login from './Login.vue'

const Queue = defineAsyncComponent(() => import('./Queue.vue'))
const Management = defineAsyncComponent(() => import('./Management.vue'))
const Reports = defineAsyncComponent(() => import('./Reports.vue'))
const Rules = defineAsyncComponent(() => import('./Rules.vue'))
const Settings = defineAsyncComponent(() => import('./Settings.vue'))
const notices = useNotices(computed(()=>context.value?.me.id),true)
const queues = [
  { id: 'all', title: '全部工单', icon: Tickets }, { id: 'mine', title: '分派给我', icon: User },
  { id: 'unassigned', title: '待分派', icon: Guide }, { id: 'overdue', title: '已超时', icon: Timer },
  { id: 'watching', title: '我的关注', icon: Star },
] as const
const tools = [
  { id: 'report', title: '数据报表', icon: Histogram },
  { id: 'snippets', title: '快捷回复', icon: ChatLineSquare }, { id: 'categories', title: '工单分类', icon: List },
  { id: 'team', title: '团队与权限', icon: Avatar }, { id: 'policy', title: '服务策略', icon: Setting },
  { id:'rules', title:'额度与黑名单',icon:Lock },
  { id: 'audit', title: '操作日志', icon: List }, {id:'settings',title:'系统设置',icon:Tools},
]
const allowed = computed(() => tools.filter(x => manager.value || x.id === 'report' || x.id === 'snippets'))
const page = ref('all')
const current = computed(() => [...queues,...allowed.value].find(x => x.id === page.value))
const inQueue = computed(() => queues.some(q => q.id === page.value))
const dark = ref(document.documentElement.classList.contains('dark'))
const narrow = matchMedia('(max-width: 900px)')
const collapsed = ref(narrow.matches)
const overlay = ref(narrow.matches)
const refreshId = ref(0)
const auto = ref(true)
const error = ref('')
let generation = 0
let timer = 0

async function load() {
  const seq = ++generation
  try {
    const data = await api<Context>('desk/context')
    if (seq !== generation || !authorized.value) return
    context.value = data
    error.value = ''
  } catch (e) { if (seq === generation) error.value = errorMessage(e) }
}
function navigate(id: string) {
  page.value = id
  if (overlay.value) collapsed.value = true
  if (!inQueue.value) void load()
}
function resize() { overlay.value = collapsed.value = narrow.matches }
function refresh() { refreshId.value++; void load() }
const exiting = ref(false)
async function logout() {
  if (exiting.value) return
  exiting.value = true
  try {
    await signOut()
  } catch (e) { if (authorized.value) fail(e) }
  finally { exiting.value = false }
}
function poll() {
  if (!authorized.value || document.hidden) return
  if (auto.value && inQueue.value) refreshId.value++
  else void api('desk/session').catch(() => {})
}
void restoreDesk()
watch(authorized, value => {
  if (value) void load()
  else {
    const expired = context.value && !exiting.value
    generation++; context.value = undefined; counts.value = undefined; page.value = 'all'
    ElMessageBox.close()
    clearFeedback()
    if (expired) notify('登录已失效，请重新登录。','warning')
  }
}, { immediate: true })
watch(dark, enabled => document.documentElement.classList.toggle('dark',enabled))
onMounted(() => {
  timer = window.setInterval(poll,12000)
  narrow.addEventListener('change',resize)
  document.addEventListener('visibilitychange',poll)
})
onUnmounted(() => {
  clearInterval(timer)
  narrow.removeEventListener('change',resize)
  document.removeEventListener('visibilitychange',poll)
})
</script>

<template>
  <ElConfigProvider :locale="zhCn">
    <ElSkeleton v-if="verifying" animated :rows="8" />
    <Login v-else-if="!authorized" />
    <ElContainer v-else-if="context" class="console">
      <div v-if="overlay && !collapsed" class="veil" @click="collapsed=true"></div>
      <ElAside v-show="!collapsed" width="206px">
        <div class="brand"><ElIcon :size="24"><Headset /></ElIcon>工单系统</div>
        <ElMenu :default-active="page" @select="navigate">
          <ElMenuItemGroup title="工单中心">
            <ElMenuItem v-for="q in queues" :key="q.id" :index="q.id">
              <ElIcon><component :is="q.icon" /></ElIcon>{{ q.title }}
              <span v-if="counts" class="menu-count" :class="{ danger: q.id === 'overdue' && counts.overdue }">{{ counts[q.id] }}</span>
            </ElMenuItem>
          </ElMenuItemGroup>
          <ElMenuItemGroup title="运营管理">
            <ElMenuItem v-for="tool in allowed" :key="tool.id" :index="tool.id">
              <ElIcon><component :is="tool.icon" /></ElIcon>{{ tool.title }}
            </ElMenuItem>
          </ElMenuItemGroup>
        </ElMenu>
        <div class="profile"><ElAvatar :size="35" :icon="User" /><div>{{ context.me.name }}<small>{{ levels[context.me.level] }} · {{ context.me.login }}</small></div></div>
      </ElAside>
      <ElContainer direction="vertical">
        <ElHeader class="topbar">
          <ElButton text :icon="collapsed ? Expand : Fold" aria-label="切换菜单" title="切换菜单" @click="collapsed=!collapsed" />
          <ElBreadcrumb separator="/"><ElBreadcrumbItem>客服工作台</ElBreadcrumbItem><ElBreadcrumbItem>{{ current?.title }}</ElBreadcrumbItem></ElBreadcrumb>
          <div class="spacer" />
          <ElSwitch v-if="inQueue" v-model="auto" active-text="自动刷新" size="small" class="auto" />
          <ElTooltip content="刷新数据"><ElButton text :icon="Refresh" aria-label="刷新数据" @click="refresh" /></ElTooltip>
          <ElTooltip :content="notices.label.value"><ElButton text :icon="notices.enabled.value ? BellFilled : Bell" :type="notices.enabled.value?'primary':'danger'" :disabled="!notices.available.value || notices.busy.value" :aria-label="notices.label.value" :aria-pressed="notices.enabled.value" @click="notices.toggle" /></ElTooltip>
          <ElTooltip v-if="!embedded" content="切换主题"><ElButton text :icon="dark ? Sunny : Moon" aria-label="切换主题" @click="dark=!dark" /></ElTooltip>
          <ElButton text :icon="SwitchButton" aria-label="退出登录" :loading="exiting" @click="logout"><span class="exit-text">退出登录</span></ElButton>
        </ElHeader>
        <ElMain>
          <ElAlert v-if="error" type="error" :title="error" :closable="false" show-icon />
          <Queue v-if="inQueue" :view="page" :title="current?.title || ''" :refresh-id="refreshId" @changed="load" />
          <Reports v-else-if="page === 'report'" :refresh-id="refreshId" />
          <Rules v-else-if="manager && page==='rules'" :refresh-id="refreshId" />
          <Settings v-else-if="manager && page==='settings'" :refresh-id="refreshId" />
          <Management v-else :key="page" :page="page" :title="current?.title || ''" :refresh-id="refreshId" @changed="load" />
        </ElMain>
      </ElContainer>
    </ElContainer>
    <ElAlert v-else-if="error" type="error" :title="error" show-icon :closable="false"><ElButton @click="load">重试</ElButton></ElAlert>
    <ElSkeleton v-else animated :rows="8" />
  </ElConfigProvider>
</template>
