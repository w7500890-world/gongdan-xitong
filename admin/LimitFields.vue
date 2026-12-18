<script setup lang="ts">
import { ElInputNumber, ElFormItem } from 'element-plus'
import { limitFields, type Limits } from '../shared/governance.ts'
const limits=defineModel<Limits>({required:true})
</script>
<template>
  <div class="limit-grid">
    <ElFormItem v-for="(field,k) in limitFields" :key="k" :label="field.title">
      <ElInputNumber :model-value="limits[k]" :aria-label="field.title" :min="0" :max="field.max" :precision="0" controls-position="right" @update:model-value="v=>limits={...limits,[k]:v??0}" /> {{ field.unit }}
    </ElFormItem>
  </div>
  <p class="muted">0 表示不限。每日额度按北京时间零点重置，关闭工单不返还当日额度。</p>
</template>
<style scoped>
.limit-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,195px),1fr));column-gap:16px}
.el-input-number {width:152px;margin-right:8px}
p {font-size:13px;margin-bottom:24px}
</style>
