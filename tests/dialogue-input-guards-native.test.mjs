import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import vm from 'node:vm'
import { createDialogueCommands, dialogueTarget } from '../tavern-plugin/lib/domain/dialogue-commands.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { sessionEvents } from '../tavern-plugin/lib/domain/session-events.js'
import { userMessageForTurn } from '../tavern-plugin/lib/domain/session-turn-input.js'

async function installGuards(h,commands,readChat,trace) {
 const url=new URL('../tavern-plugin/lib/index.js',import.meta.url),source=await readFile(url,'utf8')
 let start=source.indexOf('  // Phone command step admission.')
 if(start<0)start=source.indexOf("  if (mobileBasic) ctx.on('agent/pre-step', (payload, next) => phoneWork(")
 const end=source.indexOf('\n  // ---------- 模型可选工具',start)
 assert.ok(start>=0&&end>start)
 const deps={mobileBasic:true,ctx:h.ctx,phoneWork:fn=>fn(),backgroundAgentRunner:{requestContext:()=>null},
  chatForSession:readChat,assertMobileChat:async()=>{},dialogueCommands:{assertInput(chat,message){trace.push(message?.source||null);return commands.assertInput(chat,message)}},userMessageForTurn}
 const build=vm.compileFunction('return (async()=>{'+source.slice(start,end)+'})()',Object.keys(deps),{
  filename:fileURLToPath(url),importModuleDynamically:vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER})
 await build(...Object.values(deps))
}
function input(kind,id) {
 return {id:randomUUID(),role:'user',content:[{type:'text',text:'synthetic guard acceptance input'}],
  source:kind==='regenBody'?{kind:'plugin',plugin:'dsh-tavern-regen',regenerationId:'generation'}:{kind:'user',rpcId:id}}
}
async function host(t, { retry = false, historical = false } = {}) {
 assert.ok(process.env.DSH_BOOT_MODULE,'Pinned native guard tests must execute, never skip')
 const bootUrl=pathToFileURL(process.env.DSH_BOOT_MODULE)
 const {boot}=await import(bootUrl.href)
 const {LlmAdapter}=await import(new URL('../../dsh-llm/lib/index.js',bootUrl))
 const root=await mkdtemp(join(tmpdir(),'dialogue-guard-native-')),config=join(root,'host.yml')
 const packages=['dsh-system-prompt','dsh-tools','dsh-agent','dsh-llm','dsh-session','dsh-session-projection','dsh-token-meter','dsh-commands','dsh-agent-loop']
 await writeFile(config,packages.map(name=>'- id: '+name+'\n  name: '+new URL('../../'+name+'/lib/index.js',bootUrl).href+'\n').join(''))
 const ctx=await boot('dialogue-guard-native-test',config),requests=[]
 class Model extends LlmAdapter {
  async resolveModel(provider,id){return {provider,id,name:id,context:{contextWindow:64000}}}
  async *stream(input){
   requests.push({purpose:input.purpose,messages:structuredClone(input.messages)})
   if (retry && requests.length === 1) {
    yield {type:'finish',reason:{kind:'error',failure:{message:'synthetic retryable failure',code:'TRANSPORT'}}}
    return
   }
   yield {type:'block-start',index:0,blockType:'text'}
   yield {type:'block-end',index:0,block:{type:'text',text:'Synthetic guard reply.'}}
   yield {type:'finish',reason:{kind:'stop'}}
  }
 }
 ctx.llm.registerAdapter(['initialization-fixture'],new Model())
 if (retry) ctx.on('agent/request-error',async()=>({kind:'retry'}))
 const sessionId='opening-session'
 let seed
 if (historical) {
  const {Session}=await import(new URL('../../dsh-session/lib/index.js',bootUrl))
  const before=Session.create(sessionId,undefined,{id:sessionId,version:3,createdAt:1,isSeeded:false})
  before.append('turn/start',{turn:1})
  before.append('user/message',{id:'historical-input',role:'user',content:[{type:'text',text:'HISTORICAL_INPUT_MUST_REMAIN_CONTEXT'}],source:{kind:'user',rpcId:'old-history-command'}},{surfaceOp:'append'})
  before.append('assistant/message',{turn:1,step:1,stream:[],message:{id:'historical-reply',role:'assistant',content:[{type:'text',text:'Historic answer'}],source:{kind:'model',provider:'initialization-fixture',model:'text'}}},{surfaceOp:'append'})
  before.append('turn/end',{turn:1,reason:{kind:'completed'}})
  seed=structuredClone(before.snapshotEvents())
 }
 const handle=await ctx.agents.create({sessionId,...(seed?{seed,meta:{isSeeded:false},inheritedEventCount:0}:{}),agentOptions:{provider:'initialization-fixture',model:'text'}})
 t.after(async()=>{await handle.dispose();await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})})
 return {ctx,requests,input:{sessionId},target:{agent:handle.agent,session:handle.agent.session}}
}
async function activeCommand(t,kind,options={}) {
 const h=await host(t,options),errors=[],trace=[]
 let stored,db
 const commands=createDialogueCommands({read:id=>db.read(id),forSession:()=>db.read('c'),update:(...args)=>db.update(...args),session:()=>h.target.session,
  recover:async()=>{},project:async()=>{},present:async()=>({})})
 db=createChatPersistence({decorateHeader:commands.decorateHeader,store:{read:async()=>structuredClone(stored),remove:async()=>{},update:async(_id,mutate)=>{
  const next=await mutate(structuredClone(stored));if(next===undefined)return;stored=structuredClone(next);return structuredClone(next)
 }}})
 await db.write({id:'c',sessionId:h.input.sessionId,mode:'story',timeline:{branchId:'b',revision:1},regenRecovery:{id:'generation'},messages:[{role:'assistant',turn:1,text:'before'}]})
 if(options.historical)await db.update('c',chat=>{
  chat.dialogueCommands={schema:1,entries:{
   'old-history-command':{requestId:'old-history-command',sessionId:h.input.sessionId,kind:'replayTurn',
    status:'completed',hash:'0'.repeat(64),resultId:'dialogue:old-history-command',
    target:{chatId:'c',sessionId:h.input.sessionId}}
  }}
  return chat
 },{source:'dialogue.command.state'})
 h.ctx.on('agent/error',payload=>errors.push(payload.error?.message))
 await installGuards(h,commands,()=>db.read('c'),trace)
 return {h,commands,db,errors,trace}
}
for(const kind of ['regenBody','replayTurn'])test(`real pinned active ${kind}: pre-step and request fences permit exactly one model call`,async t=>{
 const {h,commands,db,errors,trace}=await activeCommand(t,kind)
 const req={requestId:'live-'+kind,kind,target:dialogueTarget(await db.read('c'),h.target.session),payload:{}}
 await commands.run(h.input.sessionId,req,async()=>{
  h.target.agent.followup(input(kind,req.requestId));await h.target.agent.whenIdle()
 })
 assert.equal(h.requests.length,1,JSON.stringify({errors,trace}))
 assert.deepEqual(errors,[])
 assert.ok(trace.length>=2,'both actual pre-step and request boundaries must check the command fence')
})

