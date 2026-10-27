import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createRequire,registerHooks} from 'node:module'
import {createCandidateGenerator} from '../tavern-plugin/lib/domain/candidate-generation.js'
import {createCandidateTasks} from '../tavern-plugin/lib/domain/candidate-tasks.js'
import {createChatPersistence} from '../tavern-plugin/lib/domain/chat-persistence.js'
import {createChatJournalStore} from '../tavern-plugin/lib/domain/chat-journal-store.js'
import {createStoryTimeline} from '../tavern-plugin/lib/domain/story-timeline.js'
import {createBackgroundTaskCoordinator} from '../tavern-plugin/lib/domain/background-task-coordinator.js'
import {createContextPlanner} from '../tavern-plugin/lib/domain/context-planner.js'
import {createTaskStateReader} from '../tavern-plugin/lib/domain/task-state-reader.js'
import {prompt} from '../tavern-plugin/lib/prompt-catalog.js'

async function harness(t,{mobileBasic=true,productionFast=false}={}) {
  assert.ok(process.env.DSH_BOOT_MODULE,'pinned DSH_BOOT_MODULE is required')
  const bootUrl=pathToFileURL(process.env.DSH_BOOT_MODULE),requireHost=createRequire(bootUrl)
  const hooks=registerHooks({resolve(name,context,next){if(name.startsWith('@deepseek-ai/'))try{return {url:pathToFileURL(requireHost.resolve(name)).href,shortCircuit:true}}catch{}return next(name,context)}})
  const {boot}=await import(bootUrl.href)
  const {LlmAdapter}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-llm')).href)
  const {createBackgroundAgentRunner}=await import('../tavern-plugin/lib/background-agent-runner.js')
  const root=await mkdtemp(join(tmpdir(),'candidate-refresh-native-')),config=join(root,'host.yml')
  const packages=['dsh-system-prompt','dsh-tools','dsh-agent','dsh-llm','dsh-session','dsh-session-projection','dsh-session-query','dsh-subagent','dsh-session-persistence-jsonl','dsh-token-meter','dsh-agent-loop']
  await writeFile(config,packages.map(name=>'- id: '+name+'\n  name: '+new URL('../../'+name+'/lib/index.js',bootUrl).href+(name==='dsh-session-persistence-jsonl'?'\n  config:\n    root: '+join(root,'sessions')+'\n    compression: none':'')+'\n').join(''))
  let ctx,runner,parent,service,db,coordinator,generator,beforeRequest,fail=false,parentCreated=false
  const requests=[],runInputs=[]
  class Model extends LlmAdapter {
    async resolveModel(provider,id){return {provider,id,name:id,context:{contextWindow:64000}}}
    async *stream(input){
      requests.push(structuredClone({messages:input.messages,tools:input.tools}))
      await beforeRequest?.(input)
      if(fail)throw Error('synthetic candidate model failure')
      const marker='OLD_BATCH_SENTINEL_'+requests.length
      const block={type:'tool-call',id:'candidate-call-'+requests.length,name:'candidate_submit_choices',arguments:JSON.stringify({actions:[1,2,3,4].map(n=>marker+' action '+n),scene:marker+' scene'})}
      yield {type:'block-start',index:0,blockType:'tool-call'}
      yield {type:'block-end',index:0,block}
      yield {type:'finish',reason:{kind:'tool-calls'}}
    }
  }
  async function open() {
    db=createChatPersistence({store:createChatJournalStore({dataRoot:join(root,'chat')})})
    if(!await db.read('game'))await db.write({id:'game',sessionId:'candidate-parent',cardPath:'cards/synthetic.json',mode:'story',settleStatus:'done',guides:[{text:'AUTHORITATIVE_CURRENT_CONTEXT'}],messages:[{role:'assistant',turn:1,text:'AUTHORITATIVE_STORY_ONLY'}]})
    ctx=await boot('candidate-refresh-native',config);ctx.baseUrl=bootUrl.href
    ctx.llm.registerAdapter(['candidate-fixture'],new Model())
    for(const name of ['skill','tavern_read_skill_reference','web_search'])ctx.tools.register({name,description:'synthetic unused tool',parameters:{type:'object',properties:{}},output:{schema:{type:'string'},render:()=>[{type:'text',text:'unused'}]},async execute(){throw Error('unused tool')}})
    parent=parentCreated ? await ctx.agents.resume({resumeSessionId:'candidate-parent',agentOptions:{provider:'candidate-fixture',model:'text'}}) : await ctx.agents.create({sessionId:'candidate-parent',agentOptions:{provider:'candidate-fixture',model:'text'}})
    parentCreated=true
    await ctx.sessions.flush(parent.agent.session)
    runner=createBackgroundAgentRunner({agents:ctx.agents,flushSession:session=>ctx.sessions.flush(session)})
    const store={readChat:id=>db.read(id),writeChat:(chat,meta)=>db.write(chat,meta),updateChat:(id,fn,meta)=>db.update(id,fn,meta),chatForSession:()=>db.read('game'),readCard:async()=>({name:'Synthetic',description:'STATIC_CARD_CONTEXT'})}
    if(productionFast) {
      const reader=createTaskStateReader({readSlice:db.readSlice,readState:db.readSessionState})
      store.readRecoveryState=reader.read; store.patchChat=db.patch
    }
    coordinator=createBackgroundTaskCoordinator({store,timeline:createStoryTimeline()})
    generator=createCandidateGenerator({mobileBasic,store,tasks:coordinator,planner:createContextPlanner({prompt}),prompt,backgroundTasks:async()=>({characterDesign:false}),model:{selection:()=>({provider:'candidate-fixture',model:'text'}),async runCandidate(input){runInputs.push(input);const result=await runner.run(input);const session=ctx.sessions.get(result.traceSessionId);if(session)await ctx.sessions.flush(session);return result}},logger:{warn(){},error(){}}})
    service=createCandidateTasks({chats:{read:id=>db.read(id),write:(chat,meta)=>db.write(chat,meta),forSession:()=>db.read('game')},generator,backgroundTasks:coordinator,sessions:{runtimeGeneration:'synthetic',isLive:()=>true,projectionRevision:()=>1}})
  }
  async function close(){await runner?.dispose();await parent?.dispose();await ctx?.fiber.dispose()}
  t.after(async()=>{try{await close()}finally{hooks.deregister();await rm(root,{recursive:true,force:true})}})
  await open()
  return {requests,runInputs,get generator(){return generator},get tasks(){return service},read:()=>db.read('game'),update:fn=>db.update('game',fn),setBeforeRequest(fn){beforeRequest=fn},setFail(value){fail=value},stop(){return runner.cancel('candidate-parent')},async restart(nextMobileBasic=mobileBasic){await close();mobileBasic=nextMobileBasic;await open()},async stored(id){const handle=await ctx.get('sessionPersistence').open(id,'read');try{return (await handle.read(0)).events}finally{await handle.close()}}}
}

