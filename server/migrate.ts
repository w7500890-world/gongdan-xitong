import type { Database } from './database.ts'

// Offline source only. The caller runs schema creation, import and the marker in one PG transaction.
export async function importSQLite(db:Database,path:string){
  const { DatabaseSync }=await import('node:sqlite')
  const old=new DatabaseSync(path,{readOnly:true})
  try {
    old.exec('BEGIN')
    if(old.prepare('PRAGMA integrity_check').get()?.integrity_check!=='ok'||old.prepare('PRAGMA foreign_key_check').get())throw Error('旧数据库校验失败')
    const identities=new Set(['staff','messages','files','notes','audit','snippets','access_rules','notices','mail_jobs'])
    // Never replay deployment jobs or carry remembered devices over an entry/account change.
    for(const table of ['staff','tickets','messages','files','customer_flags','ops','watches','notes','audit','snippets','policy',
      'quota_defaults','access_rules','ticket_origin','customer_logouts','notify_config','notices','mail_jobs','overdue_sent']){
      const fields=old.prepare(`PRAGMA table_info(${table})`).all().map(r=>String(r.name))
      if(!fields.length || fields.some(x=>!/^\w+$/.test(x)))throw Error('旧表结构不兼容：'+table)
      const insert=db.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES(${fields.map(()=>'?').join(',')})`)
      let count=0
      for(const row of old.prepare(`SELECT * FROM ${table}`).iterate()){
        await insert.run(...fields.map(k=>row[k] instanceof Uint8Array?Buffer.from(row[k]):row[k]))
        count++
      }
      const copied=await db.prepare(`SELECT count(*) n FROM ${table}`).get()
      if(Number(copied?.n)!==count)throw Error('导入数量异常：'+table)
      if(identities.has(table)) await db.exec(`SELECT setval(pg_get_serial_sequence('${table}','id'),greatest(1,coalesce(max(id),0)+1),false) FROM ${table}`)
      console.log('Imported',table,count)
    }
  }finally{old.close()}
}