for(const kind of ['regenBody','replayTurn'])for(const status of ['running','interrupted','completed','query-running','query-committed'])test(`real pinned resume queued ${kind} (${status}): no active owner means zero model calls even after native wake`,async t=>{
 const h=await host(t),id='persisted-'+kind,message=input(kind,'old-command')
 const seed=await h.ctx.agents.create({sessionId:id,agentOptions:{provider:'initialization-fixture',model:'text'}})
 seed.agent.inbox.splice('next-turn',Infinity,0,[message])
 const image={header:structuredClone(seed.agent.session.header),inheritedEventCount:seed.agent.session.inheritedEventCount??0,events:structuredClone(sessionEvents(seed.agent.session))}
 await seed.dispose() // Immutable image above represents a crash before queue consumption.
 h.ctx.provide('sessionPersistence',{async open(sessionId){
  assert.equal(sessionId,id)
  return {header:image.header,inheritedEventCount:image.inheritedEventCount,read:async()=>({events:structuredClone(image.events)}),
   append:async events=>{image.events.push(...structuredClone(events))},close:async()=>{}}
 }})
 const chat={id:'c',sessionId:id,mode:'story',messages:[],regenRecovery:{id:'generation'},dialogueCommands:{schema:1,entries:{
  'old-command':{requestId:'old-command',sessionId:id,kind,resultId:'dialogue:old-command',status:status.replace('query-',''),hash:'0'.repeat(64),target:{chatId:'c',sessionId:id}}
 }}}
 const commands=createDialogueCommands({read:async()=>structuredClone(chat),forSession:async()=>structuredClone(chat),update:async(_id,mutate)=>{assert.ok(status.startsWith('query-'),'guard must not manufacture recovery receipts');mutate(chat);return structuredClone(chat)},
  session:()=>null,recover:async()=>{},project:async()=>{},present:async()=>({})})
 if(status.startsWith('query-')) {
  const result=await commands.query(id,'old-command')
  assert.equal(result.command.status,status==='query-running'?'interrupted':'completed')
 }
 const errors=[],trace=[]
 h.ctx.on('agent/error',payload=>{if(payload.agent.id===id)errors.push(payload.error?.message)})
 await installGuards(h,commands,sessionId=>sessionId===id?structuredClone(chat):undefined,trace)
 const resumed=await h.ctx.agents.resume({resumeSessionId:id,agentOptions:{provider:'initialization-fixture',model:'text'}})
 try {
  assert.equal(resumed.agent.inbox.nextTurn.length,1)
  assert.equal(h.requests.length,0)
  // resume publishes idle; explicitly wake the real driver so zero calls cannot
  // be mistaken for a passing guard merely because nothing tried to execute.
  resumed.agent.followup({id:randomUUID(),role:'user',content:[],source:{kind:'plugin',plugin:'synthetic-wake'}})
  await resumed.agent.whenIdle()
  assert.ok(trace.length>0,'restored queue must actually reach the native guard')
  assert.equal(h.requests.length,0,'restored command must not call model after '+status)
  assert.ok(errors.some(error=>/不自动恢复模型请求/.test(error)),JSON.stringify(errors))
 } finally {await resumed.dispose()}
})

