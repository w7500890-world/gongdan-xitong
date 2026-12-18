import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../server/store.ts'
import { customerSession } from '../server/auth.ts'

test('session revocation survives restart, is scoped by account and session, and stores no bearer token',t=>{
  const dir = mkdtempSync(join(tmpdir(),'ticket-session-'))
  t.after(()=>{for (const name of readdirSync(dir)) unlinkSync(join(dir,name)); rmdirSync(dir)})
  const path = join(dir,'tickets.sqlite')
  const now = Math.floor(Date.now()/1000)
  const token = (sid:string,exp:number)=>'header.'+Buffer.from(JSON.stringify({sid,exp})).toString('base64url')+'.test'
  const first = new Store(path)
  try {
    const pending = customerSession(first.db,token('one',now+30),1)
    pending.check()
    customerSession(first.db,token('one',now+60),1).revoke()
    assert.throws(()=>pending.check(),/auth/)
    assert.equal(first.db.prepare('SELECT length(fingerprint) n FROM customer_logouts').get()?.n,32)
  } finally { first.db.close() }
  const restarted = new Store(path)
  try {
    assert.throws(()=>customerSession(restarted.db,token('one',now+30),1).check(),/auth/)
    assert.throws(()=>customerSession(restarted.db,token('two',now-1),1).check(),/auth/)
    customerSession(restarted.db,token('two',now+60),1).check()
    customerSession(restarted.db,token('one',now+60),2).check()
  } finally { restarted.db.close() }
})

test('online backup round-trips WAL messages and attachments, refuses invalid or occupied destinations', t => {
  const dir = () => {
    const path = mkdtempSync(join(tmpdir(),'ticket-snapshot-'))
    t.after(() => { for (const name of readdirSync(path)) unlinkSync(join(path,name)); rmdirSync(path) })
    return path
  }
  const src = dir(), dst = dir()
  function run(mode: string, path: string, input?: Buffer) {
    return spawnSync(process.execPath, ['server/maintenance.ts',mode], { env:{...process.env,DATA_DIR:path},input })
  }
  const user = { id:1, name:'A', role:'client', email:'' } as const
  const db = new Store(join(src,'tickets.sqlite'))
  const id = db.create(user,{ category:'api',priority:'normal',title:'Test',text:'request',files:[{name:'a.log',bytes:Buffer.from('sample')}] })
  const snapshot = run('backup',src)
  db.db.close()
  assert.equal(snapshot.status,0,snapshot.stderr.toString())
  assert.notEqual(run('restore',dst,Buffer.from('bad file')).status,0)
  assert.deepEqual(readdirSync(dst),[])
  const restored = run('restore',dst,snapshot.stdout)
  assert.equal(restored.status,0,restored.stderr.toString())
  assert.notEqual(run('restore',dst,snapshot.stdout).status,0)
  const copy = new Store(join(dst,'tickets.sqlite'))
  try {
    const m = copy.detail(user,id).messages[0]
    assert.equal(m.text,'request')
    assert.equal(Buffer.from(copy.file(user,id,m.files[0].id).bytes).toString(),'sample')
  } finally { copy.db.close() }
})
