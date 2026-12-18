// Opt-in smoke test for the local compose.stack.yaml. Never run as part of npm test.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { chromium, type Page, type Response as BrowserResponse } from '@playwright/test'
import { AdminAuth, Sub2Api } from '../server/auth.ts'
import { unifiedServer } from '../server/http.ts'
import { Store } from '../server/store.ts'

const env = parseEnv(readFileSync('.data/production.env', 'utf8'))
const port = Number(env.SITE_PORT || 8787)
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
const site = `http://127.0.0.1:${port}`
const base = site + '/api/v1'
const live = site + '/tickets/api/'
let stage = 'launch'
let agent = ''
function call(url: string, token = '', body?: string | FormData, extra: Record<string,string> = {}) {
  const headers = new Headers({ 'user-agent': agent, ...extra })
  if (token) headers.set('authorization','Bearer '+token)
  if (url.startsWith(base+'/')) headers.set('content-type','application/json')
  else headers.set('x-ticket-request','1')
  return fetch(url, { method:body === undefined ? 'GET' : 'POST', body, headers,
    redirect:'error', signal:AbortSignal.timeout(10000) })
}

// Exercise writes with a real Sub2API session, but never write test tickets to the live database.
async function checkWrites(token:string, user:number) {
  const store = new Store(':memory:')
  const password = randomUUID()
  const app = unifiedServer(store, new Sub2Api(base), new AdminAuth(password))
  try {
    app.listen(0,'127.0.0.1')
    await once(app,'listening')
    const addr = app.address()
    assert.ok(addr && typeof addr !== 'string')
    const prefix = `http://127.0.0.1:${addr.port}/tickets/`
    const client = prefix + 'api/tickets'
    const admin = prefix + 'admin/api/'
    const form = new FormData()
    form.set('title','Integration check')
    form.set('text','Verify attachment')
    form.set('category','api')
    form.set('priority','normal')
    form.append('files', new Blob(['verified']), 'check.txt')
    const created = await call(client,token,form)
    assert.equal(created.status,201)
    const ticket = await created.json()
    assert.equal(ticket.userId,user)
    const file = `${client}/${ticket.id}/files/${ticket.messages[0].files[0].id}`
    assert.equal((await call(file,'invalid')).status,401)
    assert.equal(await (await call(file,token)).text(),'verified')
    const { key } = await (await call(admin+'login','',password,{'x-ticket-login':'admin'})).json()
    const reply = new FormData()
    reply.set('text','Confirmed')
    assert.equal((await call(admin+'tickets/'+ticket.id+'/reply',key,reply)).status,200)
    const thread = await (await call(client+'/'+ticket.id,token)).json()
    assert.equal(thread.messages.at(-1).text,'Confirmed')
    assert.equal((await call(client+'/'+ticket.id+'/close',token,'')).status,200)
    console.log('PASS: create, authenticated attachment, staff reply, customer close (isolated DB)')
  } finally {
    app.close()
    app.closeAllConnections()
    store.db.close()
  }
}

type Menu = { id:string; url:string; visibility:string }