for(const kind of ['regenBody','replayTurn']) {
 for(const seam of ['claimed next-step','final decision'])test(`real pinned ${kind}: rejects foreign input mixed into ${seam} before any model request`,async t=>{
  const {h,commands,db,errors,trace}=await activeCommand(t,kind)
  const stale=input(kind,'old-inbox-command')
  stale.content=[{type:'text',text:'STALE_NEXT_STEP_MUST_NOT_REACH_MODEL'}]
  if(kind==='regenBody')stale.source.regenerationId='old-regeneration'
  if(seam==='final decision')h.ctx.on('agent/pre-step',async(_payload,next)=>{
   const decision=await next()
   return decision.kind==='enter'?{...decision,messages:[stale,...decision.messages]}:decision
  })
  const req={requestId:'mixed-'+kind,kind,target:dialogueTarget(await db.read('c'),h.target.session),payload:{}}
  await commands.run(h.input.sessionId,req,async()=>{
   if(seam==='claimed next-step')h.target.agent.inbox.splice('next-step',Infinity,0,[stale])
   h.target.agent.followup(input(kind,req.requestId));await h.target.agent.whenIdle()
  })
  assert.equal(h.requests.length,0,JSON.stringify({errors,trace,requests:h.requests}))
  assert.ok(errors.some(error=>/对话操作|步骤准入/.test(error)),JSON.stringify(errors))
 })
 test(`real pinned ${kind}: legitimate same-step retry keeps historical input and plugin context without re-admission`,async t=>{
  const {h,commands,db,errors}=await activeCommand(t,kind,{retry:true,historical:true})
  const proposedBatches=[]
  h.ctx.on('agent/pre-step',async(payload,next)=>{
   proposedBatches.push(payload.messages.map(message=>message.id))
   const decision=await next()
   return decision.kind==='enter'?{...decision,messages:[...decision.messages,{
    id:'plugin-context',role:'user',content:[{type:'text',text:'ORDINARY_PLUGIN_CONTEXT'}],
    source:{kind:'plugin',plugin:'dsh-tavern',form:'variable-changes'}
   }]}:decision
  })
  const req={requestId:'retry-'+kind,kind,target:dialogueTarget(await db.read('c'),h.target.session),payload:{}}
  await commands.run(h.input.sessionId,req,async()=>{
   h.target.agent.followup(input(kind,req.requestId));await h.target.agent.whenIdle()
  })
  assert.equal(h.requests.length,2,JSON.stringify(errors))
  assert.deepEqual(errors,[])
  assert.equal(proposedBatches.length,1,'native request retry must reuse the same pre-step')
  assert.equal(proposedBatches[0].includes('historical-input'),false,'the step decision is not full native history')
  for(const request of h.requests){
   const context=JSON.stringify(request.messages)
   assert.match(context,/HISTORICAL_INPUT_MUST_REMAIN_CONTEXT/)
   assert.match(context,/ORDINARY_PLUGIN_CONTEXT/)
   assert.match(context,/synthetic guard acceptance input/)
  }
 })
}


