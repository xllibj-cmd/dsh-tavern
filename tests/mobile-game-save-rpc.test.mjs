import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
test('real phone RPC streams authenticated save, previews, imports once and preserves prose/worldbook on export',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mobile-save-rpc-'))
 try{
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/mobile-game-save-roundtrip.mjs',import.meta.url))],{env:{...process.env,DSH_HOME:root},encoding:'utf8',timeout:20000})
  assert.ifError(r.error);assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/MOBILE_SAVE_ROUNDTRIP_PASSED/)
 }finally{await rm(root,{recursive:true,force:true})}
})

test('real phone import publishes a new declarative story and re-export preserves opening variables and name',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mobile-save-declarative-'))
 try{
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/mobile-game-save-roundtrip.mjs',import.meta.url))],{env:{...process.env,DSH_HOME:root,MOBILE_SAVE_DECLARATIVE:'1'},encoding:'utf8',timeout:20000})
  assert.ifError(r.error);assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/MOBILE_SAVE_ROUNDTRIP_PASSED/)
 }finally{await rm(root,{recursive:true,force:true})}
})

test('real phone RPC imports and re-exports a pinned script with separate current and history cursors',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mobile-save-script-'))
 try{
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/mobile-game-save-roundtrip.mjs',import.meta.url))],{env:{...process.env,DSH_HOME:root,MOBILE_SAVE_SCRIPT:'1'},encoding:'utf8',timeout:20000})
  assert.ifError(r.error);assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/MOBILE_SAVE_ROUNDTRIP_PASSED/)
 }finally{await rm(root,{recursive:true,force:true})}
})

test('real backend restart repairs published workspace pending without replaying import',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mobile-save-restart-'))
 try {
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/mobile-game-save-roundtrip.mjs',import.meta.url))],{env:{...process.env,DSH_HOME:root,MOBILE_SAVE_RESTART_REPAIR:'1'},encoding:'utf8',timeout:20000})
  assert.ifError(r.error);assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/MOBILE_SAVE_ROUNDTRIP_PASSED/)
 } finally {await rm(root,{recursive:true,force:true})}
})

test('pinned V3 import preserves nonzero original inherited cut and own-seq boundaries without creating an Agent',async()=>{
 const root=await mkdtemp(join(tmpdir(),'mobile-save-cut-'))
 try {
  const r=spawnSync(process.execPath,[fileURLToPath(new URL('./fixtures/mobile-game-save-roundtrip.mjs',import.meta.url))],{env:{...process.env,DSH_HOME:root,MOBILE_SAVE_SEEDED_CUT:'1'},encoding:'utf8',timeout:20000})
  assert.ifError(r.error);assert.equal(r.status,0,r.stdout+r.stderr);assert.match(r.stdout,/MOBILE_SAVE_ROUNDTRIP_PASSED/)
 } finally {await rm(root,{recursive:true,force:true})}
})

// Adapter safety tests use a real temporary disk/journal, never a user profile.
const plan = { requestId: 'adapter-request', digest: 'a'.repeat(64), targets: {
 chatId: 'chat-mobile-12345678-1234-4234-8234-123456789012',
 sessionId: 'session-mobile-12345678-1234-4234-8234-123456789012',
 cardPath: 'cards/mobile-chat-mobile-12345678-1234-4234-8234-123456789012.json' } }
