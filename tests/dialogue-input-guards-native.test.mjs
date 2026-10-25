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
async function host(t) {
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
   requests.push({purpose:input.purpose})
   yield {type:'block-start',index:0,blockType:'text'}
   yield {type:'block-end',index:0,block:{type:'text',text:'Synthetic guard reply.'}}
   yield {type:'finish',reason:{kind:'stop'}}
  }
 }
 ctx.llm.registerAdapter(['initialization-fixture'],new Model())
 const sessionId='opening-session',handle=await ctx.agents.create({sessionId,agentOptions:{provider:'initialization-fixture',model:'text'}})
 t.after(async()=>{await handle.dispose();await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})})
 return {ctx,requests,input:{sessionId},target:{agent:handle.agent,session:handle.agent.session}}
}
for(const kind of ['regenBody','replayTurn'])test(`real pinned active ${kind}: pre-step and request fences permit exactly one model call`,async t=>{
 const h=await host(t),errors=[],trace=[]
 let stored,db
 const commands=createDialogueCommands({read:id=>db.read(id),forSession:()=>db.read('c'),update:(...args)=>db.update(...args),session:()=>h.target.session,
  recover:async()=>{},project:async()=>{},present:async()=>({})})
 db=createChatPersistence({decorateHeader:commands.decorateHeader,store:{read:async()=>structuredClone(stored),remove:async()=>{},update:async(_id,mutate)=>{
  const next=await mutate(structuredClone(stored));if(next===undefined)return;stored=structuredClone(next);return structuredClone(next)
 }}})
 await db.write({id:'c',sessionId:h.input.sessionId,mode:'story',timeline:{branchId:'b',revision:1},regenRecovery:{id:'generation'},messages:[{role:'assistant',turn:1,text:'before'}]})
 h.ctx.on('agent/error',payload=>errors.push(payload.error?.message))
 await installGuards(h,commands,()=>db.read('c'),trace)
 const req={requestId:'live-'+kind,kind,target:dialogueTarget(await db.read('c'),h.target.session),payload:{}}
 await commands.run(h.input.sessionId,req,async()=>{
  h.target.agent.followup(input(kind,req.requestId));await h.target.agent.whenIdle()
 })
 assert.equal(h.requests.length,1,JSON.stringify({errors,trace}))
 assert.deepEqual(errors,[])
 assert.ok(trace.length>=2,'both actual pre-step and request boundaries must check the command fence')
})

for(const kind of ['regenBody','replayTurn'])test(`real pinned resume queued ${kind}: no active owner means zero model calls even after native wake`,async t=>{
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
  'old-command':{requestId:'old-command',sessionId:id,kind,status:'running',hash:'0'.repeat(64),target:{chatId:'c',sessionId:id}}
 }}}
 const commands=createDialogueCommands({read:async()=>structuredClone(chat),forSession:async()=>structuredClone(chat),update:()=>assert.fail('guard must not manufacture recovery receipts'),
  session:()=>null,recover:async()=>{},project:async()=>{},present:async()=>({})})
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
  assert.ok(errors.some(error=>/不自动恢复模型请求/.test(error)),JSON.stringify(errors))
  assert.equal(h.requests.length,0)
 } finally {await resumed.dispose()}
})
