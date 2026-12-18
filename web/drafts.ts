import { sensitive } from '../shared/privacy.ts'
import { categories, priorities, type Category, type CategoryMap, type Priority } from '../shared/tickets.ts'

export type Draft = { text: string; title?: string; category?: Category; priority?: Priority }
const prefix = `tickets.drafts:${location.pathname}:`

// Sub2API may navigate the iframe when rebuilding its theme/lang query.
// Only carry a short-lived view pointer; drafts remain separately scoped.
export function rememberView(user: number, ticket: string, creating: boolean) {
  try {
    const key = `${prefix}${user}:view`
    sessionStorage.setItem(key, JSON.stringify({ ticket, creating, until: Date.now() + 30000 }))
  } catch { /* session storage is optional */ }
}

export function takeView(user: number) {
  try {
    const key = `${prefix}${user}:view`
    const raw = sessionStorage.getItem(key)
    if (!raw) return
    sessionStorage.removeItem(key)
    const data = JSON.parse(raw)
    if (data.until > Date.now() && typeof data.ticket === 'string' && /^(?:\d{8}-[A-Z0-9]{6})?$/.test(data.ticket)) {
      return { ticket: data.ticket, creating: data.creating === true }
    }
  } catch { /* ignore stale or invalid navigation data */ }
}

export function restoreDraft(user: number, scope: string, categoryMap: CategoryMap = categories): Draft | undefined {
  try {
    const key = `${prefix}${user}:${scope}`
    const raw = sessionStorage.getItem(key)
    if (!raw) return
    const data = JSON.parse(raw)
    if (data.until > Date.now() && typeof data.text === 'string' && data.text.length <= 8000 &&
      (data.title === undefined || (typeof data.title === 'string' && data.title.length <= 100)) &&
      (!data.priority || Object.hasOwn(priorities,data.priority))) {
      if (data.category !== undefined && !Object.hasOwn(categoryMap,data.category)) data.category = ''
      return data
    }
    sessionStorage.removeItem(key)
  } catch { /* storage may be disabled by the host */ }
}

export function storeDraft(user: number, scope: string, draft?: Draft) {
  try {
    const key = `${prefix}${user}:${scope}`
    if (!draft || (!draft.title && !draft.text) || sensitive(draft.title || '') || sensitive(draft.text)) {
      sessionStorage.removeItem(key)
    } else {
      sessionStorage.setItem(key,JSON.stringify({ ...draft, until: Date.now()+86400000 }))
    }
  } catch { /* in-memory drafts remain usable */ }
}

export function clearDrafts() {
  try {
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(prefix)) sessionStorage.removeItem(key)
  } catch { /* storage is optional */ }
}
