// Run on the trusted deployment host, never in the web container.
import { execFileSync } from 'node:child_process'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { repository, revision, type Stage } from '../shared/updates.ts'

const stack=process.argv.includes('--stack')
const once=process.argv.includes('--once')
const compose=['compose',...(stack?['--env-file','.data/production.env','-f','compose.stack.yaml']:['-f','compose.yaml'])]
const exec=[...compose,'exec','-T','tickets','node']
const bridge=[...exec,'server/update-bridge.ts']
const gitOptions=['-c','credential.interactive=false','-c','http.followRedirects=false']
const options={windowsHide:true,timeout:60000,maxBuffer:4*1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}}
function run(program:'git'|'docker',args:string[],timeout=60000) {
  return execFileSync(program,args,{...options,timeout,stdio:['ignore','pipe','pipe']}).toString().trim()
}
function git(...args:string[]) { return run('git',[...gitOptions,...args]) }
function docker(...args:string[]) { return run('docker',args) }
function valid(value:unknown):asserts value { if(!value) throw Error('Invalid update state') }
type Job={job:string;current:string;latest:string;phase:'fetching'|'building'}

// Compose can return dependency images too. Pin the target to the live service, never to output order.
export function runningImage(read=docker) {
  const id=read(...compose,'ps','-q','tickets')
  if (!/^[a-f0-9]{12,64}$/.test(id)) throw Error('Expected one running tickets container')
  const format='{{.Config.Image}} {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}'
  const [image,previous,project,service]=read('inspect','--type','container','--format',format,id).split(' ')
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project) || service!=='tickets' || image!==`${project}-tickets` || !/^sha256:[a-f0-9]{64}$/.test(previous)) {
    throw Error('Unexpected tickets container labels or image')
  }
  const images=read(...compose,'config','--images','tickets').split(/\r?\n/)
  if (images.filter(name=>name===image).length!==1) throw Error('Expected one matching tickets image in Compose')
  return {image,previous}
}

function snapshot(id:string) {
  mkdirSync('.data/backups',{recursive:true,mode:0o700})
  const path=`.data/backups/${id}.dump`
  const pg=[...compose,'exec','-T','tickets-postgres']
  const fd=openSync(path+'.partial','wx',0o600)
  try {
    execFileSync('docker',[...pg,'pg_dump','-U','tickets_app','-d','tickets','-Fc'],{...options,timeout:300000,stdio:['ignore',fd,'pipe']})
    fsyncSync(fd)
  } finally { closeSync(fd) }
  const input=openSync(path+'.partial','r')
  try {
    execFileSync('docker',[...pg,'pg_restore','--file=/dev/null'],{...options,timeout:300000,stdio:[input,'ignore','pipe']})
  } finally { closeSync(input) }
  renameSync(path+'.partial',path)
}

function build(commit:string,tag:string) {
  // Changes to the trusted build/host boundary require an operator review.
  git('diff','--exit-code','--quiet','HEAD',commit,'--','Dockerfile','.dockerignore','.gitattributes','compose.yaml','compose.stack.yaml','scripts/updater.ts','deploy/init-postgres.sql')
  const input=execFileSync('git',['archive','--format=tar',commit,'Dockerfile','.dockerignore','package.json','package-lock.json',
    'tsconfig.json','vite.config.ts','web','admin','shared','server','tests','scripts/preview-client.ts'],
    {...options,maxBuffer:64*1024*1024,stdio:['ignore','pipe','pipe']})
  execFileSync('docker',['build','--target','production','--build-arg','VERIFY_UPDATE=1','--build-arg',`TICKETS_REVISION=${commit}`,'-t',tag,'-'],
    {...options,input,timeout:900000,stdio:['pipe','ignore','inherit']})
}

function processJob(task:Job) {
  const {job,current,latest,phase}=task
  valid(typeof job==='string' && /^[0-9a-f-]{36}$/.test(job))
  valid(phase==='fetching' || phase==='building')
  valid(typeof current==='string' && (!current || revision.test(current)))
  valid(phase==='fetching' || (typeof latest==='string' && revision.test(latest)))
  function report(stage:Stage,sha='') {
    console.log(new Date().toISOString(),job,stage,sha)
    docker(...bridge,'report',job,stage,sha)
  }
  let step='fetch'
  try {
    valid(git('remote','get-url','origin')===repository)
    git('fetch','--quiet','--no-tags','--no-recurse-submodules',repository,'refs/heads/main')
    const sha=git('rev-parse','--verify','FETCH_HEAD^{commit}')
    valid(revision.test(sha))
    step='validate'
    git('merge-base','--is-ancestor',current || 'HEAD',sha)
    if (phase==='fetching') return report(current===sha?'current':'ready',sha)
    if (latest!==sha || current===sha) return report('changed',latest)
    step='check running tickets image'
    const {image,previous}=runningImage()
    const candidate=`${image}:commit-${sha}`
    step='build'
    build(sha,candidate)
    step='backup'
    report('backup',sha)
    docker('tag',previous,`${image}:rollback-${job}`)
    snapshot(job)
    step='switch'
    const activate=(tag:string)=>{
      docker('tag',tag,image)
      run('docker',[...compose,'up','-d','--no-deps','--no-build','--pull','never','--force-recreate','--wait','--wait-timeout','100','tickets'],150000)
    }
    report('switching',sha)
    try {
      activate(candidate)
      valid(docker(...exec,'-p','process.env.TICKETS_REVISION')===sha)
    } catch {
      console.error('Health check failed; restoring previous image',job)
      try { activate(previous) } catch { return report('recovery',sha) }
      return report('rolledBack',sha)
    }
    report('installed',sha)
  } catch {
    console.error('Update failed at',step,job)
    report('failed')
    if (once) process.exitCode=1
  }
}

if (import.meta.main) {
  if (process.argv.includes('--check-image')) {
    try { console.log(runningImage().image) }
    catch { console.error('Cannot verify the running tickets image. Check Compose and container labels.'); process.exitCode=1 }
  } else do {
    try {
      const task=JSON.parse(docker(...bridge,'poll')) as Job|null
      if (task) processJob(task)
    } catch {
      console.error(new Date().toISOString(),'Update bridge unavailable. Check Docker and the Compose project.')
      if(once) process.exitCode=1
    }
    if(!once) await delay(10000)
  } while(!once)
}
