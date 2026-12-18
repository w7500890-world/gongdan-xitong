import { randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'

mkdirSync('.data',{ recursive:true,mode:0o700 })
const key = () => randomBytes(32).toString('hex')
const password = () => randomBytes(24).toString('base64url')+'A1!'
const settings = {
  SUB2API_EMAIL:`operator-${key().slice(0,10)}@tickets.local`,
  SUB2API_PASSWORD:password(), ADMIN_PASSWORD:password(),
  POSTGRES_PASSWORD:key(), REDIS_PASSWORD:key(), JWT_SECRET:key(), TOTP_ENCRYPTION_KEY:key(),
}
writeFileSync('.data/production.env',Object.entries(settings).map(([k,v])=>`${k}=${v}\n`).join(''),{flag:'wx',mode:0o600})
console.log('Created .data/production.env. Keep it private and back it up separately.')