test('real pinned fresh ordinary input and retry remain allowed with a completed command in historical context',async t=>{
 const {h,db,errors}=await activeCommand(t,'replayTurn',{retry:true,historical:true})
 const receipt=(await db.read('c')).dialogueCommands?.entries?.['old-history-command']
 assert.equal(receipt?.status,'completed','terminal receipt must actually survive Chat persistence')
 const historical=sessionEvents(h.target.session).find(event=>event.type==='user/message' && event.data.id==='historical-input')?.data
 assert.equal(historical?.source.rpcId,receipt.requestId,'historical native input must name the persisted terminal command')
 h.target.agent.followup(input('replayTurn','new-ordinary-input'))
 await h.target.agent.whenIdle()
 assert.deepEqual(errors,[])
 assert.equal(h.requests.length,2,'fresh request and its legitimate retry both reach model')
 for(const request of h.requests)assert.match(JSON.stringify(request.messages),/HISTORICAL_INPUT_MUST_REMAIN_CONTEXT/)
})

for(const plugin of ['dsh-tavern-regen','dsh-tavern-replay'])test(`real pinned orphan ${plugin} without any journal owner cannot call model`,async t=>{
 const {h,errors}=await activeCommand(t,'regenBody')
 const message=input('regenBody','orphan')
 message.source.plugin=plugin
 h.target.agent.followup(message)
 await h.target.agent.whenIdle()
 assert.equal(h.requests.length,0)
 assert.ok(errors.some(error=>/不自动恢复模型请求/.test(error)),JSON.stringify(errors))
})

for(const status of ['completed','interrupted','failed'])test(`real pinned ordinary input without rpcId stays allowed beside terminal "${status}" requestId undefined`,async t=>{
 const {h,db,errors}=await activeCommand(t,'replayTurn')
 await db.update('c',chat=>{
  chat.dialogueCommands={schema:1,entries:{
   undefined:{requestId:'undefined',sessionId:h.input.sessionId,kind:'replayTurn',
    status,hash:'0'.repeat(64),resultId:'dialogue:undefined',target:{chatId:'c',sessionId:h.input.sessionId}}
  }}
  return chat
 },{source:'dialogue.command.state'})
 const message=input('replayTurn','unused')
 delete message.source.rpcId
 h.target.agent.followup(message)
 await h.target.agent.whenIdle()
 assert.deepEqual(errors,[])
 assert.equal(h.requests.length,1,'ordinary input without rpcId must reach model')
})