async function adapterFixture(t) {
 const fs = await import('node:fs/promises')
 const root = await mkdtemp(join(tmpdir(), 'mobile-adapter-'))
 t.after(() => rm(root, { recursive: true, force: true }))
 const calls = []; let chat, links = {}, index = { chats: [] }, active = false, attachFailure = false
 const paths = () => ({cardWorking:join(root,'card.json'),cardOriginal:join(root,'original-card.json'),
  bookWorking:join(root,'book.json'),bookOriginal:join(root,'original-book.json'),
  nativeDirectory:join(root,'native'),nativeFile:join(root,'native/session.jsonl')})
 const store = {
  async read(id) { try { return JSON.parse(await fs.readFile(join(root,id+'.json'),'utf8')) } catch(e) { if(e.code==='ENOENT') return null; throw e } },
  async write(id,value) {
   const fd=await fs.open(join(root,id+'.tmp'),'w',0o600)
   try { await fd.writeFile(JSON.stringify(value)); await fd.sync() } finally {await fd.close()}
   await fs.rename(join(root,id+'.tmp'),join(root,id+'.json'))
  }
 }
 const {createTavernConversationRegistry}=await import('../tavern-plugin/lib/domain/tavern-conversation-registry.js')
 const registry=createTavernConversationRegistry({store:{
  readLinks:async()=>links,updateLinks:async mutate=>{const next=await mutate(links);if(next!==undefined)links=next;return links},
  readIndex:async()=>index,updateIndex:async mutate=>{const next=await mutate(index);if(next!==undefined)index=next;return index},
  readChat:async()=>chat,writeChat:async value=>{chat=value;return value},removeChat:async()=>{chat=undefined}
 }})
 const deps = {store,paths,readChat:async()=>chat,readLinks:async()=>links,readIndex:async()=>index,
  isActive:async()=>active,removeChat:async id=>{calls.push('removeChat');await registry.remove(id)},
  unbind:async()=>{calls.push('unbind');await fs.access(paths().cardWorking)},
  detach:async()=>{calls.push('detach')},attach:async()=>{calls.push('attach');if(attachFailure)throw Error('workspace unavailable');return true}}
 const {createMobileSaveImportAdapter}=await import('../tavern-plugin/lib/domain/mobile-save-import-adapter.js')
 const create=overrides=>createMobileSaveImportAdapter({...deps,...overrides})
 return {fs,root,paths,store,calls,create,
  setChat(value){chat=value},setLinks(value){links=value},registration(){return structuredClone({links,index,chat})},setIndex(value){index=value},setActive(value){active=value},setAttachFailure(value){attachFailure=value},
  publish(){links={[plan.targets.sessionId]:plan.targets.chatId};index={chats:[{id:plan.targets.chatId,cardPath:plan.targets.cardPath}]}},
  ownChat(){chat={id:plan.targets.chatId,sessionId:plan.targets.sessionId,cardPath:plan.targets.cardPath,
   mobileSaveImport:{requestId:plan.requestId,digest:plan.digest}}}
 }
}

test('adapter never confirms publication from index/links when Chat is missing',async t=>{
 const f=await adapterFixture(t);f.publish()
 await assert.rejects(f.create().isPublished(plan),{code:'TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE'})
 assert.deepEqual(f.calls,[])
})

async function stageOwned(f,adapter,{hasBook=true}={}) {
 await adapter.prepare(plan,{cardKind:'text',hasBook})
 f.ownChat()
 await adapter.createNative(plan,async()=>{await f.fs.writeFile(f.paths().nativeFile,'native data');return{saved:true}})
 await adapter.createResource(plan,'card',async()=>{
  await f.fs.writeFile(f.paths().cardWorking,'card',{flag:'wx'})
  await f.fs.writeFile(f.paths().cardOriginal,'original',{flag:'wx'})
 })
 if(hasBook) await adapter.createResource(plan,'book',async()=>{
  await f.fs.writeFile(f.paths().bookWorking,'book',{flag:'wx'})
  await f.fs.writeFile(f.paths().bookOriginal,'original book',{flag:'wx'})
 })
}

test('adapter persists per-resource receipts and cleans only verified own targets after restart',async t=>{
 const f=await adapterFixture(t), adapter=f.create()
 await stageOwned(f,adapter)
 await f.fs.writeFile(join(f.root,'incoming.dshsave'),'incoming')
 await f.fs.writeFile(join(f.root,'old-game'),'old')
 f.publish();assert.equal(await adapter.isPublished(plan),true)
 // A published game is never a cleanup candidate.
 await assert.rejects(adapter.cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE'})
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
})

test('foreign or changed resources block ALL cleanup before any deletion',async t=>{
 const f=await adapterFixture(t),adapter=f.create()
 await stageOwned(f,adapter)
 await f.fs.writeFile(f.paths().bookOriginal,'FOREIGN_OWNER')
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.deepEqual(f.calls,[])
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
 assert.equal(await f.fs.readFile(f.paths().bookOriginal,'utf8'),'FOREIGN_OWNER')
})

test('a partial resource without its durable receipt is retained, not guessed owned',async t=>{
 const f=await adapterFixture(t),adapter=f.create()
 await adapter.prepare(plan,{cardKind:'text',hasBook:false});f.ownChat()
 await assert.rejects(adapter.createResource(plan,'card',async()=>{
  await f.fs.writeFile(f.paths().cardWorking,'partial',{flag:'wx'});throw Error('effect before receipt')
 }))
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'partial')
 assert.deepEqual(f.calls,[])
})