// Exercise the actual Sub2API parent, its redirects and the browser's frame policy.
async function checkMenus(page:Page, items:Menu[], token:string, user:object, empty:boolean) {
  const find = (path:string,visibility:string) => items.find(item=>
    item.visibility===visibility && [site+path,site+path+'/'].includes(item.url) && /^[\w-]+$/.test(item.id))
  const desk = find('/tickets/admin','admin')
  const client = find('/tickets','user')
  if (!desk && !client) return console.log('SKIP: no matching Sub2API ticket menus configured')
  await page.goto(site+'/login')
  await page.evaluate(({token,user})=>{
    localStorage.setItem('auth_token',token)
    localStorage.setItem('auth_user',JSON.stringify(user))
    localStorage.setItem('sub2api_locale','zh')
  },{token,user})
  const desktop = {width:1280,height:800}, mobile = {width:390,height:760}
  // A fresh browser profile may show Sub2API's optional setup tour over the frame.
  const tour = page.locator('.driver-popover.theme-tour-popover')
  await page.addLocatorHandler(tour, ()=>page.keyboard.press('Escape'))
  const frame = page.frameLocator('iframe')
  const capture = async (name:'admin'|'client') => {
    await page.locator('iframe').screenshot({path:`.data/live-menu-${name}.png`})
    await page.setViewportSize(mobile)
    await page.locator('iframe').screenshot({path:`.data/live-menu-${name}-mobile.png`})
    if (name==='client') {
      const create = frame.locator('.toolbar .new')
      if (await create.isEnabled()) {
        await create.click()
        await frame.getByRole('dialog').locator('header button').click()
        await frame.getByRole('dialog').waitFor({state:'hidden'})
      }
    }
    await page.setViewportSize(desktop)
  }
  await page.setViewportSize(desktop)
  if (desk) {
    stage = 'Sub2API desk menu login screen'
    await page.goto(site+'/custom/'+desk.id)
    const account = frame.getByLabel('登录账号')
    await account.waitFor()
    assert.ok(page.frames()[1].url()===site+'/tickets/admin/')
    assert.equal(await account.inputValue(),'')
    assert.equal(await frame.getByLabel('管理密码').inputValue(),'')
    await capture('admin')
    stage = 'Sub2API desk menu authenticated queue'
    assert.ok(env.ADMIN_PASSWORD)
    assert.ok(page.frames()[1].url()===site+'/tickets/admin/')
    await account.fill('admin')
    await frame.getByLabel('管理密码').fill(env.ADMIN_PASSWORD)
    const remember=frame.getByRole('checkbox',{name:'记住密码'})
    assert.equal(await remember.isChecked(),false)
    await frame.getByText('记住密码',{exact:true}).click()
    assert.equal(await remember.isChecked(),true)
    const [queue] = await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname==='/tickets/admin/api/tickets'),
      frame.getByText('登录后台').click(),
    ])
    assert.equal(queue.status(),200)
    const noTickets = (await queue.json()).total===0
    await frame.locator('.console .tickets').waitFor()
    stage = 'Sub2API desk menu remembered session'
    await page.reload()
    await frame.locator('.console .tickets').waitFor()
    assert.equal(await frame.locator('.topbar .el-button--danger[aria-pressed=false]').count(),1)
    stage = 'Sub2API desk menu logout'
    if (noTickets) {
      await page.locator('iframe').screenshot({path:'.data/live-menu-desk.png',mask:[frame.locator('.profile')],maskColor:'#f5f7fa'})
    }
    const [logout] = await Promise.all([
      page.waitForResponse(site+'/tickets/admin/api/logout'),
      frame.getByLabel('退出登录').click(),
    ])
    assert.equal(logout.status(),200)
    await account.waitFor()
    await page.reload()
    await account.waitFor()
    console.log('PASS: real Sub2API desk menu, empty login, authenticated queue, restore, logout')
  }
  if (client) {
    stage = 'Sub2API customer menu'
    const calls:string[] = []
    const listener = (r:BrowserResponse)=>{
      if (r.url().startsWith(live)) calls.push(`${new URL(r.url()).pathname}:${r.status()}`)
    }
    page.on('response',listener)
    await page.goto(site+'/custom/'+client.id)
    await frame.locator('.workspace .ticket-list').waitFor()
    assert.equal(await frame.locator('.queue-footer,.search button').count(),0)
    await frame.locator('.toolbar .notify-toggle').waitFor()
    page.off('response',listener)
    assert.ok(page.frames()[1].url()===site+'/tickets/')
    assert.deepEqual(calls.slice(0,2),['/tickets/api/session:200','/tickets/api/tickets:200'])
    stage = 'Sub2API toolbar size and colors'
    for (const viewport of [desktop,{width:790,height:782},mobile]) {
      await page.setViewportSize(viewport)
      const toolbar=frame.locator('.toolbar')
      await toolbar.screenshot({path:`.data/live-toolbar-${viewport.width}.png`})
      assert.ok(await toolbar.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      assert.ok(await toolbar.evaluate(el=>{
        const bell=el.querySelector('.notify-toggle')!.getBoundingClientRect()
        const refresh=el.querySelector('.btn.soft')!.getBoundingClientRect()
        return Math.abs(refresh.left-bell.right-parseFloat(getComputedStyle(el).columnGap))<1
      }),'Notification and refresh must be adjacent')
      assert.ok(await toolbar.locator('.new').evaluate(el=>getComputedStyle(el).backgroundImage.includes('linear-gradient')))
      if (viewport.width===790) assert.ok(await toolbar.locator('.notify-toggle span').isVisible())
    }
    await page.setViewportSize(desktop)
    stage = 'Sub2API customer mobile menu'
    if (empty) await capture('client')
    console.log('PASS: real Sub2API customer menu, verified session before tickets')
  }
}

