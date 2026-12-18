import { readFileSync } from 'node:fs'
import { unifiedServer } from '../server/http.ts'
import { Store } from '../server/store.ts'
import { AdminAuth, support } from '../server/auth.ts'
import type { Actor } from '../shared/tickets.ts'

const now = Date.now()
const ago = (minutes: number) => now - minutes * 60000
const user: Actor = { id: 1001, role: 'client', name: '林晨', email: 'lin@example.com' }
const other: Actor = { id: 1002, role: 'client', name: '周远', email: 'zhou@example.com' }

async function seed(store: Store) {
  const invoice = await store.create(user, { category: 'billing', title: '如何查看历史充值记录？', priority: 'low',
    text: '请问可以在哪里查看上个月的充值记录？', files: [] }, ago(8200))
  await store.change(support, invoice, 'reply', { text: '您好，请在充值页面打开「充值记录」，选择需要的日期范围。', files: [] }, ago(8193))
  await store.change(user, invoice, 'close', undefined, ago(8191))
  const key = await store.create(user, { category: 'account', title: '更换 API 密钥后提示认证失败', priority: 'normal',
    text: '更换密钥之后旧项目一直返回 401，请问还需要修改什么设置？', files: [] }, ago(4530))
  await store.change(support, key, 'reply', { text: '请检查项目的环境变量，更新密钥后重启服务，再尝试一次。', files: [] }, ago(4525))
  await store.change(user, key, 'reply', { text: '重启后可以了，谢谢！', files: [] }, ago(4520))
  await store.change(user, key, 'close', undefined, ago(4519))
  const plan = await store.create(user, { category: 'subscription', title: '订阅套餐到期后可以续费吗？', priority: 'normal',
    text: '我的订阅下周到期，提前续费会影响剩余时长吗？', files: [] }, ago(1390))
  await store.change(support, plan, 'reply', { text: '您好，同一套餐续费时，新的有效期从原到期时间开始计算。', files: [] }, ago(1380))
  await store.create(other, { category: 'api', title: '流式响应偶尔中断', priority: 'high',
    text: '今天上午的流式请求偶尔中断，麻烦帮忙排查。', files: [] }, ago(39))
  const current = await store.create(user, { category: 'api', title: '如何提高 API 请求的并发上限？', priority: 'normal',
    text: '批量调用模型时偶尔会返回 429，请问当前账号最多支持多少并发？', files: [] }, ago(18))
  await store.change(support, current, 'reply', {
    text: '您好，并发上限与当前使用的分组有关。\n麻烦提供一下调用的模型名称和请求日志，我们帮您核实具体原因。', files: [] }, ago(12))
  await store.change(user, current, 'reply', { text: '使用的是 gpt-4.1，请求日志已附上，辛苦看一下。',
    files: [{ name: 'request.log', bytes: Buffer.from(`${new Date(ago(20)).toISOString()} model=gpt-4.1 status=429`) }] }, ago(3))
}

export async function previewClient(store: Store,admin:AdminAuth) {
  if (!(await store.list(support)).total) await seed(store)
  return unifiedServer(store, {
    async verify() { return user },
  },admin,'',true)
}

if (import.meta.main) {
  if (process.env.LOCAL_TICKET_PREVIEW !== '1') throw new Error('Use compose.preview.yaml for local preview only')
  const {testStore}=await import('../tests/database.ts')
  const store=await testStore()
  const server = await previewClient(store,new AdminAuth(readFileSync(process.env.ADMIN_PASSWORD_FILE!,'utf8').trim(),'qa_owner','admin'))
  server.listen(8080, '0.0.0.0', () => console.log('Local preview client listening on 8080'))
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => server.close(() => store.db.close()))
  }
}