test('activity is checked before any cleanup including unbind/removeChat',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 f.setActive(true)
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_ACTIVE'})
 assert.deepEqual(f.calls,[])
 assert.equal(await f.fs.readFile(f.paths().nativeFile,'utf8'),'native data')
})

test('cleanup before card publication skips unbind, removes owned Chat/native, and is restart-idempotent',async t=>{
 const f=await adapterFixture(t),adapter=f.create()
 await adapter.prepare(plan,{cardKind:'text',hasBook:false});f.ownChat()
 await adapter.createNative(plan,()=>f.fs.writeFile(f.paths().nativeFile,'partial native'))
 await f.fs.writeFile(join(f.root,'incoming.dshsave'),'incoming')
 await f.create().cleanup(plan)
 assert.deepEqual(f.calls,['removeChat','detach'])
 await f.create().cleanup(plan)
 assert.equal(await f.fs.readFile(join(f.root,'incoming.dshsave'),'utf8'),'incoming')
})

test('workspace failure leaves a durable repair pending, then restart repairs without re-import/cleanup',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter);f.publish();f.setAttachFailure(true)
 assert.deepEqual(await adapter.repairWorkspace(plan),{pending:true})
 assert.equal((await f.store.read(plan.requestId)).workspace.state,'pending')
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
 f.setAttachFailure(false)
 assert.deepEqual(await f.create().repairWorkspace(plan),{pending:false})
 assert.equal((await f.store.read(plan.requestId)).workspace.state,'attached')
 assert.deepEqual(f.calls,['attach','attach'])
 assert.deepEqual(await f.create().repairWorkspace(plan),{pending:false})
 assert.deepEqual(f.calls,['attach','attach'])
})

test('unpublished verified resources clean exactly their files, preserving archives and extra original variants',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 await f.fs.writeFile(join(f.root,'incoming.dshsave'),'incoming')
 await f.fs.writeFile(join(f.root,'original-card.png'),'FOREIGN_VARIANT')
 await f.create().cleanup(plan)
 assert.deepEqual(f.calls,['unbind','removeChat','detach'])
 for(const key of ['cardWorking','cardOriginal','bookWorking','bookOriginal','nativeDirectory']) await assert.rejects(f.fs.access(f.paths()[key]),{code:'ENOENT'})
 assert.equal(await f.fs.readFile(join(f.root,'incoming.dshsave'),'utf8'),'incoming')
 assert.equal(await f.fs.readFile(join(f.root,'original-card.png'),'utf8'),'FOREIGN_VARIANT')
 await f.create().cleanup(plan)
})

test('a native directory with a different owner marker blocks all cleanup',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 await f.fs.writeFile(join(f.paths().nativeDirectory,'.mobile-save-import-owner.json'),'{"requestId":"other"}')
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.deepEqual(f.calls,[])
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
})

test('missing ownership journal never authorizes deletion of existing targets',async t=>{
 const f=await adapterFixture(t)
 await f.fs.writeFile(f.paths().cardOriginal,'FOREIGN')
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.equal(await f.fs.readFile(f.paths().cardOriginal,'utf8'),'FOREIGN')
 assert.deepEqual(f.calls,[])
})

test('lost resource receipt keeps the file even when effect completed successfully',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await adapter.prepare(plan,{cardKind:'text',hasBook:false})
 const faultStore={...f.store,write:async(id,value)=>{
  if(value.resources.card.phase==='owned')throw Error('durable receipt unavailable')
  await f.store.write(id,value)
 }}
 await assert.rejects(f.create({store:faultStore}).createResource(plan,'card',async()=>{
  await f.fs.writeFile(f.paths().cardWorking,'card',{flag:'wx'});await f.fs.writeFile(f.paths().cardOriginal,'original',{flag:'wx'})
 }))
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
 assert.deepEqual(f.calls,[])
})

for(const change of ['digest','native','card']) test(`published snapshot with missing/mismatched ${change} cannot complete`,async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter);f.publish()
 if(change==='digest')f.setChat({id:plan.targets.chatId,sessionId:plan.targets.sessionId,cardPath:plan.targets.cardPath,mobileSaveImport:{requestId:plan.requestId,digest:'b'.repeat(64)}})
 if(change==='native')await f.fs.rm(f.paths().nativeFile)
 if(change==='card')await f.fs.rm(f.paths().cardOriginal)
 await assert.rejects(f.create().isPublished(plan),{code:'TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE'})
 assert.deepEqual(f.calls,[])
})

