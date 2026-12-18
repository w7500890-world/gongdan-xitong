import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'

export function localPassword(file: string) {
  mkdirSync('.data', { recursive: true, mode: 0o700 })
  try {
    writeFileSync(file, randomBytes(24).toString('base64url'), { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const password = readFileSync(file, 'utf8').trim()
  if (password.length < 16) throw new Error(`Invalid local password file: ${file}`)
  console.log(`Local admin password file: ${file}`)
  return password
}

if (import.meta.main) localPassword('.data/preview-admin.password')
