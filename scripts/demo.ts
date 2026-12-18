import { mkdirSync } from 'node:fs'
import { Store } from '../server/store.ts'
import { AdminAuth } from '../server/auth.ts'
import { previewClient } from './preview-client.ts'
import { localPassword } from './preview-password.ts'

const port = Number(process.argv[2] || 8797)
if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('请指定有效端口')
mkdirSync('.data', { recursive: true, mode: 0o700 })
const admin = new AdminAuth(process.env.DEMO_ADMIN_PASSWORD ?? localPassword(`.data/admin-${port}.password`))
const store = new Store(`.data/demo-${port}.sqlite`)
previewClient(store,admin).listen(port,'127.0.0.1',()=>console.log(`Demo http://127.0.0.1:${port}/tickets/`))
