import { AsyncLocalStorage } from 'node:async_hooks'
import pg from 'pg'

type Row = Record<string, string | number | null | Uint8Array>
type Query = (sql:string, values:unknown[])=>Promise<{rows:Row[],rowCount:number|null}>
export interface Driver {
  query: Query
  exec(sql:string):Promise<void>
  transaction<T>(fn:(query:Query)=>Promise<T>,readOnly:boolean):Promise<T>
  close():Promise<void>
}

// PostgreSQL folds unquoted names to lowercase; keep the public JSON contract.
const keys = new Map(['createdAt','updatedAt','userId','firstReply','firstDue','waitingSince','staffId',
  'nextDeadline','sourceIP','avgMinutes','onTime','unreadTotal'].map(key=>[key.toLowerCase(),key]))
function row(input:Row) {
  const result:Row={}
  for(const [key,value] of Object.entries(input)) result[keys.get(key)??key]=typeof value==='boolean'?Number(value):value
  return result
}
function numeric(text:string) {
  const value=Number(text)
  if (!Number.isFinite(value) || Math.abs(value)>Number.MAX_SAFE_INTEGER) throw Error('Out of range database value')
  return value
}
pg.types.setTypeParser(20,numeric)
pg.types.setTypeParser(1700,numeric)

export function postgres(options:pg.PoolConfig={}) : Driver {
  if(!options.connectionString && (!process.env.PGHOST || !process.env.PGPASSWORD || process.env.PGDATABASE!=='tickets')) throw Error('Missing tickets PostgreSQL configuration')
  const pool=new pg.Pool({max:12,connectionTimeoutMillis:5000,statement_timeout:30000,idle_in_transaction_session_timeout:30000,...options})
  pool.on('error',()=>console.error('PostgreSQL connection lost'))
  return {
    query:(sql,args)=>pool.query(sql,args),
    async exec(sql){await pool.query(sql)},
    async transaction(fn,readOnly){
      const client=await pool.connect()
      let discard=false
      try {
        await client.query(readOnly?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN')
        const result=await fn((sql,values)=>client.query(sql,values))
        await client.query('COMMIT')
        return result
      } catch(e) {
        try { await client.query('ROLLBACK') } catch { discard=true }
        throw e
      } finally { client.release(discard) }
    },
    close:()=>pool.end()
  }
}

export class Database {
  private scope=new AsyncLocalStorage<Query>()
  private driver:Driver
  constructor(driver:Driver){this.driver=driver}
  close(){return this.driver.close()}
  async exec(sql:string) {
    const query=this.scope.getStore()
    if(query) await query(sql,[])
    else await this.driver.exec(sql)
  }
  transaction<T>(fn:()=>Promise<T>,write=true):Promise<T>{
    if(this.scope.getStore())return fn()
    return this.driver.transaction(async query=>{
      // Quota checks and writes must remain atomic across app processes.
      if(write)await query('SELECT pg_advisory_xact_lock(718091)',[])
      return this.scope.run(query,fn)
    },!write)
  }
  prepare(sql:string){
    let i=0
    const text=sql.replaceAll('?',()=>'$'+(++i))
    const query=(args:unknown[])=>(this.scope.getStore()??this.driver.query)(text,args)
    return {
      get:async(...args:unknown[])=>{ const [item]=(await query(args)).rows;return item?row(item):undefined },
      all:async(...args:unknown[])=>(await query(args)).rows.map(row),
      run:async(...args:unknown[])=>({changes:(await query(args)).rowCount??0})
    }
  }
}
