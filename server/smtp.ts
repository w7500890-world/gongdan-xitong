import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { createTransport } from 'nodemailer'
import ipaddr from 'ipaddr.js'
import type { SmtpSettings } from '../shared/governance.ts'
import type { Database } from './database.ts'
import { HttpError } from './input.ts'

export const email = (value:unknown):value is string => typeof value==='string' && value.length<=254 && /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)
type Config=SmtpSettings & {password:string}
const domain=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
function valid(c:Config) {
  return typeof c.host==='string' && c.host.length<=253 && domain.test(c.host) && !c.host.endsWith('.local') &&
    [465,587,2525].includes(c.port) && typeof c.secure==='boolean' && email(c.from) &&
    typeof c.user==='string' && c.user.length<=254 && !/[\r\n\0]/.test(c.user) && typeof c.password==='string' &&
    c.password.length<=1024 && !!c.user===!!c.password
}
export class Smtp {
  private key:Buffer
  private db:Database
  constructor(db:Database,key:string){
    if(!/^[a-f0-9]{64}$/i.test(key))throw Error('SMTP_SECRET_KEY 必须为 32 字节十六进制密钥')
    this.db=db;this.key=Buffer.from(key,'hex')
  }
  async load(){
    const row=await this.db.prepare('SELECT encrypted FROM smtp_config WHERE id=1').get()
    if(row){
      const b=Buffer.from(String(row.encrypted),'base64')
      const stream=createDecipheriv('aes-256-gcm',this.key,b.subarray(0,12))
      stream.setAuthTag(b.subarray(12,28))
      const config=JSON.parse(Buffer.concat([stream.update(b.subarray(28)),stream.final()]).toString()) as Config
      return {config,source:'database' as const}
    }
    const env=process.env,port=Number(env.SMTP_PORT||465)
    const config={host:env.SMTP_HOST||'',port,user:env.SMTP_USER||'',password:env.SMTP_PASSWORD||'',from:env.SMTP_FROM||'',secure:port===465}
    return {config,source:valid(config)?'environment' as const:'none' as const}
  }
  async save(input:unknown){
    if(input===null){await this.db.exec('DELETE FROM smtp_config WHERE id=1');return}
    if(!input || typeof input!=='object')throw new HttpError(400,'smtpInvalid')
    const {host,port,user,from,secure,password}=input as Config
    const {config:old}=await this.load()
    const unchanged=old.host===host&&old.port===port&&old.secure===secure&&old.user===user
    const next={host,port,user,from,secure,password:(!password&&unchanged)?old.password:password}
    if(!valid(next))throw new HttpError(400,'smtpInvalid')
    const iv=randomBytes(12),stream=createCipheriv('aes-256-gcm',this.key,iv)
    const body=Buffer.concat([stream.update(JSON.stringify(next)),stream.final()])
    const blob=Buffer.concat([iv,stream.getAuthTag(),body]).toString('base64')
    await this.db.prepare('INSERT INTO smtp_config VALUES(1,?) ON CONFLICT(id) DO UPDATE SET encrypted=excluded.encrypted').run(blob)
  }
  async send(item:{to:string;subject:string;text:string}){
    const {config,source}=await this.load()
    if(source==='none')throw Error('SMTP unavailable')
    // Pin the validated address and still authenticate the original name via TLS.
    const addresses=await lookup(config.host,{all:true})
    if(!addresses.length||addresses.some(x=>ipaddr.process(x.address).range()!=='unicast'))throw Error('Non-public SMTP address')
    const smtp=createTransport({host:(addresses.find(a=>a.family===4)??addresses[0]).address,port:config.port,
      secure:config.secure,requireTLS:true,tls:{servername:config.host,rejectUnauthorized:true,minVersion:'TLSv1.2'},
      auth:config.user?{user:config.user,pass:config.password}:undefined,
      connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000,disableFileAccess:true,disableUrlAccess:true})
    try{await smtp.sendMail({...item,from:config.from})}finally{smtp.close()}
  }
}
