import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createMobileSaveTransfers} from '../tavern-plugin/lib/domain/mobile-save-transfers.js'
test('提示词导出只允许固定JSON文件名，不允许任意JSON下载名称',async()=>{const root=await mkdtemp(join(tmpdir(),'prompts-ticket-'));const api=createMobileSaveTransfers({root,authorize:()=>true});try{const ticket=await api.createDownload({bytes:Buffer.from('{}'),filename:'dsh-tavern-system-prompts.json'},{});assert.equal((await api.status(ticket,{})).filename,'dsh-tavern-system-prompts.json');await assert.rejects(api.createDownload({bytes:Buffer.from('{}'),filename:'other.json'},{}))}finally{await api.close();await rm(root,{recursive:true,force:true})}})

test('下载票据只允许固定静态卡包名，并持久保留独立限额及下载方向',async()=>{
 const root=await mkdtemp(join(tmpdir(),'card-archive-ticket-'))
 const create=()=>createMobileSaveTransfers({root,authorize:()=>true})
 let api=create()
 try{
  const filename='dsh-tavern-card.dshcard', bytes=Buffer.from('card bytes')
  await assert.rejects(api.createDownload({bytes,filename:'another.dshcard'},{}),{code:'TAVERN_MOBILE_TRANSFER_INVALID'})
  await assert.rejects(api.createDownload({bytes:Buffer.alloc(128*1024+1),filename},{}),{code:'TAVERN_MOBILE_TRANSFER_LIMIT'})
  const ticket=await api.createDownload({bytes,filename},{})
  await api.close()
  api=create()
  assert.equal((await api.status(ticket,{})).filename,filename)
  await assert.rejects(api.openUpload(ticket,{}),{code:'TAVERN_MOBILE_TRANSFER_DIRECTION'})
  const artifact=await api.openDownload(ticket,{})
  const chunks=[]
  for await(const part of artifact.stream) chunks.push(part)
  assert.deepEqual(Buffer.concat(chunks),bytes)
 }finally{await api.close();await rm(root,{recursive:true,force:true})}
})