test('unbind errors are retained as real cleanup failures, with all data preserved',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 await assert.rejects(f.create({unbind:async()=>{throw Error('binding storage error')}}).cleanup(plan),/binding storage error/)
 assert.deepEqual(f.calls,[])
 assert.equal(await f.fs.readFile(f.paths().nativeFile,'utf8'),'native data')
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
})

test('completed attached games are not revalidated against immutable import fingerprints after normal edits',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter);f.publish()
 await adapter.repairWorkspace(plan)
 await f.fs.writeFile(f.paths().cardWorking,'ordinary post-import edit')
 assert.deepEqual(await f.create().repairWorkspace(plan),{pending:false})
 assert.deepEqual(f.calls,['attach'])
})

test('workspace compensation cannot delete or claim completion when publication has become uncertain',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter);f.publish()
 await f.fs.rm(f.paths().nativeFile)
 assert.deepEqual(await f.create().repairWorkspace(plan),{pending:true})
 assert.equal((await f.store.read(plan.requestId)).workspace.state,'pending')
 assert.deepEqual(f.calls,[])
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
})

test('publication also rejects a mismatched indexed card identity and empty native file',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter);f.publish()
 f.setIndex({chats:[{id:plan.targets.chatId,cardPath:'cards/foreign.json'}]})
 await assert.rejects(adapter.isPublished(plan),{code:'TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE'})
 f.publish();await f.fs.writeFile(f.paths().nativeFile,'')
 await assert.rejects(adapter.isPublished(plan),{code:'TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE'})
})

test('malformed nested ownership receipts cannot authorize cleanup',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 const record=await f.store.read(plan.requestId)
 record.native.untrustedPath='/not-a-target'
 await f.store.write(plan.requestId,record)
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.deepEqual(f.calls,[])
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
})

test('resource identity is inode plus digest, not same content or filename alone',async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 await f.fs.rename(f.paths().cardOriginal,join(f.root,'original-owned-away'))
 await f.fs.writeFile(f.paths().cardOriginal,'original',{flag:'wx'})
 await assert.rejects(f.create().cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.deepEqual(f.calls,[])
})

for(const half of ['sessions-only','index-only']) test(`recoverAll cleans proven own ${half} publication through real adapter/registry without stage replay`,async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 const foreignLinks={'unrelated-session':'unrelated-chat'},foreignRow={id:'unrelated-chat',cardPath:'cards/old.json'}
 f.setLinks({...foreignLinks,...(half==='sessions-only'?{[plan.targets.sessionId]:plan.targets.chatId}:{})})
 f.setIndex({chats:[foreignRow,...(half==='index-only'?[{id:plan.targets.chatId,cardPath:plan.targets.cardPath}]:[])]})
 await f.fs.writeFile(join(f.root,'incoming.dshsave'),'SOURCE_ARCHIVE')
 const {createMobileSaveImport,MOBILE_SAVE_IMPORT_FORMAT}=await import('../tavern-plugin/lib/domain/mobile-save-import.js')
 const record={format:MOBILE_SAVE_IMPORT_FORMAT,version:1,request:{requestId:plan.requestId,ticket:'12345678-1234-4234-8234-123456789012',digest:plan.digest,options:{}},
  targets:plan.targets,phase:'native',summaries:{validate:null,resources:null,history:null,native:null},failure:null,cleanup:{state:'not-needed'}}
 const store={read:id=>f.store.read('import-'+id),write:(id,value)=>f.store.write('import-'+id,value),list:async()=>[plan.requestId]}
 await store.write(plan.requestId,record)
 const noReplay=()=>assert.fail('recovery must not replay model/resources/native/publish')
 const coordinator=createMobileSaveImport({store,makeIds:noReplay,validate:noReplay,resources:noReplay,history:noReplay,native:noReplay,publish:noReplay,
  isPublished:plan=>adapter.isPublished(plan),cleanup:plan=>adapter.cleanup(plan)})
 assert.deepEqual(await coordinator.recoverAll(),[plan.requestId])
 const result=await coordinator.query(plan.requestId)
 assert.equal(result.phase,'failed')
 assert.equal(result.failure.code,'TAVERN_MOBILE_IMPORT_INTERRUPTED')
 assert.equal(result.cleanup.state,'completed')
 assert.deepEqual(f.registration(),{links:foreignLinks,index:{chats:[foreignRow]},chat:undefined})
 for(const key of ['cardWorking','cardOriginal','bookWorking','bookOriginal','nativeDirectory'])await assert.rejects(f.fs.access(f.paths()[key]),{code:'ENOENT'})
 assert.equal(await f.fs.readFile(join(f.root,'incoming.dshsave'),'utf8'),'SOURCE_ARCHIVE')
 assert.deepEqual(f.calls,['unbind','removeChat','detach'])
 assert.deepEqual(await coordinator.recover(plan.requestId),result)
})

