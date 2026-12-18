import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { HttpError } from './input.ts'
import { check, permit, type Operations } from './operations.ts'
import { inProgress, revision, stages, type Stage, type UpdateState } from '../shared/updates.ts'
import type { Actor } from '../shared/tickets.ts'

export const heartbeat = resolve(process.env.DATA_DIR || '.data','.update-agent')
export const runningRevision = process.env.TICKETS_REVISION || ''
export function agentOnline() {
  return existsSync(heartbeat) && Date.now() - statSync(heartbeat).mtimeMs < 45000
}
export function updateAdmin(actor: Actor) {
  permit(actor,true)
  if (actor.id !== 0) throw new HttpError(403,'forbidden')
}
export function initUpdates(db:DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_update (
    id INTEGER PRIMARY KEY CHECK(id=1), job TEXT NOT NULL, phase TEXT NOT NULL, latest TEXT NOT NULL, at INTEGER NOT NULL
  ) STRICT; INSERT OR IGNORE INTO app_update VALUES(1,'','idle','',0)`)
}
function row(db:DatabaseSync) {
  const data=db.prepare('SELECT job,phase,latest,at FROM app_update WHERE id=1').get() as {job:string;phase:Stage;latest:string;at:number}
  const waiting=['checking','queued'].includes(data.phase)
  if (inProgress(data.phase) && Date.now()-data.at > (waiting?60000:1800000)) data.phase='expired'
  return data
}
export function updateStatus(db:DatabaseSync):UpdateState {
  const {phase,latest,at}=row(db)
  return {phase,latest,at,current:runningRevision,online:agentOnline()}
}
export function queueUpdate(ops:Operations,actor:Actor,action:unknown,target:unknown,online=agentOnline()) {
  updateAdmin(actor)
  const state=row(ops.db)
  if (inProgress(state.phase)) throw new HttpError(409,'updateBusy')
  check(action==='check'||action==='install')
  const install=action==='install'
  if (install && (state.phase!=='ready' || state.latest!==target || !revision.test(state.latest) || Date.now()-state.at>900000)) throw new HttpError(409,'updateStale')
  if (!online) throw new HttpError(503,'updateOffline')
  const latest=install?state.latest:''
  ops.db.prepare('UPDATE app_update SET job=?,phase=?,latest=?,at=? WHERE id=1').run(randomUUID(),install?'queued':'checking',latest,Date.now())
  ops.audit(actor,install?'确认安装更新':'检查更新','系统更新',latest)
  return updateStatus(ops.db)
}

// Only the local container CLI can claim jobs or advance their state. No HTTP worker endpoint.
export function claimUpdate(db:DatabaseSync) {
  const state=row(db)
  if (state.phase!=='checking' && state.phase!=='queued') return null
  const phase=state.phase==='checking'?'fetching':'building'
  const result=db.prepare('UPDATE app_update SET phase=?,at=? WHERE job=? AND phase=?').run(phase,Date.now(),state.job,state.phase)
  return result.changes ? {...state,phase,current:runningRevision} : null
}
export function advanceUpdate(db:DatabaseSync,job:string,phase:Stage,latest:string) {
  const prev=row(db)
  const next:Partial<Record<Stage,Stage[]>>={ fetching:['ready','current'],building:['backup','changed'],backup:['switching'],switching:['installed','rolledBack','recovery'] }
  check(job===prev.job && !!next[prev.phase] && (phase==='failed' || next[prev.phase]?.includes(phase)))
  check(phase==='failed' || (revision.test(latest) && (prev.phase==='fetching' || latest===prev.latest)))
  if (phase==='installed') check(latest===runningRevision)
  const result=db.prepare('UPDATE app_update SET phase=?,latest=?,at=? WHERE job=? AND phase=?').run(phase,phase==='failed'?'':latest,Date.now(),job,prev.phase)
  check(result.changes)
  db.prepare('INSERT INTO audit(operator,event,target,detail,time) VALUES(?,?,?,?,?)').run('更新服务',stages[phase],'系统更新',latest,Date.now())
}