async function run() {
  const browser = await chromium.launch({channel:process.env.BROWSER_CHANNEL || 'chrome'})
  try {
    const page = await browser.newPage({viewport:{width:1280,height:800}})
    page.setDefaultTimeout(10000)
    agent = await page.evaluate(()=>navigator.userAgent)
    stage = 'anonymous access'
    assert.equal((await call(live+'session')).status,401)
    assert.equal((await call(live+'tickets')).status,401)
    await page.goto(site+'/tickets/')
    await page.locator('.gate').waitFor()
    await page.screenshot({path:'.data/live-sign-in.png'})
    stage = 'Sub2API login'
    const login = await call(base+'/auth/login','',JSON.stringify({email:env.SUB2API_EMAIL,password:env.SUB2API_PASSWORD}))
    assert.equal(login.status,200)
    const {data} = await login.json()
    const token = data?.access_token
    assert.ok(token && data.refresh_token)
    try {
      stage = 'Sub2API identity'
      const { data:me } = await (await call(base+'/auth/me',token)).json()
      assert.ok(me?.id && me.status==='active')
      stage = 'ticket verification'
      const session = await call(live+'session',token)
      assert.equal(session.status,200)
      assert.deepEqual(await session.json(),{id:me.id})
      assert.equal((await call(live+'session','invalid')).status,401)
      assert.equal((await call(live+'session',token,undefined,{'x-ticket-expected-user':String(me.id+1)})).status,401)
      const list = await (await call(live+'tickets',token)).json()
      assert.equal(list.user?.id,me.id)
      console.log('PASS: anonymous 401, invalid 401, mismatch 401, /auth/me = /session = list owner')
      const settings = await call(base+'/admin/settings',token)
      console.log('Sub2API settings:',settings.status,settings.status===423 && (await settings.json()).code==='ADMIN_COMPLIANCE_ACK_REQUIRED' ? 'compliance acknowledgment required' : '')
      stage = 'browser preflight'
      const paths:string[] = []
      page.on('request',r=>{if (r.url().startsWith(live)) paths.push(new URL(r.url()).pathname)})
      await page.goto(site+'/tickets/?token=invalid')
      await page.locator('.gate').waitFor()
      assert.deepEqual(paths,['/tickets/api/session'])
      // Only capture authenticated screens on an empty installation.
      if (list.total===0) {
        const menu = new URLSearchParams({token,user_id:String(me.id),ui_mode:'embedded',lang:'zh'})
        await page.goto(site+'/tickets/?'+menu)
        await page.locator('.workspace .ticket-list').waitFor()
        assert.ok(page.url()===site+'/tickets/')
        assert.deepEqual(paths.slice(1,3),['/tickets/api/session','/tickets/api/tickets'])
        await page.screenshot({path:'.data/live-client.png'})
        await page.setViewportSize({width:390,height:760})
        await page.screenshot({path:'.data/live-mobile.png'})
        console.log('PASS: browser session before list, address sanitized, desktop and mobile rendered')
      }
      if (settings.ok) await checkMenus(page,(await settings.json()).data.custom_menu_items || [],token,data.user,list.total===0)
      stage = 'isolated workflow'
      await checkWrites(token,me.id)
    } finally {
      const logout = await call(base+'/auth/logout',token,JSON.stringify({refresh_token:data.refresh_token}))
      assert.equal(logout.status,200)
    }
    stage = 'post logout'
    const upstream = await call(base+'/auth/me',token)
    let after = await call(live+'session',token)
    // Nginx dispatches the logout notification asynchronously.
    for (let i=0; i<10 && after.status===200; i++) {
      await new Promise(resolve=>setTimeout(resolve,100))
      after = await call(live+'session',token)
    }
    console.log('After logout: Sub2API',upstream.status,'tickets',after.status)
    assert.ok([200,401,403].includes(upstream.status))
    assert.equal(after.status,401)
    assert.equal((await call(live+'tickets',token)).status,401)
  } finally { await browser.close() }
}

// Browser errors may include the menu URL or an Authorization header.
run().catch(()=>{console.error('Stack check failed at:',stage);process.exitCode=1})
