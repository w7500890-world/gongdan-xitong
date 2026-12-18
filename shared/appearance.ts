import { ref, watchEffect } from 'vue'

type Theme = 'light' | 'dark' | 'system'
type Language = 'zh' | 'en'

export const language = ref<Language>('zh')
export const dark = ref(false)
export const t = (zh: string, en: string) => language.value === 'en' ? en : zh
export const label = (values: readonly [string, string]) => t(...values)

function locale(value?: string | null): Language | undefined {
  const code = value?.toLowerCase().split(/[-_]/)[0]
  if (code === 'zh' || code === 'en') return code
}

function theme(value?: string | null): Theme | undefined {
  if (value === 'dark' || value === 'light' || value === 'system') return value
}

function saved(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}

const mode = ref<Theme>('system')

// Sub2API floats its open-in-new-window link over the iframe. Measure it in
// the parent without changing the host page, including when its locale changes.
function observeMenuLink(root: HTMLElement) {
  const frame = window.frameElement
  const link = frame?.parentElement?.querySelector(':scope > .custom-open-fab')
  if (!frame || !link) return
  const layout = new ResizeObserver(() => {
    const box = frame.getBoundingClientRect()
    const button = link.getBoundingClientRect()
    const overlap = button.width > 0 && button.left < box.right && button.bottom > box.top &&
      button.right > box.left && button.top < box.bottom
    root.classList.toggle('host-link', overlap)
    if (!overlap) return
    root.style.setProperty('--host-right', `${Math.ceil(box.right - button.left) + 8}px`)
    root.style.setProperty('--host-top', `${Math.ceil(button.bottom - box.top) + 8}px`)
  })
  const observe = () => { layout.observe(frame); layout.observe(link) }
  observe()
  window.addEventListener('pagehide', () => layout.disconnect())
  window.addEventListener('pageshow', e => { if (e.persisted) observe() })
}

export function initAppearance(params: URLSearchParams, admin: boolean, embedded: boolean) {
  const root = document.documentElement
  const system = matchMedia('(prefers-color-scheme: dark)')
  if (admin && !embedded) {
    // Only the standalone desk has its own Element Plus theme control.
    root.classList.toggle('dark', theme(params.get('theme')) === 'dark' || (!params.has('theme') && system.matches))
    return
  }

  let host: HTMLElement | undefined
  try {
    if (window.parent !== window) host = window.parent.document.documentElement
  } catch { /* Only a same-origin frame may read the parent. */ }
  const hostTheme = () => host?.classList.contains('dark') ? 'dark' : 'light'
  mode.value = theme(params.get('theme')) ?? (host ? hostTheme() : theme(saved('theme'))) ?? 'system'
  language.value = locale(params.get('lang')) ?? locale(host?.lang) ?? locale(saved('sub2api_locale')) ?? 'zh'
  root.classList.toggle('embedded', embedded)
  const prefersDark = ref(system.matches)
  system.addEventListener('change', e => { prefersDark.value = e.matches })
  watchEffect(() => {
    dark.value = mode.value === 'system' ? prefersDark.value : mode.value === 'dark'
    root.classList.toggle('dark', dark.value)
    if (admin) return
    root.lang = t('zh-CN', 'en')
    document.title = t('工单对话', 'Support tickets')
  }, { flush: 'sync' })

  if (host) {
    observeMenuLink(root)
    const parentRoot = host
    const observer = new MutationObserver(changes => {
      for (const change of changes) {
        if (change.attributeName === 'lang') language.value = locale(parentRoot.lang) ?? language.value
        if (change.attributeName === 'class') {
          const wasDark = change.oldValue?.split(/\s+/).includes('dark') ?? false
          if (wasDark !== parentRoot.classList.contains('dark')) mode.value = hostTheme()
        }
      }
    })
    const observe = () => observer.observe(parentRoot, {
      attributes: true, attributeOldValue: true, attributeFilter: ['class', 'lang'],
    })
    observe()
    window.addEventListener('pagehide', () => observer.disconnect())
    window.addEventListener('pageshow', e => {
      if (!e.persisted) return
      mode.value = hostTheme()
      language.value = locale(parentRoot.lang) ?? language.value
      observe()
    })
  }

  window.addEventListener('storage', e => {
    if (e.storageArea !== localStorage) return
    if (e.key === 'theme') mode.value = theme(e.newValue) ?? (host ? hostTheme() : 'system')
    if (e.key === 'sub2api_locale') language.value = locale(e.newValue) ?? locale(host?.lang) ?? language.value
  })
}
