import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { Database, postgres, type Driver } from '../server/database.ts'
import { Store } from '../server/store.ts'

let embedded:PGlite
export async function isolated(){
  const connectionString=process.env.TEST_POSTGRES_URL
  const schema='test_'+randomUUID().replaceAll('-','')
  if(connectionString){
    const driver=postgres({connectionString,options:`-c search_path=${schema}`})
    await driver.exec('CREATE SCHEMA '+schema)
    return new Database({...driver,async close(){
      try{await driver.exec('DROP SCHEMA '+schema+' CASCADE')}finally{await driver.close()}
    }})
  }
  embedded??=new PGlite()
  const pg=embedded
  await pg.exec('CREATE SCHEMA '+schema+'; SET search_path TO '+schema)
  const driver:Driver={
    async query(sql,values){
      const {rows,affectedRows}=await pg.query(sql,values)
      return {rows:rows as never[],rowCount:affectedRows??0}
    },
    async exec(sql){await pg.exec(sql)},
    transaction:fn=>pg.transaction(tx=>fn(async(sql,values)=>{
      if(!values.length&&sql.includes(';')){await tx.exec(sql);return {rows:[],rowCount:0}}
      const {rows,affectedRows}=await tx.query(sql,values)
      return {rows:rows as never[],rowCount:affectedRows??0}
    })),
    async close(){await pg.exec('DROP SCHEMA '+schema+' CASCADE')}
  }
  return new Database(driver)
}
export const testStore=async()=>Store.open(await isolated(),'qa_owner','a'.repeat(64))
