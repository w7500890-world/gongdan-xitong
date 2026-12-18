import { computed, onUnmounted, ref, watch, type Ref } from 'vue'
import { api, authorized, t } from './browser.ts'
import { events, type EventKey } from './governance.ts'

type Feed = { after:number; items:{id:number; ticket:string;event:EventKey}[] }
export function useNotices(id:Ref<number|undefined>,staff:boolean) {
  const supported=window.isSecureContext && 'Notification' in window
  const denied=ref(supported && Notification.permission==='denied')
  const enabled=ref(false)
  const busy=ref(false)
  const key=computed(()=>`tickets.notify:${staff?'staff':'client'}:${id.value}`)
  const label=computed(()=> !supported?t('当前浏览器不支持通知','Notifications unavailable'):
    denied.value?t('通知已被阻止，请在浏览器的网站设置中允许通知','Notifications blocked. Allow notifications in site settings.'):
    enabled.value?t('关闭浏览器通知','Turn off browser notifications'):t('开启浏览器通知','Turn on browser notifications'))
  const available=computed(()=>supported && !denied.value)
  function sync() {
    denied.value=supported && Notification.permission==='denied'
    enabled.value=false
    if (id.value===undefined || !authorized.value || !supported) return
    try { enabled.value=localStorage.getItem(key.value)==='1' && Notification.permission==='granted' } catch { /* memory only */ }
  }
  function storage(event:StorageEvent) { if (event.key===key.value || event.key===null) sync() }
  watch([id,authorized],sync,{immediate:true})
  window.addEventListener('storage',storage)
  window.addEventListener('focus',sync)
  onUnmounted(()=>{
    window.removeEventListener('storage',storage)
    window.removeEventListener('focus',sync)
  })
  async function toggle() {
    if (!available.value || busy.value || id.value===undefined) return
    const current=key.value
    busy.value=true
    try {
      const on=!enabled.value && (Notification.permission==='granted' || (await Notification.requestPermission())==='granted')
      if (current!==key.value || !authorized.value) return
      denied.value=Notification.permission==='denied'
      enabled.value=on
      try { localStorage.setItem(current,on?'1':'0') } catch { /* session only */ }
    } catch { denied.value=Notification.permission==='denied';enabled.value=false }
    finally { busy.value=false }
  }
  watch([enabled,key],([active],_,cleanup)=>{
    if (!active) return
    let cursor:number|undefined, stopped=false, pending=false
    async function poll() {
      if (pending || stopped || !authorized.value) return
      pending=true
      try {
        const data=await api<Feed>(cursor===undefined?'notices':`notices?after=${cursor}`)
        if (stopped || !authorized.value) return
        cursor=data.after
        const first=data.items[0]
        if (first) {
          const event=staff?events[first.event]:first.event==='answered'?t('客服已回复','Support replied'):t('工单已关闭','Ticket closed')
          const message=new Notification(event,{body:first.ticket+(data.items.length>1?` (+${data.items.length-1})`:''),tag:key.value+':'+first.id})
          message.onclick=()=>{window.focus();message.close()}
        }
      } catch (err) {
        if (err instanceof TypeError && Notification.permission!=='granted') {enabled.value=false;denied.value=true}
      } finally {pending=false}
    }
    void poll()
    const timer=window.setInterval(poll,15000)
    cleanup(()=>{ stopped=true;clearInterval(timer) })
  },{immediate:true})
  return { enabled,available,toggle,label,busy }
}