const input={sessionId:'candidate-parent',messageId:'foreground-1'}
test('mobile consecutive refresh uses fresh native JSONL sessions and never sends the previous candidate sentinel',async t=>{
  const h=await harness(t)
  const first=await h.generator.generate({...input,requestId:'first',guidance:'CURRENT_REQUIREMENT_FIRST'})
  assert.ok((await h.stored(first.traceSessionId)).some(event=>JSON.stringify(event).includes('OLD_BATCH_SENTINEL_1')),'the first candidate really reached persisted native history')
  const second=await h.generator.generate({...input,requestId:'second',guidance:'CURRENT_REQUIREMENT_SECOND'})
  assert.equal(h.requests.length,2)
  console.log('NATIVE_REFRESH_CONTEXT '+JSON.stringify({requests:h.requests.length,secondContainsPreviousBatch:JSON.stringify(h.requests[1].messages).includes('OLD_BATCH_SENTINEL_1')}))
  assert.equal(JSON.stringify(h.requests[1].messages).includes('OLD_BATCH_SENTINEL_1'),false)
  assert.notEqual(second.traceSessionId,first.traceSessionId)
  assert.match(JSON.stringify(h.requests[1].messages),/AUTHORITATIVE_STORY_ONLY/)
  assert.match(JSON.stringify(h.requests[1].messages),/AUTHORITATIVE_CURRENT_CONTEXT/)
  assert.match(JSON.stringify(h.requests[1].messages),/CURRENT_REQUIREMENT_SECOND/)
  assert.doesNotMatch(JSON.stringify(h.requests[1].messages),/CURRENT_REQUIREMENT_FIRST/)
  assert.equal(second.traceMode,'one-shot')
  assert.equal(h.runInputs[1].persistent,false)
  await h.restart()
  await h.generator.generate({...input,requestId:'after-restart',guidance:'AFTER_RESTART_REQUIREMENT'})
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1).messages),/OLD_BATCH_SENTINEL_|CURRENT_REQUIREMENT_SECOND/)
  assert.match(JSON.stringify(h.requests.at(-1).messages),/AFTER_RESTART_REQUIREMENT/)
})

