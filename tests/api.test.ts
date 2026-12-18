import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeJwt, SignJWT } from 'jose'
import { scryptSync } from 'node:crypto'
import { fixture } from './fixture.ts'
import type { Conversation } from '../shared/tickets.ts'
import type { Context, DeskDetail, DeskPage, Report } from '../shared/desk.ts'
import { testStore } from './database.ts'
import { Operations } from '../server/operations.ts'
import { advanceUpdate, claimUpdate, queueUpdate, updateStatus } from '../server/updates.ts'
import { deskPath } from '../server/entry.ts'
import { AdminAuth, passwordHash, support } from '../server/auth.ts'
import { report } from '../server/reports.ts'
import { makeServer } from '../server/http.ts'
import { redact, sensitive } from '../shared/privacy.ts'
import { normalizeIP, sourceIP } from '../server/auth.ts'
import { defaultLimits } from '../shared/governance.ts'
import type { IncomingMessage } from 'node:http'

function send(host: string, route: string, key: string, body?: string | FormData, headers: Record<string,string> = {}) {
  return fetch(`${host}/api/${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    body, headers: { 'x-ticket-request': '1', authorization: `Bearer ${key}`, ...headers },
  })
}

async function login(host: string, password: string, name = 'qa_owner') {
  const response = await send(host,'login','',password,{ 'x-ticket-login': name })
  assert.equal(response.status, 200)
  return (await response.json()).key as string
}
function form(title = '调用 429', file = false) {
  const data = new FormData()
  data.set('title', title)
  data.set('text', '请检查我的请求')
  data.set('category', 'api')
  data.set('priority', 'normal')
  data.set('user_id', '2')
  if (file) data.append('files', new Blob(['hello world']), '请求.log')
  return data
}

test('updates reject non-owner access, cross-origin requests, untrusted arguments and unnecessary password fields',async t=>{
  const f=await fixture(true)
  t.after(f.close)
  const key=await login(f.adminURL,f.password)
  const route='desk/update'
  const origin=new URL(f.adminURL).origin
  const post=(body:object,from=origin)=>send(f.adminURL,route,key,JSON.stringify(body),{origin:from})
  assert.equal((await send(f.adminURL,route,'')).status,401)
  assert.equal((await send(f.clientURL,route,'alice')).status,403)
  assert.equal((await post({action:'check'},'https://third-party.example')).status,403)
  assert.equal((await post({action:'check',repo:'other'})).status,400)
  assert.equal((await post({action:'install',target:'a'.repeat(40),password:'incorrect'})).status,400)
  assert.equal((await post({action:'install',target:'a'.repeat(40)})).status,409)
  assert.equal((await send(f.adminURL,route,key)).status,200)
  const account={login:'other-manager',level:'manager',enabled:1,name:'管理员乙',password:'temporary-test-password'}
  assert.equal((await send(f.adminURL,'desk/member',key,JSON.stringify(account))).status,200)
  assert.equal((await send(f.adminURL,route,await login(f.adminURL,account.password,account.login))).status,403)
})
test('ticket categories can be added, used by clients, and retired without losing history', async t => {
  const store = await testStore()
  t.after(() => store.db.close())
  await store.ops.saveCategory(support, { key: 'product_issue', zh: '产品问题', en: 'Product issues' })
  assert.equal((await store.ops.categoryMap()).product_issue?.[0], '产品问题')
  const id = await store.create({ role: 'client', id: 1, name: 'User', email: '' },
    { title: 'custom', category: 'product_issue', priority: 'normal', text: 'test', files: [] })
  await store.ops.saveCategory(support, { key: 'product_issue', remove: true })
  assert.equal((await store.ops.categoryMap(false)).product_issue?.[1], 'Product issues')
  await assert.rejects(() => store.create({ role: 'client', id: 1, name: 'User', email: '' },
    { title: 'custom', category: 'product_issue', priority: 'normal', text: 'test', files: [] }), /invalid/)
  assert.equal((await store.detail(support, id)).category, 'product_issue')
})
test('category management guards permissions, routing, historical labels, duplicate IDs and the last active category', async t => {
  const f = await fixture(true)
  t.after(f.close)
  const key = await login(f.adminURL,f.password)
  const save = (data:object, token = key) => send(f.adminURL,'desk/category',token,JSON.stringify(data))
  const context = async ():Promise<Context> => (await send(f.adminURL,'desk/context',key)).json()
  const category = {key:'product_issue',zh:'产品问题',en:'Product issues',action:'create'}
  const remove = {key:category.key,action:'remove'}
  const staff = {login:'ticket_agent',level:'agent',name:'客服',enabled:1,password:'temporary-test-password'}
  assert.equal((await send(f.adminURL,'desk/member',key,JSON.stringify(staff))).status,200)
  const agent = await login(f.adminURL,staff.password,staff.login)
  assert.equal((await save(category,agent)).status,403)
  assert.equal((await save(category)).status,200)
  assert.equal((await save({...category,zh:'不能覆盖'})).status,409)
  const policy = (await context()).policy
  assert.equal((await send(f.adminURL,'desk/policy',key,JSON.stringify({...policy,routes:{product_issue:0}}))).status,200)
  assert.equal((await (await save(remove)).json()).error,'categoryInUse')
  assert.equal((await send(f.adminURL,'desk/policy',key,JSON.stringify(policy))).status,200)
  const data = form()
  data.set('category',category.key)
  const ticket:Conversation = await (await send(f.clientURL,'tickets','alice',data)).json()
  assert.ok(ticket.id)
  assert.equal((await save(remove,agent)).status,403)
  assert.equal((await save(remove)).status,200)
  assert.equal((await save({...category,action:'edit'})).status,409)
  const page = await (await send(f.clientURL,'tickets?q='+encodeURIComponent('产品问题'),'alice')).json()
  assert.equal(page.items[0].id,ticket.id)
  assert.equal(page.categories.product_issue,undefined)
  assert.deepEqual(page.retiredCategories.product_issue,['产品问题','Product issues'])
  assert.equal((await (await send(f.clientURL,'tickets','bob')).json()).retiredCategories.product_issue,undefined)
  const change = (value:string) => send(f.adminURL,'desk/batch',key,JSON.stringify({action:'category',value,tickets:[{id:ticket.id,version:ticket.version}]}))
  assert.equal((await change('product_issue')).status,400)
  assert.equal((await change('api')).status,200)
  assert.equal((await save({key:category.key,action:'restore'})).status,200)
  for (const item of (await context()).categories) {
    if (item.key !== category.key) assert.equal((await save({key:item.key,remove:true})).status,200)
  }
  assert.equal((await (await save(remove)).json()).error,'lastCategory')
})
test('update tasks require a fresh reviewed SHA, can only be claimed once and enforce ordering',async t=>{
  const s=await testStore()
  t.after(()=>s.db.close())
  const target='b'.repeat(40)
  const check=()=>queueUpdate(s.ops,support,'check',undefined,true)
  const install=(sha=target)=>queueUpdate(s.ops,support,'install',sha,true)
  await assert.rejects(()=>queueUpdate(s.ops,support,'check',undefined,false),/updateOffline/)
  await check()
  await assert.rejects(check,/updateBusy/)
  const first=(await claimUpdate(s.db))!
  assert.equal(await claimUpdate(s.db),null)
  await assert.rejects(()=>advanceUpdate(s.db,first.job,'installed',target))
  await advanceUpdate(s.db,first.job,'ready',target)
  await assert.rejects(()=>install('c'.repeat(40)),/updateStale/)
  await s.db.exec('UPDATE app_update SET at=0')
  await assert.rejects(()=>install(),/updateStale/)
  await check()
  await advanceUpdate(s.db,(await claimUpdate(s.db))!.job,'ready',target)
  await install()
  const job=(await claimUpdate(s.db))!.job
  await assert.rejects(()=>advanceUpdate(s.db,first.job,'failed',''))
  await advanceUpdate(s.db,job,'backup',target)
  await advanceUpdate(s.db,job,'switching',target)
  await advanceUpdate(s.db,job,'rolledBack',target)
  assert.equal((await updateStatus(s.db)).phase,'rolledBack')
  await assert.rejects(()=>install(),/updateStale/)
})

test('report ranges use inclusive Beijing calendar days for tickets and operator activity',async t=>{
  const store = await testStore()
  t.after(()=>store.db.close())
  const start=Date.parse('2024-02-29T00:00:00+08:00')
  const end=Date.parse('2024-03-01T00:00:00+08:00')
  const view=(query:string)=>report(store.db,new URLSearchParams(query),end+60000)
  for (const [i,time] of [start-1,start,end-1,end].entries()) {
    const id=await store.create({role:'client',id:i+1,name:'User',email:''},{title:'test',category:'api',priority:'normal',text:'test',files:[]},time)
    await store.change(support,id,'reply',{text:'ok',files:[]},time)
  }
  const today=await view('days=1')
  assert.equal(today.days.length,1)
  assert.equal(today.days[0].day,'2024-03-01')
  assert.equal(today.totals.total,1)
  const custom=await view('from=2024-02-29&to=2024-02-29')
  assert.equal(custom.totals.total,2)
  assert.equal(custom.agents[0].replies,2)
  assert.equal(custom.categories[0].total,2)
  assert.deepEqual((await view('from=2024-02-27&to=2024-02-29')).days.map(d=>d.total),[2,1,0])
  for(const q of ['days=0','from=2024-02-29','from=2024-02-30&to=2024-03-01','from=2024-03-01&to=2024-02-29',
    'from=2024-03-01&to=2024-03-02','from=2022-01-01&to=2024-01-01']) await assert.rejects(()=>view(q),/reportRange/)
})

test('remembered admin JWT requires its own cookie and survives customer logout until explicitly revoked',async t=>{
  const f=await fixture(true)
  t.after(f.close)
  const a=f.adminURL
  const same={'sec-fetch-site':'same-origin'}
  const request={...same,'x-ticket-remember':'1','x-ticket-login':'qa_owner'}
  const login=await send(a,'login','',f.password,request)
  assert.equal(login.status,200)
  const {key}=await login.json()
  const header=login.headers.get('set-cookie')!
  assert.match(header,/^ticket_desk=[a-f0-9]{64}; Max-Age=2592000; HttpOnly; SameSite=Strict/)
  const standalone={...same,cookie:header.split(';')[0]}
  assert.equal((await send(a,'desk/context',key)).status,401)
  assert.equal((await send(a,'desk/context','',undefined,standalone)).status,401)
  assert.equal((await send(a,'restore','','',{...standalone,'sec-fetch-site':'cross-site'})).status,403)
  const restore=async (headers:Record<string,string>)=>(await (await send(a,'restore','','',headers)).json()).key
  assert.equal(decodeJwt(key).kind,'device')
  assert.equal(decodeJwt(key).aud,'tickets-admin')
  assert.equal((await send(a,'desk/context',key,undefined,{cookie:'ticket_desk='+'a'.repeat(64)})).status,401)
  assert.equal((await send(f.clientURL,'logout','alice','')).status,200)
  const renewed=await restore(standalone)
  assert.notEqual(renewed,key)
  assert.equal(decodeJwt(renewed).exp,decodeJwt(key).exp)
  assert.equal((await send(a,'desk/context',renewed,undefined,standalone)).status,200)
  assert.equal(f.verifications(),1)
  const out=await send(a,'logout',key,'',standalone)
  assert.match(out.headers.get('set-cookie')!,/Max-Age=0/)
  assert.equal(await restore(standalone),'')
  assert.equal((await send(a,'desk/context',key,undefined,standalone)).status,401)
  assert.equal((await send(a,'desk/context',renewed,undefined,standalone)).status,401)
})

test('both admin entry points ignore missing, changed and invalid host credentials without calling the host',async t=>{
  const f=await fixture(true)
  t.after(f.close)
  const a=f.adminURL
  const same={'sec-fetch-site':'same-origin'}
  const frame={...same,'x-ticket-embedded':'1'}
  const restore=async (headers:Record<string,string>)=>(await (await send(a,'restore','','',headers)).json()).key
  for (const [from,to] of [[same,frame],[frame,same]]) {
    const login=await send(a,'login','',f.password,{...from,'x-ticket-remember':'1','x-ticket-login':'qa_owner'})
    assert.equal(login.status,200)
    const cookie=login.headers.get('set-cookie')!.split(';')[0]
    assert.match(cookie,/^ticket_desk=/)
    const {key}=await login.json()
    assert.equal(decodeJwt(await restore({...to,cookie})).sub,'0')
    assert.equal(await restore({...to,cookie:cookie.replace('ticket_desk','ticket_menu')}),'')
    const renewed={...to,cookie,'x-ticket-host-token':'alice-renewed'}
    const proof=await restore(renewed)
    assert.ok(proof && proof!==key)
    assert.equal((await send(a,'desk/context',proof,undefined,renewed)).status,200)
    for (const host of ['','bob','expired','disabled']) {
      const other={...to,cookie,'x-ticket-host-token':host}
      assert.equal(decodeJwt(await restore(other)).aud,'tickets-admin')
      assert.equal((await send(a,'desk/context',key,undefined,other)).status,200)
      assert.equal((await send(a,'desk/context',host,undefined,other)).status,401)
    }
    assert.equal((await send(a,'restore','','',{...renewed,origin:'null'})).status,403)
    assert.equal((await send(a,'logout',proof,'',renewed)).status,200)
    assert.equal(await restore({...from,cookie}),'')
  }
  assert.equal(f.verifications(),0)
})

test('admin session rejects tampering, wrong JWT context, expired or revoked grants and permission changes',async t=>{
  const store=await testStore();t.after(()=>store.db.close())
  const db=store.db,password='test-admin-password',auth=new AdminAuth(password,'qa_owner','admin')
  const key=await auth.login(password,'local','qa_owner',db)
  const claims=decodeJwt(key)
  assert.equal(claims.kind,'session')
  assert.equal(claims.iss,'tickets')
  const secret=scryptSync(password,JSON.stringify(['tickets-admin-jwt-v1','qa_owner',auth.path]),32)
  for(const changes of [{iss:'docs'},{aud:'docs-admin'},{sub:'1'},{rev:3},{kind:'reader'},{exp:1},{exp:undefined}]){
    const invalid=await new SignJWT({...claims,...changes}).setProtectedHeader({alg:'HS256',typ:'JWT'}).sign(secret)
    await assert.rejects(()=>auth.verify(invalid,db),/auth/)
  }
  await assert.rejects(()=>auth.verify(key.slice(0,-8)+'abcdefgh',db),/auth/)
  assert.equal((await auth.verify(key,db)).id,0)
  await auth.logout(key)
  await assert.rejects(()=>auth.verify(key,db),/auth/)
  await db.prepare("INSERT INTO staff(login,name,level,enabled,hash) VALUES('staff_1','Staff','manager',1,?)").run(await passwordHash(password))
  const staff=()=>auth.login(password,'local','staff_1',db)
  const session=await staff(),saved=await auth.remember(await staff(),db)
  await db.exec("UPDATE staff SET level='agent',revision=revision+1 WHERE login='staff_1'")
  await assert.rejects(()=>auth.verify(session,db),/auth/)
  await assert.rejects(()=>auth.restore(saved.cookie,db),/auth/)
  await assert.rejects(()=>auth.verify(saved.key,db,saved.cookie),/auth/)
})

test('device recovery survives service restarts but not expiry, staff edits, retired roles or password rotation',async t=>{
  const store=await testStore()
  t.after(()=>store.db.close())
  const db=store.db, password='test-admin-password'
  const auth=new AdminAuth(password,'qa_owner','admin')
  const restored=new AdminAuth(password,'qa_owner','admin')
  const save=async()=>auth.remember(await auth.login(password,'local','qa_owner',db),db)
  const first=await save()
  const proof=await restored.restore(first.cookie,db)
  assert.equal((await restored.verify(proof,db,first.cookie)).id,0)
  assert.equal(decodeJwt(proof).exp,decodeJwt(first.key).exp)
  await assert.rejects(()=>new AdminAuth(password+'1','qa_owner','admin').restore(first.cookie,db),/auth/)
  await db.exec('UPDATE desk_devices SET expires=0')
  await assert.rejects(()=>restored.verify(first.key,db,first.cookie),/auth/)
  const second=await save()
  await assert.rejects(()=>new AdminAuth(password,'qa_owner','other').restore(second.cookie,db),/auth/)
  await db.exec("INSERT INTO staff(login,name,level,enabled,hash) VALUES('former','Test','viewer',1,'')")
  const former=(await store.ops.context(support)).members.find(m=>m.login==='former')!
  assert.equal(former.enabled,0)
  assert.equal(former.level,'')
  await assert.rejects(()=>store.ops.assignee(former.id))
})

test('only the configured route and owner are valid',async t=>{
  const f=await fixture(true,'admin-qa-test')
  t.after(f.close)
  for(const slug of ['bad/path','../foo','%2f','api','assets',''])assert.throws(()=>deskPath(slug))
  assert.equal((await fetch(f.clientURL+'/admin/')).status,404)
  assert.equal((await send(f.adminURL,'login','',f.password,{'x-ticket-login':'admin'})).status,401)
  const key=await login(f.adminURL,f.password)
  assert.equal((await send(f.adminURL,'desk/context',key)).status,200)
})

test('customer HTML rejects direct and cross-site navigations even with a copied menu URL',async t=>{
  const f=await fixture(true)
  t.after(f.close)
  const query='?ui_mode=embedded&token=alice&user_id=1&src_url=https://example.test/custom/test'
  for(const suffix of ['', '/', query, '/'+query]){
    for(const [dest,site] of [['document','none'],['document','same-origin'],['iframe','cross-site'],['iframe','same-site'],['empty','same-origin']]) {
      const denied=await fetch(f.clientURL+suffix,{redirect:'manual',headers:{'sec-fetch-dest':dest,'sec-fetch-site':site}})
      assert.equal(denied.status,403)
      assert.equal(denied.headers.get('cache-control'),'no-store')
      assert.equal(denied.headers.get('location'),null)
      assert.doesNotMatch(await denied.text(),/alice|<script/)
    }
  }
  assert.equal((await fetch(f.clientURL+'/')).status,403)
  const frame=await fetch(f.clientURL+'/',{headers:{'sec-fetch-dest':'iframe','sec-fetch-site':'same-origin'}})
  assert.equal(frame.status,200)
  assert.match(await frame.text(),/data-menu-only="true"/)
  assert.equal((await fetch(f.clientURL+'/healthz')).status,200)
  assert.equal(f.verifications(),0)
})

test('only same-origin iframe navigations may frame the unified desk, and the route cannot be changed', async t=>{
  const f = await fixture(true)
  t.after(f.close)
  const menu = '?ui_mode=embedded&token=alice&src_url=private&theme=dark'
  const frame = { 'sec-fetch-dest':'iframe', 'sec-fetch-site':'same-origin' }
  const redirect = await fetch(f.adminURL+menu,{headers:frame,redirect:'manual'})
  assert.equal(redirect.status,307)
  assert.equal(redirect.headers.get('location'),'./admin/?ui_mode=embedded&theme=dark')
  const checkFrame = (res:Response, allowed:boolean) => {
    assert.equal(res.headers.get('x-frame-options'),allowed ? 'SAMEORIGIN' : 'DENY')
    assert.ok(res.headers.get('content-security-policy')?.includes(`frame-ancestors '${allowed ? 'self' : 'none'}';`))
    assert.equal(res.headers.get('cache-control'),'no-store')
  }
  const page = f.adminURL + '/'+menu
  for (const site of ['none','same-site','cross-site']) {
    checkFrame(await fetch(page,{headers:{...frame,'sec-fetch-site':site}}),false)
  }
  checkFrame(await fetch(page),false)
  checkFrame(await fetch(page,{headers:{...frame,'sec-fetch-dest':'document'}}),false)
  checkFrame(await fetch(page,{headers:frame}),true)
  const denied = await send(f.adminURL,'desk/context','alice',undefined,frame)
  assert.equal(denied.status,401)
  checkFrame(denied,false)
  const key = await login(f.adminURL,f.password)
  const move = await send(f.adminURL,'desk/entry',key,JSON.stringify({current:'/tickets/admin/',slug:'ops'}))
  assert.equal(move.status,404)
  assert.equal((await fetch(f.clientURL+'/ops/')).status,404)
})

test('one origin: menu session verifies upstream before serving any cached user data and entry editing is disabled',async t=>{
  const f=await fixture(true)
  t.after(f.close)
  const a=f.adminURL,c=f.clientURL
  const bare=await fetch(a,{redirect:'manual'})
  assert.equal(bare.status,307)
  assert.equal(new URL(bare.headers.get('location')!,a).href,c+'/admin/')
  assert.equal((await fetch(c+'/desk/')).status,404)
  assert.equal((await send(a,'desk/context','')).status,401)
  assert.equal((await send(c,'session','')).status,401)
  assert.equal((await send(c,'session','disabled')).status,401)
  assert.deepEqual(await (await send(c,'session','alice')).json(),{id:1})
  const first=await send(c,'tickets','alice')
  const previous=f.verifications()
  f.revoked.add('alice')
  assert.equal((await send(c,'tickets','alice',undefined,{'if-none-match':first.headers.get('etag')!})).status,401)
  assert.equal(f.verifications(),previous+1)
  assert.equal((await send(a,'desk/context','bob')).status,401)
  const key=await login(a,f.password)
  assert.equal((await send(c,'tickets',key)).status,401)
  assert.equal((await send(a,'desk/entry',key)).status,404)
  assert.equal((await send(a,'desk/context',key)).status,200)
  assert.equal((await send(c,'session','bob')).status,200)
})

test('session fails closed for invalid identities and unavailable upstream; every ticket route revalidates',async t=>{
  const f = await fixture(true)
  t.after(f.close)
  const c = f.clientURL
  assert.equal((await fetch(c + '/api/session?token=alice&user_id=1')).status,401)
  assert.equal(f.verifications(),0)
  for (const [token, status] of Object.entries({expired:401,disabled:401,incomplete:401,'bad-id':401,other:502,offline:502,rate:429,redirect:502})) {
    const response = await send(c,'session',token)
    assert.equal(response.status,status,token)
    assert.equal(response.headers.get('cache-control'),'no-store')
    assert.deepEqual(Object.keys(await response.json()),['error'])
  }
  const mismatch = await send(c,'session','alice',undefined,{'x-ticket-expected-user':'2'})
  assert.equal(mismatch.status,401)
  assert.deepEqual(await mismatch.json(),{error:'accountMismatch'})
  const ticket = await (await send(c,'tickets','alice',form('attachment',true))).json()
  const p = `tickets/${ticket.id}`
  f.revoked.add('alice')
  for (const url of ['tickets',p,`${p}/files/${ticket.messages[0].files[0].id}`,'notices']) {
    const n = f.verifications()
    assert.equal((await send(c,url,'alice')).status,401,url)
    assert.equal(f.verifications(),n+1)
  }
  for (const url of ['tickets',`${p}/reply`,`${p}/close`,`${p}/reopen`,`${p}/preferences`]) {
    assert.equal((await send(c,url,'alice',form())).status,401,url)
  }
})

test('logout blocks the old customer credential even when Sub2API still accepts it',async t=>{
  const f = await fixture(true)
  t.after(f.close)
  const c = f.clientURL
  const etag = (await send(c,'tickets','alice')).headers.get('etag')!
  assert.equal((await send(c,'logout','invalid','')).status,401)
  assert.equal((await send(c,'session','alice')).status,200)
  assert.equal((await send(c,'logout','alice','')).status,200)
  assert.equal((await send(c,'session','alice')).status,401)
  assert.equal((await send(c,'tickets','alice',undefined,{'if-none-match':etag})).status,401)
  assert.equal((await send(c,'tickets','alice',form())).status,401)
  assert.equal((await send(c,'session','bob')).status,200)
})

test('global shutdown blocks all customer routes; pausing creation keeps existing conversations usable',async t=>{
  const f=await fixture(true); t.after(f.close)
  const a=f.adminURL,c=f.clientURL,origin=new URL(a).origin,key=await login(a,f.password)
  const edit=(data:object,token=key,from=origin)=>send(a,'desk/rules',token,JSON.stringify(data),{origin:from})
  const state=async()=>(await send(a,'desk/rules?kind=quota',key)).json()
  const config=(revision:number,enabled:boolean,allowCreate:boolean)=>({kind:'defaults',limits:defaultLimits,revision,service:{enabled,allowCreate}})
  const create=(who='alice')=>send(c,'tickets',who,form('test',true))
  assert.deepEqual((await state()).service,{enabled:true,allowCreate:true})
  const actor={login:'agent1',level:'agent',enabled:1,name:'客服',password:'temporary-test-password'}
  assert.equal((await send(a,'desk/member',key,JSON.stringify(actor))).status,200)
  const agent=await login(a,actor.password,actor.login)
  assert.equal((await send(a,'desk/rules',agent)).status,403)
  assert.equal((await edit(config(1,false,false),agent)).status,403)
  assert.equal((await edit(config(1,false,false),key,'https://other.invalid')).status,403)
  assert.equal((await edit({...config(1,false,false),service:{enabled:0,allowCreate:true}})).status,400)
  const ticket=await (await create()).json(),p='tickets/'+ticket.id
  const rule={kind:'quota',target:'1',expires:null,reason:'test',limits:defaultLimits,restrictions:[]}
  assert.equal((await edit(rule)).status,200)
  const etag=(await send(c,'tickets','alice')).headers.get('etag')!
  assert.equal((await edit(config(1,true,false))).status,200)
  const list=await send(c,'tickets','alice',undefined,{'if-none-match':etag})
  assert.equal(list.status,200)
  assert.equal((await list.json()).allowance.allowCreate,false)
  assert.equal((await send(c,'tickets','alice','invalid form')).status,423)
  for(const user of ['alice','bob']){
    const denied=await create(user)
    assert.equal(denied.status,423)
    assert.deepEqual(await denied.json(),{error:'newTicketsDisabled'})
  }
  assert.equal((await send(c,p,'alice')).status,200)
  assert.equal((await send(c,p+'/reply','alice',form())).status,200)
  assert.equal((await send(c,p+'/close','alice','')).status,200)
  assert.equal((await send(c,p+'/reopen','alice','')).status,200)
  assert.equal((await edit(config(1,false,false))).status,409)
  assert.equal((await edit(config(2,false,false))).status,200)
  assert.deepEqual((await state()).service,{enabled:false,allowCreate:false})
  for(const path of ['session','tickets',p,`${p}/files/${ticket.messages[0].files[0].id}`,'notices']){
    const disabled=await send(c,path,'alice',undefined,{'if-none-match':etag})
    assert.equal(disabled.status,423,path)
    assert.deepEqual(await disabled.json(),{error:'serviceDisabled'})
  }
  for(const path of ['tickets',p+'/reply',p+'/preferences',p+'/close',p+'/reopen']){
    assert.equal((await send(c,path,'alice',form())).status,423,path)
  }
  assert.equal((await send(c,'session','invalid')).status,401)
  assert.equal((await send(c,'logout','bob','')).status,200)
  assert.equal((await send(a,p+'/reply',agent,form())).status,200)
  assert.equal((await send(a,p,key)).status,200)
  assert.equal((await fetch(c+'/healthz')).status,200)
  assert.equal((await edit({kind:'defaults',limits:defaultLimits,revision:3})).status,200)
  assert.deepEqual((await state()).service,{enabled:false,allowCreate:false})
  assert.equal((await edit(config(4,true,true))).status,200)
  assert.equal((await send(c,p,'alice')).status,200)
  const quota=(await state()).items[0]
  assert.equal((await edit({...quota,restrictions:['reply']})).status,400)
  assert.equal((await edit({...quota,restrictions:['create']})).status,200)
  assert.equal((await create()).status,403)
  assert.equal((await send(c,p+'/reply','alice',form())).status,200)
  assert.equal((await create('bob')).status,401)
  assert.equal((await edit({...((await state()).items[0]),restrictions:[]})).status,200)
  assert.equal((await create()).status,201)
  const log=await (await send(a,'desk/audit',key)).json()
  assert.ok(log.items.some((item:{detail:string})=>item.detail.includes('工单服务：停用')))
})

test('global and individual limits, IP and user restrictions compose without leaking internal reasons',async t=>{
  const f=await fixture(true)
  t.after(f.close)
  const h=f.adminURL, c=f.clientURL, key=await login(h,f.password)
  const save=(data:object)=>send(h,'desk/rules',key,JSON.stringify(data))
  const rules=async(kind:string)=>(await send(h,'desk/rules?kind='+kind,key)).json()
  const change={kind:'defaults',revision:1,limits:{...defaultLimits,active:1,daily:1}}
  assert.equal((await save(change)).status,200)
  assert.equal((await save(change)).status,409)
  const create=(who='alice')=>send(c,'tickets',who,form())
  const ticket=await (await create()).json()
  const path='tickets/'+ticket.id
  assert.equal(ticket.sourceIP,undefined)
  assert.equal((await (await send(h,path,key)).json()).sourceIP,'127.0.0.1')
  assert.equal((await create()).status,409)
  assert.equal((await send(c,path+'/close','alice','')).status,200)
  assert.equal((await create()).status,429)
  const rule={kind:'quota',target:'1',expires:null,reason:'私有原因',limits:{...defaultLimits,daily:2}}
  assert.equal((await save(rule)).status,200)
  assert.equal((await create()).status,201)
  assert.equal((await create('bob')).status,201)
  assert.equal((await save({...rule,kind:'user',restrictions:['reopen','upload']})).status,200)
  assert.equal((await send(c,path+'/reply','alice',form())).status,403)
  assert.equal((await send(c,path+'/reopen','alice','')).status,403)
  assert.equal((await send(h,path+'/reopen',key,'')).status,200)
  assert.equal((await send(c,path+'/reply','alice',form('附件',true))).status,403)
  assert.equal((await send(c,path+'/reply','alice',form())).status,200)
  const ip={...rule,kind:'ip',target:'::ffff:127.0.0.1',restrictions:['create','reply']}
  assert.equal((await save({...ip,target:'localhost'})).status,400)
  assert.equal((await save(ip)).status,200)
  assert.equal((await save({...ip,target:'127.0.0.1'})).status,409)
  assert.equal((await send(c,path+'/reply','alice',form(),{'x-ticket-client-ip':'192.0.2.1','x-forwarded-for':'192.0.2.1'})).status,403)
  const data=await (await send(c,'tickets','alice')).json()
  assert.equal(data.allowance.dailyLimit,2)
  assert.equal(JSON.stringify(data).includes('私有原因'),false)
  assert.deepEqual(data.allowance.restrictions.sort(),['create','reopen','reply','upload'])
  const row=(await rules('ip')).items[0]
  assert.equal((await save({...row,remove:true})).status,200)
  assert.equal((await send(c,path+'/reply','alice',form())).status,200)
  assert.equal((await send(c,'desk/rules','alice')).status,403)
})

test('quota windows use Beijing midnight, enforce cooldown and reply burst, expire bans, and rollback rejected requests',async t=>{
  const store=await testStore(); t.after(()=>store.db.close())
  const client={id:3,role:'client',email:'',name:'A'} as const
  const input={category:'api',priority:'high',title:'title',text:'details',files:[]} as const
  const now=Date.parse('2026-12-18T23:59:55+08:00')
  const create=(time:number)=>store.create(client,{...input,files:[]},time)
  await store.configure(support,'rules',{kind:'defaults',revision:1,limits:{active:0,daily:2,interval:10,replies:1}},null)
  const id=await create(now)
  await assert.rejects(()=>create(now+6000),/cooldown/)
  assert.equal((await store.governance.snapshot(3,'',now+6000)).allowance.today,0)
  await create(now+10000)
  await store.change(client,id,'reply',{text:'1',files:[]},now+11000)
  await assert.rejects(()=>store.change(client,id,'reply',{text:'2',files:[]},now+12000),/rate/)
  await store.change(client,id,'reply',{text:'3',files:[]},now+71000)
  await store.governance.save(support,{kind:'user',target:'3',expires:now+90000,reason:'short hold',restrictions:['create']},now)
  await assert.rejects(()=>create(now+89000),/restricted/)
  await create(now+90000)
  await assert.rejects(()=>create(now+100000),/daily/)
  assert.equal((await store.list(support)).total,3)
  assert.equal((await store.detail(client,id)).messages.length,3)
})

test('trusted proxy canonicalizes a single forwarded IP and fails closed for ambiguous sources',()=>{
  const req=(value:string)=>({socket:{remoteAddress:'::ffff:127.0.0.1'},headers:{'x-ticket-client-ip':value}} as unknown as IncomingMessage)
  assert.equal(sourceIP(req('192.0.2.8')),'127.0.0.1')
  assert.equal(sourceIP(req('2001:0db8::1'),'127.0.0.1'),'2001:db8::1')
  assert.equal(normalizeIP('::ffff:c000:0201'),'192.0.2.1')
  assert.throws(()=>sourceIP(req('192.0.2.8, 10.0.0.1'),'127.0.0.1'),/invalid/)
})

test('notification streams are isolated; one overdue event per wait, SMTP retries without exposing texts or secrets',async t=>{
  const s=await testStore(); t.after(()=>s.db.close())
  const n=s.notifications
  const smtp={host:'smtp.example.org',port:465,user:'mailer',password:'secret-for-test',secure:true,from:'a@example.test'}
  await n.save(support,{smtp})
  await n.save(support,{smtp:{...smtp,password:''}})
  assert.equal((await n.smtp.load()).config.password,smtp.password)
  assert.ok(!JSON.stringify(await n.state(support)).includes(smtp.password))
  assert.ok(!JSON.stringify(await s.db.prepare('SELECT * FROM smtp_config').all()).includes(smtp.password))
  await assert.rejects(()=>n.save({...support,id:2},{smtp}),/forbidden/)
  await assert.rejects(()=>n.save(support,{smtp:{...smtp,host:'localhost'}}),/smtpInvalid/)
  await assert.rejects(()=>n.save(support,{smtp:{...smtp,host:'other.example.org',password:''}}),/smtpInvalid/)
  const client={id:1,role:'client',email:'a@example.test',name:'a'} as const
  const now=Date.now()-7200000
  await assert.rejects(()=>n.save(support,{enabled:true,recipients:['agent@example.test'],events:['answered','closed']}),/invalid/)
  await n.save(support,{enabled:true,recipients:['agent@example.test'],events:['created','overdue']})
  const id=await s.create(client,{title:'customer secret',text:'private body',category:'api',priority:'high',files:[]},now)
  await n.sweep(now+3600000); await n.sweep(now+3600100)
  assert.equal((await n.feed(support,'0')).items.length,2)
  await s.change(support,id,'reply',{text:'staff text',files:[]},now+3700000)
  assert.equal((await n.feed(client,'0')).items.length,1)
  assert.equal((await n.feed({...client,id:2},'0')).items.length,0)
  assert.equal((await n.state(support)).pending,2)
  await n.deliver(async()=>{throw new Error('SMTP password')},now)
  const sent:string[]=[]
  for(let i=0;i<4;i++) await n.deliver(async x=>{sent.push(x.to);assert.ok(!JSON.stringify(x).includes('private body'))},Date.now())
  assert.deepEqual(sent,['agent@example.test','agent@example.test'])
  await s.change(support,id,'close')
  assert.deepEqual((await n.feed(client,'0')).items.map(item=>item.event),['closed','answered'])
  const legacy=await s.db.prepare(`INSERT INTO mail_jobs(event,ticket,recipient,created,retry,status)
    VALUES('answered',?,?,?,?,'failed'),('closed',?,?,?,?,'pending') RETURNING id`).all(id,client.email,now,now,id,client.email,now,now)
  await assert.rejects(()=>n.save(support,{retry:legacy[0].id}),/invalid/)
  await n.initialize()
  assert.equal((await n.state(support)).items.filter(item=>item.status==='cancelled').length,2)
  assert.equal(await n.deliver(async()=>assert.fail('legacy customer email sent')),false)
  assert.equal((await n.state(support)).pending,0)
  assert.ok(!JSON.stringify(await n.state(support)).includes('SMTP password'))
  await assert.rejects(()=>n.state(client),/forbidden/)
})

test('Sub2API accounts are validated remotely; the user_id hint and upstream admin role grant no rights', async t => {
  const f = await fixture()
  t.after(f.close)
  const host = f.clientURL
  assert.equal((await send(host, 'tickets?user_id=1', '')).status, 401)
  assert.equal((await send(host, 'tickets', 'disabled')).status, 401)
  assert.equal((await send(host, 'tickets', 'redirect')).status, 502)
  const ticket: Conversation = await (await send(host, 'tickets', 'alice', form(undefined, true))).json()
  assert.equal(ticket.userId, 1)
  assert.equal(ticket.email, 'alice@example.test')
  assert.equal(ticket.messages[0].files[0].name, '请求.log')
  const detail = `tickets/${ticket.id}`
  const attachment = `${detail}/files/${ticket.messages[0].files[0].id}`
  assert.equal((await (await send(host, attachment, 'alice')).text()), 'hello world')
  assert.equal((await send(host, detail, 'bob')).status, 404)
  assert.equal((await send(host, detail + '/reply', 'bob', form())).status, 404)
  assert.equal((await send(host, attachment, 'bob')).status, 404)
  assert.equal((await send(host, detail + '/process', 'alice', '')).status, 403)
  assert.equal((await (await send(host, 'tickets?user_id=1', 'bob')).json()).total, 0)
  assert.equal((await (await send(host, 'tickets?q=API', 'alice')).json()).total, 1)
  assert.equal((await send(f.adminURL, detail, 'alice')).status, 401)
  assert.equal((await send(host,'usage','alice')).status,404)
})

test('diagnostic replies no longer ask for a request ID and custom templates survive upgrades',async t=> {
  const store = await testStore()
  t.after(() => store.db.close())
  const read = async () => String((await store.db.prepare('SELECT body FROM snippets WHERE id=1').get())!.body)
  const write = store.db.prepare('UPDATE snippets SET body=? WHERE id=1')
  const fresh = await read()
  assert.doesNotMatch(fresh,/Request ID/i)
  await write.run('您好，请提供出错时间、模型名称与 Request ID，方便我们定位问题。请勿发送密钥或密码。')
  await new Operations(store.db).initialize('qa_owner')
  assert.equal(await read(),fresh)
  await write.run('客服自定义回复')
  await new Operations(store.db).initialize('qa_owner')
  assert.equal(await read(),'客服自定义回复')
})

test('two database connections share replies, status transitions and logout invalidation', async t => {
  const f = await fixture()
  t.after(f.close)
  const ticket: Conversation = await (await send(f.clientURL, 'tickets', 'alice', form())).json()
  const path = 'tickets/' + ticket.id
  assert.equal((await send(f.adminURL, 'login', '', f.password)).status, 400)
  assert.equal((await send(f.adminURL, 'login', '', 'wrong',{'x-ticket-login':'qa_owner'})).status, 401)
  const key = await login(f.adminURL,f.password)
  assert.equal((await (await send(f.adminURL, 'tickets?q=alice%40example', key)).json()).total, 1)
  assert.equal((await (await send(f.adminURL, path + '/reply', key, form('Reply'))).json()).status, 'replied')
  assert.equal((await (await send(f.clientURL, path, 'alice')).json()).status, 'replied')
  assert.equal((await (await send(f.adminURL, path + '/process', key, '')).json()).status, 'open')
  assert.equal((await send(f.adminURL, path + '/close', key, '')).status, 200)
  assert.equal((await send(f.adminURL, path + '/close', key, '')).status, 409)
  const reopened: Conversation = await (await send(f.clientURL, path + '/reply', 'alice', form())).json()
  assert.equal(reopened.status, 'open')
  assert.deepEqual(reopened.messages.map(m => m.action), ['reply', 'reply', 'process', 'close', 'reopen', 'reply'])
  assert.equal((await send(f.adminURL, 'logout', key, '')).status, 200)
  assert.equal((await send(f.adminURL, path, key)).status, 401)
})

test('simultaneous creates and both reopening paths respect the same quota', async t => {
  const f = await fixture()
  t.after(f.close)
  const create = () => send(f.clientURL, 'tickets', 'alice', form())
  const results = await Promise.all([await create(), await create(), await create(), await create()])
  assert.deepEqual(results.map(r => r.status).sort(), [201, 201, 201, 409])
  const ticket = await results.find(r => r.ok)!.json()
  const path = 'tickets/' + ticket.id
  await send(f.clientURL, path + '/close', 'alice', '')
  assert.equal((await create()).status, 201)
  assert.equal((await send(f.clientURL, path + '/reopen', 'alice', '')).status, 409)
  assert.equal((await send(f.clientURL, path + '/reply', 'alice', form())).status, 409)
  assert.equal((await (await send(f.clientURL, path, 'alice')).json()).messages.length, 2)
  assert.equal((await send(f.clientURL, 'tickets', 'bob', form())).status, 201)
})

test('bad uploads, forged priorities, empty bodies and brute-force attempts are rejected', async t => {
  const f = await fixture()
  t.after(f.close)
  const invalid = form()
  invalid.append('files', new Blob(['not a PNG']), 'hello.png')
  assert.equal((await send(f.clientURL, 'tickets', 'alice', invalid)).status, 400)
  invalid.delete('files')
  invalid.set('priority', '__proto__')
  assert.equal((await send(f.clientURL, 'tickets', 'alice', invalid)).status, 400)
  assert.equal((await send(f.clientURL, 'tickets', 'alice', form('  '))).status, 400)
  const tooMany = form()
  for (let i = 0; i < 4; i++) tooMany.append('files', new Blob(['text']), 'test.log')
  assert.equal((await send(f.clientURL, 'tickets', 'alice', tooMany)).status, 413)
  const wrong = () => send(f.adminURL, 'login', '', 'wrong',{'x-ticket-login':'qa_owner'})
  for (let i = 0; i < 5; i++) assert.equal((await wrong()).status, 401)
  assert.equal((await wrong()).status, 429)
})

test('roles, password changes and disabled accounts are enforced by the API, not just the menu', async t => {
  const f = await fixture()
  t.after(f.close)
  const host = f.adminURL
  const key = await login(host, f.password)
  const account = { login: 'review', name: '质检', level: 'agent', enabled: 1, password: 'review-test-password' }
  const save = (data: unknown) => send(host,'desk/member',key,JSON.stringify(data))
  assert.equal((await save({...account,level:'viewer'})).status,400)
  assert.equal((await save(account)).status, 200)
  assert.equal((await save(account)).status, 409)
  const original = await login(host, account.password, 'review')
  const context: Context = await (await send(host,'desk/context',original)).json()
  assert.equal(context.me.level,'agent')
  assert.equal((await save({...account,id:context.me.id,level:'viewer'})).status,400)
  assert.equal('hash' in context.me,false)
  const ticket: Conversation = await (await send(f.clientURL,'tickets','alice',form())).json()
  const path = 'tickets/'+ticket.id
  assert.equal((await send(host,path,original)).status,200)
  for (const route of ['desk/member','desk/policy','desk/snippet','desk/rules','desk/mail','desk/update']) {
    assert.equal((await send(host,route,original,'{}')).status,403,route)
  }
  assert.equal((await send(host,'desk/audit',original)).status,403)
  assert.equal((await send(host,'tickets?export=1',original)).status,403)
  assert.equal((await send(f.clientURL,'desk/context','alice')).status,403)
  const updated = { ...account, id: context.me.id, password: 'changed-review-password', level: 'agent' }
  assert.equal((await save(updated)).status,200)
  assert.equal((await send(host,'desk/context',original)).status,401)
  assert.equal((await send(host,'login','',account.password,{'x-ticket-login':'review'})).status,401)
  const agent = await login(host,updated.password,'review')
  assert.equal((await send(host,'desk/snippet',agent,'{}')).status,403)
  assert.equal((await send(host,'tickets?export=1',agent)).status,403)
  assert.equal((await save({ ...updated, enabled: 0, password: '' })).status,200)
  assert.equal((await send(host,path,agent)).status,401)
  assert.equal((await send(host,'login','',updated.password,{'x-ticket-login':'review'})).status,401)
  const events = await (await send(host,'desk/audit?q=review',key)).json()
  assert.ok(events.total >= 3)
  assert.equal(JSON.stringify(events).includes(updated.password),false)
})

test('automatic routing, staff-only notes, individual watches, reports and re-opening after deactivation', async t => {
  const f = await fixture()
  t.after(f.close)
  const h = f.adminURL
  const key = await login(h,f.password)
  const member = { login: 'help', name: '客服甲', level: 'agent', enabled: 1, password: 'help-test-password' }
  const configure = (op: string, data: unknown) => send(h,'desk/'+op,key,JSON.stringify(data))
  assert.equal((await configure('member',member)).status,200)
  const agent = await login(h,member.password,'help')
  const { me }: Context = await (await send(h,'desk/context',agent)).json()
  const minutes = { high: 10, normal: 120, low: 1440 }
  assert.equal((await configure('policy',{ minutes, routes: { api: me.id } })).status,200)
  assert.equal((await configure('policy',{ minutes: { ...minutes, normal: -1 }, routes: {} })).status,400)
  const ticket: Conversation = await (await send(f.clientURL,'tickets','alice',form())).json()
  const clientList = await (await send(f.clientURL,'tickets','alice')).json()
  assert.deepEqual(clientList.responseMinutes,minutes)
  assert.equal('routes' in clientList,false)
  const path = 'tickets/'+ticket.id
  const queue: DeskPage = await (await send(h,'tickets?view=mine&priority=normal&category=api&q=429',agent)).json()
  assert.equal(queue.total,1)
  assert.equal(queue.items[0].assignee,me.id)
  assert.equal(queue.items[0].deadline,ticket.createdAt+7200000)
  const change = (action: string, value?: string) => send(h,'desk/batch',agent,JSON.stringify({ action, value, tickets: [{id:ticket.id,version:1}] }))
  assert.equal((await change('watch')).status,200)
  assert.equal((await change('note','内部排查结果')).status,200)
  assert.equal((await (await send(h,'tickets?view=watching',agent)).json()).total,1)
  assert.equal((await (await send(h,'tickets?view=watching',key)).json()).total,0)
  const internal: DeskDetail = await (await send(h,path,agent)).json()
  assert.equal(internal.notes[0].body,'内部排查结果')
  const publicData = await (await send(f.clientURL,path,'alice')).json()
  for (const field of ['notes','history','events','watching','assignee','deadline']) assert.equal(field in publicData,false)
  assert.equal(JSON.stringify(publicData).includes('内部排查结果'),false)
  assert.equal((await send(h,path+'/reply',agent,form(),{'if-match':'"1"'})).status,409)
  const reply: DeskDetail = await (await send(h,path+'/reply',agent,form(),{'if-match':'"2"'})).json()
  assert.equal(reply.deadline,null)
  assert.equal(reply.messages.length,2)
  const disable = () => configure('member',{ ...member, id: me.id, enabled: 0, password: '' })
  assert.equal((await disable()).status,409)
  assert.equal((await configure('policy',{ minutes, routes: {} })).status,200)
  assert.equal((await disable()).status,409)
  assert.equal((await send(h,path+'/close',agent,'')).status,200)
  assert.equal((await disable()).status,200)
  const stats: Report = await (await send(h,'desk/report?days=30',key)).json()
  assert.equal(stats.days.length,30)
  assert.equal(stats.totals.answered,1)
  assert.equal(stats.totals.onTime,1)
  assert.equal(stats.totals.closed,1)
  assert.equal(stats.agents[0].replies,1)
  assert.equal(stats.categories[0].category,'api')
  await send(f.clientURL,path+'/reopen','alice','')
  assert.equal((await (await send(h,path,key)).json()).assignee,null)
})

test('a stale selection rolls back the whole batch including audit records', async t => {
  const f = await fixture()
  t.after(f.close)
  const h = f.adminURL
  const key = await login(h,f.password)
  const create = async () => (await send(f.clientURL,'tickets','alice',form())).json() as Promise<Conversation>
  const one = await create(), two = await create()
  const path = 'tickets/'+one.id
  await send(f.clientURL,'tickets/'+two.id+'/reply','alice',form())
  const close = (version: number) => send(h,'desk/batch',key,JSON.stringify({ action:'close',tickets:[{id:one.id,version:1},{id:two.id,version}] }))
  assert.equal((await close(1)).status,409)
  const detail: DeskDetail = await (await send(h,path,key)).json()
  assert.equal(detail.version,1)
  assert.equal(detail.messages.length,1)
  assert.equal(detail.events.length,1)
  assert.equal((await close(2)).status,200)
  assert.equal((await (await send(h,'tickets?status=closed&export=1',key)).json()).total,2)
})

test('repeated user messages do not reset a deadline; changing policy preserves the initial report target',async t=> {
  const store = await testStore()
  t.after(() => store.db.close())
  const user = { role: 'client', id: 1, name: 'Alice', email: '' } as const
  const now = Date.now()
  const id = await store.create(user,{ title:'API',category:'api',priority:'high',text:'error',files:[] },now-65*60000)
  await store.change(user,id,'reply',{text:'again',files:[]},now-60000)
  const overdue = async () => (await store.list(support,new URLSearchParams('view=overdue'))).total
  assert.equal(await overdue(),1)
  await store.configure(support,'policy',{ minutes: { high:120,normal:240,low:1440 }, routes:{} },null)
  assert.equal(await overdue(),0)
  await store.change(support,id,'reply',{text:'fixed',files:[]},now)
  const stats = await report(store.db,new URLSearchParams('days=7'))
  assert.equal(stats.totals.avgMinutes,65)
  assert.equal(stats.totals.onTime,0)
  assert.equal(stats.days.length,7)
})

test('admin is fail-closed even in preview; unsigned, expired and cross-role requests cannot use a list validator',async t => {
  const temp = await testStore()
  t.after(() => temp.db.close())
  assert.throws(() => makeServer(temp,{ role:'admin',demo:support } as never),/登录认证/)
  const f = await fixture()
  t.after(f.close)
  const host = f.adminURL
  for (const route of ['tickets','tickets?export=1','desk/session','desk/context','desk/report','desk/audit','tickets/20260101-ABCDEF/files/1']) {
    assert.equal((await fetch(`${host}/api/${route}`)).status,401,route)
    assert.equal((await send(host,route,'alice')).status,401,route)
  }
  for (const op of ['batch','member','policy','snippet']) assert.equal((await send(host,'desk/'+op,'','{}')).status,401)
  const key = await login(host,f.password)
  const getTag = async () => (await send(host,'tickets',key)).headers.get('etag')!
  const tag = await getTag()
  assert.ok(tag)
  const poll = (path = 'tickets', id = key) => send(host,path,id,undefined,{'if-none-match':tag})
  assert.equal((await poll()).status,304)
  assert.equal((await poll('tickets?view=mine')).status,200)
  assert.equal((await poll('tickets','alice')).status,401)
  await send(f.clientURL,'tickets','alice',form())
  assert.equal((await poll()).status,200)
  const current = await getTag()
  await send(host,'logout',key,'')
  assert.equal((await send(host,'tickets',key,undefined,{'if-none-match':current})).status,401)
})

test('customer metadata, search and read cursors are private and never update the staff version',async t => {
  const f = await fixture()
  t.after(f.close)
  const h = f.clientURL
  const key = await login(f.adminURL,f.password)
  const ticket = await (await send(h,'tickets','alice',form('说明',true))).json()
  const path = 'tickets/'+ticket.id
  const pref = (data: object, user = 'alice') => send(h,path+'/preferences',user,JSON.stringify(data))
  const search = async (q: string) => (await send(h,'tickets?'+q,'alice')).json()
  assert.equal((await send(h,'tickets','alice',undefined,{'x-ticket-expected-user':'2'})).status,401)
  assert.equal((await pref({pinned:true},'bob')).status,404)
  assert.equal((await pref({pinned:true})).status,200)
  assert.equal((await search('pinned=1&files=1&category=api&q='+encodeURIComponent('请求.log'))).total,1)
  assert.equal((await search('q='+encodeURIComponent('请检查我的请求'))).total,1)
  const before = await send(h,'tickets','alice')
  const validators = { 'if-none-match':before.headers.get('etag')! }
  assert.equal((await send(h,'tickets','alice',undefined,validators)).status,304)
  assert.equal((await send(h,'tickets','bob',undefined,validators)).status,200)
  const reply = await (await send(f.adminURL,path+'/reply',key,form())).json()
  assert.equal((await send(h,'tickets','alice',undefined,validators)).status,200)
  assert.equal((await search('unread=1')).unreadTotal,1)
  assert.equal((await pref({seen:ticket.messages[0].id})).status,200)
  assert.equal((await search('unread=1')).total,1)
  assert.equal((await pref({seen:9999})).status,400)
  assert.equal((await pref({seen:reply.messages[1].id})).status,200)
  assert.equal((await pref({seen:ticket.messages[0].id})).status,200)
  assert.equal((await search('unread=1')).total,0)
  assert.equal((await search('pinned=1')).items[0].version,2)
})

test('keyset message pages preserve attachment ownership and have no gaps while a reply arrives',async t=> {
  const db = await testStore()
  t.after(()=>db.db.close())
  const client = { id: 1, name:'demo',email:'',role:'client' } as const
  const id = await db.create(client,{text:'start',title:'API',category:'api',priority:'high',files:[]})
  for (let i=1; i<=92; i++) await db.change(support,id,'reply',{text:String(i),files:[{ name:i+'.log',bytes:Buffer.from('ok') }]})
  const latest = await db.detail(client,id,true)
  assert.equal(latest.messages.length,40)
  assert.ok(latest.hasMore)
  await db.change(client,id,'reply',{ text:'new',files:[] })
  const older = await db.detail(client,id,true,latest.messages[0].id)
  const first = await db.detail(client,id,true,older.messages[0].id)
  assert.equal(first.hasMore,false)
  const combined = [...first.messages,...older.messages,...latest.messages]
  assert.deepEqual(combined,(await db.detail(client,id)).messages.slice(0,-1))
  assert.equal(combined[52].files[0].name,'52.log')
})

test('credential-like text and logs are not persisted or echoed', async t => {
  const f = await fixture()
  t.after(f.close)
  const secret = 'sk-'+ 'test'.repeat(7)
  assert.equal(sensitive(redact('password=abcdefgh bearer abc123456789 '+secret)),false)
  for (const file of [true,false]) {
    const data = form()
    if (file) data.append('files',new Blob([secret]),'test.log')
    else data.set('text',secret)
    const response = await send(f.clientURL,'tickets','alice',data)
    assert.equal(response.status,400)
    assert.equal((await response.text()).includes(secret),false)
  }
  assert.equal((await (await send(f.clientURL,'tickets','alice')).json()).total,0)
})
