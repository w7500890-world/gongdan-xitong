import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'

mkdirSync('.data',{ recursive:true,mode:0o700 })
const key = () => randomBytes(32).toString('hex')
const password = () => randomBytes(24).toString('base64url')+'A1!'
const existing=process.argv.includes('--existing-site')
let revision=''
try{revision=execFileSync('git',['rev-parse','--verify','HEAD'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()}catch{}
const tickets={
  TICKETS_ADMIN:'desk_'+key().slice(0,14),TICKETS_ADMIN_PATH:'admin-'+key().slice(0,24),ADMIN_PASSWORD:password(),
  TICKETS_PG_ROOT_PASSWORD:key(),TICKETS_PG_PASSWORD:key(),SMTP_SECRET_KEY:key(),TICKETS_REVISION:revision,
}
const settings = existing?{...tickets,SUB2API_API_BASE:'',CLIENT_TRUSTED_PROXY:''}:{
  ...tickets,
  SUB2API_EMAIL:`operator-${key().slice(0,10)}@tickets.local`,
  SUB2API_PASSWORD:password(),
  POSTGRES_PASSWORD:key(), REDIS_PASSWORD:key(), JWT_SECRET:key(), TOTP_ENCRYPTION_KEY:key(),
}
const path=existing?'.env':'.data/production.env'
writeFileSync(path,Object.entries(settings).map(([k,v])=>`${k}=${v}\n`).join(''),{flag:'wx',mode:0o600})
console.log(`Created ${path}. Keep it private and back it up separately.`)
