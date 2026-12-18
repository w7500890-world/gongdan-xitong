import type { IncomingMessage } from 'node:http'
import { isUtf8 } from 'node:buffer'
import { priorities, MAX_FILES, MAX_BYTES, extensions } from '../shared/tickets.ts'
import type { Category, CategoryMap, Priority } from '../shared/tickets.ts'
import { sensitive } from '../shared/privacy.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, code: string) {
    super(code)
    this.status = status
  }
}

export interface Upload { name: string; bytes: Buffer }
export interface Reply { text: string; files: Upload[] }
export interface NewTicket extends Reply { title: string; category: Category; priority: Priority }

export async function readBody(req: IncomingMessage, limit: number) {
  if (Number(req.headers['content-length']) > limit) throw new HttpError(413, 'tooLarge')
  const chunks: Buffer[] = []
  let count = 0
  for await (const chunk of req) {
    count += chunk.length
    if (count > limit) throw new HttpError(413, 'tooLarge')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export async function readObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req, 65536)
  try {
    const data = JSON.parse(raw.toString())
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch { /* invalid JSON */ }
  throw new HttpError(400, 'invalid')
}

function allowedFile(name: string, bytes: Buffer) {
  const ext = name.split('.').pop()!.toLowerCase()
  if (!extensions.includes(ext) || !name.includes('.') || name.length > 150 || /[\x00-\x1f\\/:*?"<>|\u202e]/.test(name)) return false
  if (!bytes.length) return false
  if (ext === 'png') return bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
  if (ext === 'jpg' || ext === 'jpeg') return bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
  if (ext === 'webp') return bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'
  return isUtf8(bytes) && !bytes.includes(0)
}

export async function readForm(req: IncomingMessage): Promise<FormData> {
  const type = req.headers['content-type'] ?? ''
  if (!/^multipart\/form-data;/i.test(type)) throw new HttpError(415, 'invalid')
  const raw = await readBody(req, MAX_BYTES + 65536)
  try {
    return await new Response(raw, { headers: { 'Content-Type': type } }).formData()
  } catch {
    throw new HttpError(400, 'invalid')
  }
}

export async function replyInput(data: FormData, required = false): Promise<Reply> {
  const text = data.get('text') ?? ''
  const parts = data.getAll('files')
  if (typeof text !== 'string' || text.length > 8000 || (!text.trim() && (required || !parts.length))) {
    throw new HttpError(400, 'invalid')
  }
  if (parts.length > MAX_FILES) throw new HttpError(413, 'tooLarge')
  if (sensitive(text)) throw new HttpError(400,'sensitive')
  const files: Upload[] = []
  let total = 0
  for (const part of parts) {
    if (typeof part === 'string') throw new HttpError(400, 'badFile')
    total += part.size
    if (total > MAX_BYTES) throw new HttpError(413, 'tooLarge')
    const bytes = Buffer.from(await part.arrayBuffer())
    if (!allowedFile(part.name, bytes)) throw new HttpError(400, 'badFile')
    if (sensitive(part.name) || (/\.(txt|log|json)$/i.test(part.name) && sensitive(bytes.toString('utf8')))) {
      throw new HttpError(400,'sensitiveFile')
    }
    files.push({ name: part.name, bytes })
  }
  return { text: text.trim(), files }
}

export async function ticketInput(data: FormData, categoryMap: CategoryMap): Promise<NewTicket> {
  const category = data.get('category')
  const priority = data.get('priority')
  const title = data.get('title')
  if (typeof category !== 'string' || !Object.hasOwn(categoryMap, category) ||
      typeof priority !== 'string' || !Object.hasOwn(priorities, priority) ||
      typeof title !== 'string' || !title.trim() || title.length > 100 || /[\r\n]/.test(title)) {
    throw new HttpError(400, 'invalid')
  }
  if (sensitive(title)) throw new HttpError(400,'sensitive')
  return { category: category as Category, priority: priority as Priority, title: title.trim(), ...await replyInput(data, true) }
}
