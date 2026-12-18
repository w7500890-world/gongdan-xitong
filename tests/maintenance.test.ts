import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, unlinkSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../server/store.ts'
import { importSQLite } from '../server/migrate.ts'
import { customerSession, support } from '../server/auth.ts'
import { isolated,testStore } from './database.ts'

test('upgrading existing quotas preserves values and revision; service switches survive restarts',async t=>{
  const db=await isolated()
  t.after(()=>db.close())
  const limits={active:7,daily:55,interval:30,replies:10}
  await db.exec('CREATE TABLE quota_defaults (id BIGINT PRIMARY KEY, value TEXT NOT NULL, revision BIGINT NOT NULL)')
  await db.prepare('INSERT INTO quota_defaults VALUES(1,?,12)').run(JSON.stringify(limits))
  const open=()=>Store.open(db,'qa_owner','a'.repeat(64))
  const first=await open()
  const initial=await first.governance.list(support,new URLSearchParams())
  assert.deepEqual(initial.defaults,limits)
  assert.equal(initial.revision,12)
  assert.deepEqual(initial.service,{enabled:true,allowCreate:true})
  const client={id:1,name:'User',role:'client',email:''} as const
  const ticket={category:'api',priority:'normal',title:'test',text:'hello',files:[]} as const
  const create=()=>first.create(client,{...ticket,files:[]})
  const id=await create()
  const service={enabled:false,allowCreate:false}
  await first.configure(support,'rules',{kind:'defaults',limits,revision:12,service},null)
  const restarted=await open()
  const current=await restarted.governance.list(support,new URLSearchParams())
  assert.deepEqual(current.defaults,limits)
  assert.equal(current.revision,13)
  assert.deepEqual(current.service,service)
  await assert.rejects(create,/serviceDisabled/)
  await assert.rejects(()=>first.preference(client,id,{pinned:true}),/serviceDisabled/)
  await assert.rejects(()=>first.change(client,id,'close'),/serviceDisabled/)
  await assert.rejects(()=>restarted.list(client),/serviceDisabled/)
  assert.equal((await restarted.detail(support,id)).status,'open')
  await restarted.configure(support,'rules',{kind:'defaults',limits,revision:13,service:{...service,enabled:true}},null)
  await assert.rejects(create,/newTicketsDisabled/)
  assert.equal((await first.list(client)).total,1)
})

test('session revocation survives a reopen, scoped by account and session and stores no bearer token',async t=>{
  const first=await testStore()
  t.after(()=>first.db.close())
  const now=Math.floor(Date.now()/1000)
  const token=(sid:string,exp:number)=>'header.'+Buffer.from(JSON.stringify({sid,exp})).toString('base64url')+'.test'
  const pending=customerSession(first.db,token('one',now+30),1)
  await pending.check()
  await customerSession(first.db,token('one',now+60),1).revoke()
  await assert.rejects(()=>pending.check(),/auth/)
  assert.equal((await first.db.prepare('SELECT length(fingerprint) n FROM customer_logouts').get())?.n,32)
  const restarted=await Store.open(first.db,'qa_owner','a'.repeat(64))
  await assert.rejects(()=>customerSession(restarted.db,token('one',now+30),1).check(),/auth/)
  assert.throws(()=>customerSession(restarted.db,token('two',now-1),1),/auth/)
  await customerSession(restarted.db,token('two',now+60),1).check()
  await customerSession(restarted.db,token('one',now+60),2).check()
})

test('offline SQLite import rolls back on missing tables, preserves IDs and bytes and runs only once',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'ticket-import-')),file=join(dir,'legacy.sqlite')
  t.after(()=>{unlinkSync(file);rmdirSync(dir)})
  const legacy=new DatabaseSync(file)
  legacy.exec(`CREATE TABLE staff(id INTEGER,login TEXT,name TEXT,hash TEXT,level TEXT,enabled INTEGER);
    INSERT INTO staff VALUES(0,'admin','管理员','','manager',1);
    CREATE TABLE tickets(id TEXT,userId INTEGER,name TEXT,email TEXT,title TEXT,category TEXT,priority TEXT,status TEXT,createdAt INTEGER,updatedAt INTEGER);
    INSERT INTO tickets VALUES('20260101-ABCDEF',1,'Customer','','Test','api','normal','open',1,1);
    CREATE TABLE messages(id INTEGER,ticket TEXT,role TEXT,action TEXT,text TEXT,createdAt INTEGER);
    INSERT INTO messages VALUES(34,'20260101-ABCDEF','client','reply','saved',1);
    CREATE TABLE files(id INTEGER,message INTEGER,name TEXT,bytes BLOB);
    INSERT INTO files VALUES(7,34,'test.log',X'00AABBFF');`)
  legacy.close()
  const db=await isolated()
  t.after(()=>db.close())
  const load=()=>Store.open(db,'random_owner','a'.repeat(64),()=>importSQLite(db,file))
  await assert.rejects(load,/旧表结构/)
  const more=new DatabaseSync(file)
  for(const table of ['customer_flags','ops','watches','notes','audit','snippets','policy','quota_defaults','access_rules','ticket_origin','customer_logouts','notify_config','notices','mail_jobs','overdue_sent'])more.exec(`CREATE TABLE ${table}(id INTEGER)`)
  more.close()
  const store=await load()
  const id='20260101-ABCDEF'
  assert.equal(Buffer.from((await store.file(support,id,7)).bytes).toString('hex'),'00aabbff')
  await store.change(support,id,'reply',{text:'ok',files:[]})
  const reopened=await load()
  assert.deepEqual((await reopened.detail(support,id)).messages.map(m=>m.id),[34,35])
  assert.equal((await reopened.ops.context(support)).me.login,'random_owner')
})