test('desktop keeps native persistent candidate history and session reuse',async t=>{
  const h=await harness(t,{mobileBasic:false})
  const first=await h.generator.generate({...input,requestId:'desktop-first'})
  const second=await h.generator.generate({...input,requestId:'desktop-second'})
  assert.equal(second.traceSessionId,first.traceSessionId)
  assert.match(JSON.stringify(h.requests[1].messages),/OLD_BATCH_SENTINEL_1/)
  assert.equal(h.runInputs[1].persistent,true)
})

async function until(read,predicate){for(let n=0;n<200;n++){const value=await read();if(predicate(value))return value;await new Promise(resolve=>setTimeout(resolve,5))}throw Error('candidate task did not settle')}

test('mobile rejects a prepared stale story before making a model request',async t=>{
  const h=await harness(t)
  const prepared=await h.generator.prepare({...input,requestId:'prepared-stale',guidance:'RETAIN_STALE_REQUIREMENT'})
  await h.update(chat=>{chat.timeline.revision++;return chat})
  await assert.rejects(prepared.execute(),/变化|过期|作废/)
  assert.equal(h.requests.length,0,'a stale prepared context must not dispatch')
  assert.equal((await h.read()).candidates,undefined)
})

test('mobile candidate result rejects changed authoritative context/config and retains the previous batch',async t=>{
  const h=await harness(t)
  await h.generator.generate({...input,requestId:'good'})
  const before=(await h.read()).candidates
  h.setBeforeRequest(async()=>{await h.update(chat=>{chat.posture='changed while generating';chat.backgroundModelRevision=2;return chat})})
  await assert.rejects(h.generator.generate({...input,requestId:'stale-config',guidance:'RETAIN_CONFIG_REQUIREMENT'}),/变化|过期|作废/)
  assert.deepEqual((await h.read()).candidates,before)
})

test('durable mobile requirements survive native stop/failure and restart; manual refresh stays isolated',async t=>{
  const h=await harness(t)
  await h.generator.generate({...input,requestId:'original-batch'})
  const before=(await h.read()).candidates
  h.setBeforeRequest(request=>new Promise((resolve,reject)=>{if(request.signal.aborted)reject(Error('synthetic aborted'));else request.signal.addEventListener('abort',()=>reject(Error('synthetic aborted')),{once:true})}))
  await h.tasks.submit({...input,requestId:'stopped',guidance:'STOPPED_REQUIREMENT_KEEP'})
  await until(()=>h.requests.length,count=>count===2)
  assert.equal(h.stop(),1)
  const stopped=await until(()=>h.tasks.sync(input.sessionId,{requestId:'stopped'}),value=>value.task?.terminal)
  assert.ok(['failed','interrupted'].includes(stopped.task.status))
  assert.equal(stopped.task.input.guidance,'STOPPED_REQUIREMENT_KEEP')
  assert.deepEqual((await h.read()).candidates,before)
  h.setBeforeRequest(undefined);h.setFail(true)
  await h.tasks.submit({...input,requestId:'failed',guidance:'FAILED_REQUIREMENT_KEEP'})
  const failed=await until(()=>h.tasks.sync(input.sessionId,{requestId:'failed'}),value=>value.task?.terminal)
  assert.equal(failed.task.status,'failed')
  assert.equal(failed.task.input.guidance,'FAILED_REQUIREMENT_KEEP')
  assert.deepEqual((await h.read()).candidates,before)
  h.setFail(false)
  await h.restart()
  await h.tasks.recover(['game'],{scheduleQueued:false})
  assert.equal((await h.tasks.sync(input.sessionId,{requestId:'failed'})).task.input.guidance,'FAILED_REQUIREMENT_KEEP')
  const count=h.requests.length
  await h.tasks.submit({...input,requestId:'manual-after-restart',guidance:'AFTER_RESTART_MANUAL_REQUIREMENT'})
  const done=await until(()=>h.tasks.sync(input.sessionId,{requestId:'manual-after-restart'}),value=>value.task?.terminal)
  assert.equal(done.task.status,'succeeded')
  assert.equal(h.requests.length,count+1)
  assert.match(JSON.stringify(h.requests.at(-1).messages),/AFTER_RESTART_MANUAL_REQUIREMENT/)
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1).messages),/OLD_BATCH_SENTINEL_|STOPPED_REQUIREMENT_KEEP|FAILED_REQUIREMENT_KEEP/)
})


