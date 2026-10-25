import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { createDialogueCommands, dialogueTarget } from '../tavern-plugin/lib/domain/dialogue-commands.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'
import { appendSessionEvent, sessionEvents } from '../tavern-plugin/lib/domain/session-events.js'
import { nativeOpeningMessageId } from '../tavern-plugin/lib/domain/native-opening.js'
import { repairNativeSurface } from '../tavern-plugin/lib/domain/native-surface-repair.js'
import { planFailedTurnSurface } from '../tavern-plugin/lib/domain/rollback-surface.js'

async function nativeFixture() {
 assert.ok(process.env.DSH_BOOT_MODULE,'DSH_BOOT_MODULE must select pinned native runtime; this test does not skip')
 const require=createRequire(pathToFileURL(process.env.DSH_BOOT_MODULE))
 assert.equal(require('@deepseek-ai/dsh-session/package.json').version,'0.1.5-rc.2')
 const {Session}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)
 const native=Session.create('projection-session')
 const chat={id:'projection-chat',sessionId:native.id,mode:'story',timeline:{schemaVersion:1,branchId:'b',revision:1},suppressedDshTurns:[],messages:[{role:'assistant',greeting:true,turn:1,text:'opening'}]}
 const model={kind:'model',provider:'synthetic',model:'no-model'}
 appendSessionEvent(native,'assistant/message',{turn:1,step:1,message:{id:nativeOpeningMessageId(chat.id),role:'assistant',content:[{type:'text',text:'opening'}],source:model}},{surfaceOp:'append',sourceEventSeqs:[]})
 appendSessionEvent(native,'turn/start',{turn:2})
 appendSessionEvent(native,'user/message',{id:'failed-input',role:'user',content:[{type:'text',text:'original draft'}],source:{kind:'user'}},{surfaceOp:'append'})
 appendSessionEvent(native,'assistant/message',{turn:2,step:1,message:{id:'failed-reply',role:'assistant',content:[{type:'text',text:'partial reply'}],source:model}},{surfaceOp:'append',sourceEventSeqs:[]})
 appendSessionEvent(native,'turn/end',{turn:2,reason:{kind:'error'}})
 return {Session,native,chat}
}
function plan(native,turn=2) { return planFailedTurnSurface({events:sessionEvents(native),nodes:native.surface.nodes,turn}) }
async function indexProject(dependencies) {
 const url=new URL('../tavern-plugin/lib/index.js',import.meta.url),source=await readFile(url,'utf8')
 const start=source.indexOf('  async function projectDialogueCommand('),end=source.indexOf('\n  async function repairNativeStory(',start)
 assert.ok(start>=0&&end>start)
 const build=vm.compileFunction('return '+source.slice(start,end),Object.keys(dependencies),{
  filename:fileURLToPath(url),importModuleDynamically:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER
 })
 return build(...Object.values(dependencies))
}