for(const conflict of ['foreign-target-mapping','foreign-alias','foreign-index-card']) test(`half-publication cleanup refuses ${conflict} before any effects`,async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 f.setLinks(conflict==='foreign-target-mapping'?{[plan.targets.sessionId]:'foreign-chat'}:
  conflict==='foreign-alias'?{[plan.targets.sessionId]:plan.targets.chatId,'foreign-session':plan.targets.chatId}:{})
 f.setIndex({chats:conflict==='foreign-target-mapping'?[{id:plan.targets.chatId,cardPath:plan.targets.cardPath}]:
  conflict==='foreign-index-card'?[{id:plan.targets.chatId,cardPath:'cards/foreign.json'}]:[]})
 const before=f.registration()
 await assert.rejects(adapter.isPublished(plan),{code:'TAVERN_MOBILE_IMPORT_PUBLICATION_INCOMPLETE'})
 await assert.rejects(adapter.cleanup(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.deepEqual(f.registration(),before);assert.deepEqual(f.calls,[])
 assert.equal(await f.fs.readFile(f.paths().nativeFile,'utf8'),'native data')
 assert.equal(await f.fs.readFile(f.paths().cardWorking,'utf8'),'card')
})

for(const half of ['sessions-only','index-only']) test(`previously blocked ${half} record now reaches cleanup completed, not permanent blocked`,async t=>{
 const f=await adapterFixture(t),adapter=f.create();await stageOwned(f,adapter)
 f.setLinks(half==='sessions-only'?{[plan.targets.sessionId]:plan.targets.chatId}:{})
 f.setIndex({chats:half==='index-only'?[{id:plan.targets.chatId,cardPath:plan.targets.cardPath}]:[]})
 const {createMobileSaveImport,MOBILE_SAVE_IMPORT_FORMAT}=await import('../tavern-plugin/lib/domain/mobile-save-import.js')
 const store={read:id=>f.store.read('blocked-'+id),write:(id,value)=>f.store.write('blocked-'+id,value),list:async()=>[plan.requestId]}
 await store.write(plan.requestId,{format:MOBILE_SAVE_IMPORT_FORMAT,version:1,
  request:{requestId:plan.requestId,ticket:'12345678-1234-4234-8234-123456789012',digest:plan.digest,options:{}},targets:plan.targets,
  phase:'failed',summaries:{validate:null,resources:null,history:null,native:null},failure:{code:'TAVERN_MOBILE_IMPORT_PUBLICATION_UNKNOWN'},cleanup:{state:'blocked'}})
 const noReplay=()=>assert.fail('no retry/replay on recovery')
 const coordinator=createMobileSaveImport({store,makeIds:noReplay,validate:noReplay,resources:noReplay,history:noReplay,native:noReplay,publish:noReplay,
  isPublished:plan=>adapter.isPublished(plan),cleanup:plan=>adapter.cleanup(plan)})
 await coordinator.recoverAll()
 const record=await coordinator.query(plan.requestId)
 assert.equal(record.phase,'failed');assert.equal(record.cleanup.state,'completed')
 assert.deepEqual(f.registration(),{links:{},index:{chats:[]},chat:undefined})
 assert.deepEqual(f.calls,['unbind','removeChat','detach'])
})

test('hasReservation validates the owner companion and book intent; no owner tombstone cannot hide foreign resources',async t=>{
 const f=await adapterFixture(t),adapter=f.create()
 assert.equal(await adapter.hasReservation(plan),false)
 await adapter.prepare(plan,{cardKind:'text',hasBook:false})
 assert.equal(await adapter.hasReservation(plan),true)
 assert.equal(await adapter.hasReservation(plan,'card'),true)
 assert.equal(await adapter.hasReservation(plan,'book'),false)
 const row=await f.store.read(plan.requestId)
 row.targets.cardPath='cards/foreign.json';await f.store.write(plan.requestId,row)
 await assert.rejects(adapter.hasReservation(plan),{code:'TAVERN_MOBILE_IMPORT_OWNERSHIP'})
 assert.deepEqual(f.calls,[])
})