test('stale mobile mailbox outcome is durable, releases its operation and preserves guidance for retry',async t=>{
  const h=await harness(t)
  await h.generator.generate({...input,requestId:'good-mailbox-baseline'})
  const original=(await h.read()).candidates
  h.setBeforeRequest(async()=>{await h.update(chat=>{chat.guides=[{text:'CHANGED_AUTHORITATIVE_CONTEXT'}];return chat})})
  await h.tasks.submit({...input,requestId:'stale-mailbox',guidance:'STALE_REQUIREMENT_KEEP'})
  const stale=await until(()=>h.tasks.sync(input.sessionId,{requestId:'stale-mailbox'}),value=>value.task?.terminal)
  assert.equal(stale.task.status,'stale')
  assert.equal(stale.task.input.guidance,'STALE_REQUIREMENT_KEEP')
  assert.deepEqual((await h.read()).candidates,original)
  h.setBeforeRequest(undefined)
  await h.restart()
  assert.equal((await h.tasks.sync(input.sessionId,{requestId:'stale-mailbox'})).task.status,'stale')
  await h.tasks.submit({...input,requestId:'fresh-after-stale',guidance:'FRESH_REQUIREMENT'})
  const done=await until(()=>h.tasks.sync(input.sessionId,{requestId:'fresh-after-stale'}),value=>value.task?.terminal)
  assert.equal(done.task.status,'succeeded')
  assert.match(JSON.stringify(h.requests.at(-1).messages),/CHANGED_AUTHORITATIVE_CONTEXT/)
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1).messages),/OLD_BATCH_SENTINEL_|STALE_REQUIREMENT_KEEP/)
})


test('mobile upgrade ignores an already-persisted shared background participant without rebinding it',async t=>{
  const h=await harness(t,{mobileBasic:false})
  const previous=await h.generator.generate({...input,requestId:'old-persistent-candidate'})
  const participant=(await h.read()).timeline.participants.background
  assert.equal(participant.sessionId,previous.traceSessionId)
  await h.restart(true)
  const current=await h.generator.generate({...input,requestId:'new-mobile-candidate',guidance:'NEW_MOBILE_REQUIREMENT'})
  assert.notEqual(current.traceSessionId,previous.traceSessionId)
  assert.equal(current.traceMode,'one-shot')
  assert.doesNotMatch(JSON.stringify(h.requests.at(-1).messages),/OLD_BATCH_SENTINEL_1/)
  assert.match(JSON.stringify(h.requests.at(-1).messages),/NEW_MOBILE_REQUIREMENT/)
  assert.equal((await h.read()).timeline.participants.background.sessionId,previous.traceSessionId,'ephemeral candidate must not replace the shared participant identity')
})


test('mobile production task-state fast path preserves authoritative history during candidate admission',async t=>{
  const h=await harness(t,{productionFast:true})
  // First operation initializes the timeline, then real production takes the narrow fast path.
  await h.generator.generate({...input,requestId:'initialize-fast'})
  const before=await h.read()
  const next=await h.generator.generate({...input,requestId:'refresh-fast',guidance:'CURRENT_FAST_REQUIREMENT'})
  assert.equal(next.choices.length,5)
  assert.equal(h.requests.length,2)
  assert.match(JSON.stringify(h.requests.at(-1).messages),/AUTHORITATIVE_STORY_ONLY/)
  assert.deepEqual((await h.read()).messages,before.messages)
})