test('pinned Session: failed cleanup flush stays projecting; restart query durably removes residue without model replay',async t=>{
 const root=await mkdtemp(join(tmpdir(),'dialogue-projection-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const fixture=await nativeFixture(),{Session,chat}=fixture
 let native=fixture.native,db,commands,failFlush=true,flushes=0,genericRepairs=0,executions=0
 const nativePath=join(root,'native.json')
 const saveNative=()=>writeFile(nativePath,JSON.stringify({header:native.header,inheritedEventCount:native.inheritedEventCount??0,events:sessionEvents(native)}))
 await saveNative()
 const project=await indexProject({
  ctx:{get:()=>new Map()},sessionStore:{get:()=>native,flush:async()=>{flushes++;if(failFlush)throw Error('native flush unavailable');await saveNative()}},
  agentRegistry:{resume:()=>assert.fail('native session is already resident')},
  repairNativeStory:async()=>{genericRepairs++;return repairNativeSurface(native,await db.read(chat.id),{repairId:'generic'})},
  updateChat:(...args)=>db.update(...args),readChat:id=>db.read(id),sessionEvents
 })
 function start() {
  commands=createDialogueCommands({read:id=>db.read(id),forSession:()=>db.read(chat.id),update:(...args)=>db.update(...args),session:()=>native,
   recover:async()=>{},project,present:async current=>({text:current.messages.at(-1).text})})
  db=createChatPersistence({store:createChatJournalStore({dataRoot:root}),decorateHeader:commands.decorateHeader})
 }
 start();await db.write(chat)
 const record={requestId:'cleanup',kind:'rollbackTurn',target:dialogueTarget(await db.read(chat.id),native),payload:{}}
 const first=await commands.run(native.id,record,async()=>{
  executions++
  // Crash boundary: Chat and receipt commit, but the persisted native log still
  // has the failed tail. Do not run round-history's in-memory cleanup here.
  await db.update(chat.id,current=>{current.suppressedDshTurns=[2];return current},{source:'rollback.interrupted',dialogueResult:{clearedInput:'original draft',clearedIncompleteTurns:[2]}})
 })
 assert.equal(first.command.status,'projecting')
 assert.equal((await db.read(chat.id)).dialogueCommands.entries.cleanup.status,'projecting')
 const disk=JSON.parse(await readFile(nativePath,'utf8'))
 native=Session.fromRestore(native.id,disk.events,disk.header,disk.inheritedEventCount)
 assert.ok(plan(native),'flush failure must leave the old failed tail on disk')
 start();failFlush=false
 const recovered=await commands.query(native.id,'cleanup')
 assert.equal(recovered.command.status,'completed')
 assert.equal(plan(native),null,'completed must mean no failed-turn residue')
 const saved=JSON.parse(await readFile(nativePath,'utf8'))
 const restored=Session.fromRestore(native.id,saved.events,saved.header,saved.inheritedEventCount)
 assert.equal(plan(restored),null,'the cleanup must survive another disk restore')
 assert.deepEqual(recovered.operationResult,{clearedInput:'original draft',clearedIncompleteTurns:[2]})
 assert.equal(genericRepairs,0,'cleanup receipts must not fall through to generic story repair')
 assert.equal(executions,1)
 const flushed=flushes
 assert.equal((await commands.query(native.id,'cleanup')).command.status,'completed')
 assert.equal(flushes,flushed,'terminal query must not re-project')
})

async function cleanupFixture() {
 const fixture=await nativeFixture(),{chat}=fixture
 const record={requestId:'cleanup',sessionId:chat.sessionId,kind:'rollbackTurn',status:'committed',target:{chatId:chat.id,sessionId:chat.sessionId},result:{clearedIncompleteTurns:[2]}}
 chat.suppressedDshTurns=[2]
 chat.dialogueCommands={schema:1,entries:{cleanup:structuredClone(record)}}
 const {projectDialogueCleanup}=await import('../tavern-plugin/lib/domain/dialogue-projection.js')
 return {...fixture,record,projectDialogueCleanup}
}

test('cleanup is idempotent and retries flush even when an earlier failed flush already cleaned the live Session',async()=>{
 const {native,chat,record,projectDialogueCleanup}=await cleanupFixture()
 let flushes=0
 await assert.rejects(projectDialogueCleanup({session:native,chat,record,flush:async()=>{flushes++;throw Error('flush unavailable')}}),/flush unavailable/)
 assert.equal(plan(native),null)
 const count=sessionEvents(native).length
 assert.equal(await projectDialogueCleanup({session:native,chat,record,flush:async()=>{flushes++}}),true)
 assert.equal(flushes,2)
 assert.equal(sessionEvents(native).length,count,'already-cleared targets must not append another tombstone')
 assert.equal(native.surface.nodes.length,2,'opening and empty cleanup tombstone remain')
})

test('all persisted targets must be suppressed before any native node is changed',async()=>{
 const {native,chat,record,projectDialogueCleanup}=await cleanupFixture()
 record.result.clearedIncompleteTurns=[2,3]
 chat.dialogueCommands.entries.cleanup.result.clearedIncompleteTurns=[2,3]
 const before=structuredClone(sessionEvents(native)),nodes=[...native.surface.nodes]
 await assert.rejects(projectDialogueCleanup({session:native,chat,record,flush:()=>assert.fail('must not flush')}),/尚未.*隐藏/)
 assert.deepEqual(sessionEvents(native),before)
 assert.deepEqual(native.surface.nodes,nodes)
 assert.ok(plan(native),'valid first target must not be partially cleared when another target is unauthorized')
})

for(const mismatch of ['chat','session','receipt','terminal'])test(`foreign or stale ${mismatch} cleanup fails closed`,async()=>{
 const {native,chat,record,projectDialogueCleanup}=await cleanupFixture()
 if(mismatch==='chat')record.target.chatId='another-chat'
 if(mismatch==='session')record.sessionId='another-session'
 if(mismatch==='receipt'){record.result.clearedIncompleteTurns=[3];chat.suppressedDshTurns=[2,3]}
 if(mismatch==='terminal')chat.dialogueCommands.entries.cleanup.status='completed'
 const before=structuredClone(sessionEvents(native))
 await assert.rejects(projectDialogueCleanup({session:native,chat,record,flush:()=>assert.fail('must not flush')}),/不匹配/)
 assert.deepEqual(sessionEvents(native),before)
})

for(const turns of [null,[0],[-1],['2'],[1.5]])test(`invalid cleanup targets ${JSON.stringify(turns)} do not mutate native state`,async()=>{
 const {native,chat,record,projectDialogueCleanup}=await cleanupFixture()
 record.result.clearedIncompleteTurns=turns
 const before=structuredClone(sessionEvents(native))
 await assert.rejects(projectDialogueCleanup({session:native,chat,record,flush:()=>assert.fail('must not flush')}),/无效/)
 assert.deepEqual(sessionEvents(native),before)
})

test('a native cleanup that leaves residue cannot be acknowledged or flushed',async()=>{
 const {native,chat,record,projectDialogueCleanup}=await cleanupFixture()
 Object.defineProperty(native,'append',{value:()=>undefined,configurable:true})
 try {
  await assert.rejects(projectDialogueCleanup({session:native,chat,record,flush:()=>assert.fail('residue must fail before flush')}),/残留/)
  assert.ok(plan(native))
 } finally {delete native.append}
})

for(const result of [undefined,{clearedIncompleteTurns:[]}])test(`index preserves generic repair for ${result?'empty':'absent'} cleanup results`,async()=>{
 const {native}=await nativeFixture()
 let repairs=0,flushes=0
 const project=await indexProject({ctx:{get:()=>new Map()},sessionStore:{get:()=>native,flush:async()=>{flushes++}},
  agentRegistry:{resume:()=>assert.fail('already resident')},repairNativeStory:async()=>{repairs++;return {applied:false}},
  readChat:async()=>null,sessionEvents})
 await project(native.id,'unused',{kind:'saveBodyEdit',result})
 assert.equal(repairs,1)
 assert.equal(flushes,1)
})
