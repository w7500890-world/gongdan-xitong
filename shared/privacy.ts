// High-confidence credential formats only. Never send the matched value back in an error.
const credential = /\bsk-[a-z0-9_-]{14,}|\beyJ[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}\.[a-z0-9_-]{8,}|\bbearer[ \t]+[a-z0-9._~+/-]{10,}={0,2}|\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|cookie)["']?[ \t]*[:=][ \t]*["']?[a-z0-9._~+/%@!=-]{8,}/i

export function sensitive(value: string) { return credential.test(value) }
export function redact(value: string) {
  return value.replace(new RegExp(credential.source, 'gi'),'[REDACTED]')
}
