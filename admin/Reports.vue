<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElAlert, ElDatePicker, ElProgress, ElSegmented, ElSkeleton, ElStatistic, ElTable, ElTableColumn } from 'element-plus'
import { api, errorMessage } from '../shared/browser.ts'
import { categories } from '../shared/tickets.ts'
import { reportDate, reportDayMs, reportMaxDays, type Report } from '../shared/desk.ts'

const props = defineProps<{ refreshId: number }>()
const CategoryColumn = ElTableColumn<Report['categories'][number]>
const range = ref(7)
const start = ref(reportDate(Date.now()-6*reportDayMs))
const end = ref(reportDate())
const query = computed(()=>range.value ? `days=${range.value}` : new URLSearchParams({from:start.value,to:end.value}).toString())
function future(date:Date) {
  return Date.UTC(date.getFullYear(),date.getMonth(),date.getDate()) > Date.parse(reportDate())
}
const data = ref<Report>()
const error = ref('')
const peak = computed(() => Math.max(1, ...data.value?.days.map(row => row.total) || []))
let seq = 0
watch([query, () => props.refreshId], async () => {
  const current = ++seq
  data.value = undefined
  error.value = ''
  try {
    const result = await api<Report>('desk/report?'+query.value)
    if (current === seq) { data.value = result; error.value = '' }
  } catch (e) {
    if (current === seq) error.value = e instanceof Error && e.message==='reportRange'
      ? `请选择有效的起止日期，最晚为今天，最多 ${reportMaxDays} 天。` : errorMessage(e)
  }
}, { immediate: true })
</script>

<template>
  <div class="page-title report-heading">
    <h1>数据报表</h1><div class="spacer" />
    <ElSegmented v-model="range" :options="[{ label: '自定义', value: 0 },{ label: '今天', value: 1 },{ label: '近 7 天', value: 7 },{ label: '近 30 天', value: 30 }]" />
  </div>
  <div v-if="!range" class="tools report-dates">
    <ElDatePicker v-model="start" type="date" aria-label="开始日期" placeholder="开始日期" value-format="YYYY-MM-DD" :clearable="false" :disabled-date="future" />
    <span class="muted">至</span>
    <ElDatePicker v-model="end" type="date" aria-label="结束日期" placeholder="结束日期" value-format="YYYY-MM-DD" :clearable="false" :disabled-date="future" />
  </div>
  <ElAlert v-if="error" :title="error" type="error" :closable="false" show-icon />
  <ElSkeleton v-else-if="!data" :rows="7" animated />
  <template v-else>
    <div class="metrics">
      <ElStatistic title="新建工单" :value="data.totals.total" />
      <ElStatistic title="其中已关闭" :value="data.totals.closed" />
      <ElStatistic title="平均首次响应（分钟）" :value="data.totals.avgMinutes" :formatter="n => data?.totals.answered ? String(n) : '暂无'" />
      <ElStatistic title="已回复工单首次响应达标率" :value="data.totals.onTime" :formatter="n => data?.totals.answered ? (100 * n / data.totals.answered).toFixed(1)+'%' : '暂无'" />
    </div>
    <div class="reports">
      <section>
        <h2>每日趋势 <small>按创建日期 · 北京时间</small></h2>
        <ElTable :data="data.days" max-height="490">
          <ElTableColumn label="日期" width="100" prop="day" />
          <ElTableColumn label="新建" min-width="62"><template #default="{ row }">
            <ElProgress :percentage="Math.round(row.total * 100 / peak)" :format="() => String(row.total)" />
          </template></ElTableColumn>
          <ElTableColumn label="已回复" prop="answered" width="62" />
          <ElTableColumn label="已关闭" prop="closed" width="62" />
        </ElTable>
      </section>
      <section>
        <h2>分类分布</h2>
        <ElTable :data="data.categories" empty-text="暂无工单">
          <CategoryColumn label="分类" min-width="78"><template #default="{ row }">{{ categories[row.category][0] }}</template></CategoryColumn>
          <ElTableColumn label="工单占比" min-width="96"><template #default="{ row }"><ElProgress :percentage="Math.round(row.total * 100 / data.totals.total)" color="var(--el-color-success)" /></template></ElTableColumn>
          <ElTableColumn label="新建" prop="total" width="48" />
          <ElTableColumn label="已关闭" prop="closed" width="62" />
        </ElTable>
      </section>
    </div>
    <section class="workload">
      <h2>客服工作量 <small>按操作日期</small></h2>
      <ElTable :data="data.agents" empty-text="暂无客服操作">
        <ElTableColumn label="客服" prop="operator" min-width="104" />
        <ElTableColumn label="回复次数" prop="replies" sortable min-width="90" />
        <ElTableColumn label="关闭次数" prop="closed" sortable min-width="90" />
      </ElTable>
    </section>
  </template>
</template>

<style scoped>
.report-heading { flex-wrap: wrap; }
.report-dates { display: grid; grid-template-columns: minmax(0,166px) auto minmax(0,166px); justify-content: end; }
.report-dates :deep(.el-date-editor) { width: 100%; }
.reports :deep(.cell) { padding-inline: 8px; }
@media (max-width: 450px) {
  .report-heading .el-segmented { width: 100%; }
  .report-dates { gap: 4px; }
  .report-dates :deep(.el-input__wrapper) { padding-inline: 5px; }
  .reports :deep(.cell), .workload :deep(.cell) { padding-inline: 4px; font-size: 12px; }
  .reports :deep(.el-progress__text) { min-width: 16px; margin-left: 4px; }
}
</style>
