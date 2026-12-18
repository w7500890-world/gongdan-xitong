import type { DatabaseSync } from 'node:sqlite'
import { HttpError } from './input.ts'
import { permit, type Operations } from './operations.ts'
import type { Actor } from '../shared/tickets.ts'

export const mount = '/tickets/'
export function validEntry(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{2,47}$/.test(value) &&
    !['api','assets','healthz','tickets','login','logout'].includes(value)
}

export class Entry {
  private db: DatabaseSync
  private slug: string
  constructor(db: DatabaseSync, reset?: string) {
    this.db = db
    // Migrate only the untouched legacy default. An operator may have chosen 'desk' explicitly.
    db.exec(`CREATE TABLE IF NOT EXISTS desk_entry (id INTEGER PRIMARY KEY, slug TEXT NOT NULL) STRICT;
      INSERT INTO desk_entry(id,slug) VALUES(1,'admin')
      ON CONFLICT(id) DO UPDATE SET slug=excluded.slug
      WHERE desk_entry.slug='desk' AND NOT EXISTS (
        SELECT 1 FROM audit WHERE target='系统设置' AND event='修改管理入口'
      );`)
    if (reset) {
      if (!validEntry(reset)) throw new Error('ADMIN_PATH_RESET 配置不合法')
      db.exec('DELETE FROM desk_devices')
      db.prepare('UPDATE desk_entry SET slug=? WHERE id=1').run(reset)
    }
    this.slug = String(db.prepare('SELECT slug FROM desk_entry WHERE id=1').get()!.slug)
    if (!validEntry(this.slug)) throw new Error('Invalid desk entry')
  }
  get path() { return mount + this.slug + '/' }
  update(actor: Actor, data: Record<string,unknown>, ops: Operations) {
    permit(actor,true)
    if (!validEntry(data.slug)) throw new HttpError(400,'entryInvalid')
    if (data.current !== this.path) throw new HttpError(409,'stale')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('UPDATE desk_entry SET slug=? WHERE id=1').run(data.slug)
      this.db.exec('DELETE FROM desk_devices')
      ops.audit(actor,'修改管理入口','系统设置')
      this.db.exec('COMMIT')
      this.slug = data.slug
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    return { path:this.path }
  }
}
