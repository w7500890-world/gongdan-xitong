export const repository = 'https://github.com/w7500890-world/gongdan-xitong.git'
export const revision = /^[a-f0-9]{40}$/
export const stages = {
  idle:'尚未检查', checking:'等待检查', fetching:'正在拉取版本信息', ready:'有可用更新', current:'已是最新版本',
  queued:'等待安装', building:'正在构建并执行安全检查', backup:'正在备份工单数据库', switching:'正在切换服务',
  installed:'更新成功', failed:'更新失败，请检查宿主机日志', rolledBack:'新版本未通过健康检查，已切回旧镜像',
  recovery:'自动回滚失败，请立即人工检查', expired:'任务超时，请检查服务后重试', changed:'远端版本已变化，请重新检查',
} as const
export type Stage = keyof typeof stages
export const inProgress = (phase:Stage) => ['checking','fetching','queued','building','backup','switching'].includes(phase)
export interface UpdateState { phase:Stage; current:string; latest:string; version:string; at:number; online:boolean }
