import { createApp } from 'vue'
import App from './App.vue'
import './style.css'

function insideMenu() {
  try {
    return window.parent !== window && window.parent === window.top &&
      window.parent.location.origin === location.origin && /^\/custom\/[^/]+\/?$/.test(window.parent.location.pathname) &&
      window.frameElement?.matches('iframe.custom-embed-frame')
  } catch { return false }
}

// A same-origin iframe alone need not be the Sub2API custom page. Only mount
// the production client inside the actual menu, before any session request.
if (document.documentElement.dataset.menuOnly === 'true' && !insideMenu()) {
  document.getElementById('app')!.textContent = '请从 Sub2API 自定义菜单打开工单。 / Open Tickets from the Sub2API menu.'
} else {
  createApp(App).mount('#app')
}
