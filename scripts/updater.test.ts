import test from 'node:test'
import assert from 'node:assert/strict'
import { runningImage } from './updater.ts'

const id='a'.repeat(64), previous='sha256:'+'b'.repeat(64)
const image='sub2api-tickets-tickets', pg='postgres:18-alpine'
const info=`${image} ${previous} sub2api-tickets tickets`

function inspect(images:string,metadata=info,container=id) {
  return runningImage((...args:string[])=>{
    if (args[0]==='inspect') {
      assert.equal(args.at(-1),id)
      return metadata
    }
    assert.equal(args[0],'compose')
    assert.equal(args.at(-1),'tickets')
    if (args.at(-3)==='ps') return container
    assert.deepEqual(args.slice(-3),['config','--images','tickets'])
    return images
  })
}

test('selects only the running tickets service regardless of dependency order',()=>{
  for (const list of [image,`${pg}\n${image}`,`${image}\r\n${pg}`,`other-tickets\n${pg}\n${image}`]) {
    assert.deepEqual(inspect(list),{image,previous})
  }
})

test('rejects ambiguous, missing, retagged or mismatched targets before any write',()=>{
  for (const list of ['',pg,`${image}:v1`,`${image}\n${image}`]) assert.throws(()=>inspect(list),/matching tickets/)
  for (const ids of ['',`${id}\n${id}`]) assert.throws(()=>inspect(image,info,ids),/one running/)
  for (const invalid of [info.replace(image,pg),info.replace(' tickets',' docs'),info.replace(previous,'bad'),
    info.replace(' sub2api-tickets ',' wrong-project '),info.replace(image,`${image}:v1`)]) {
    assert.throws(()=>inspect(image,invalid),/Unexpected tickets/)
  }
})
