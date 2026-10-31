import test from 'node:test'
import assert from 'node:assert/strict'
import { installDialogueAdmission } from '../tavern-plugin/lib/domain/host-dialogue-admission.js'
test('rejection occurs before native prompt admission and leaves the original request untouched',async()=>{
 let sends=0
 const proto={async prompt(request){sends++;assert.equal(this,controller);return request}}
 const controller=Object.create(proto),request={sessionId:'s',requestId:'input-id',content:[{type:'text',text:'draft'}]}
 const restore=installDialogueAdmission(controller,async(id)=>{assert.equal(id,'s');throw Error('pending')})
 await assert.rejects(controller.prompt(request),/pending/);assert.equal(sends,0);assert.equal(request.content[0].text,'draft')
 restore();assert.equal(Object.hasOwn(controller,'prompt'),false);assert.equal(await controller.prompt(request),request);assert.equal(sends,1)
})
test('admitted prompt preserves receiver and exact identity; disposer never clobbers another adapter',async()=>{
 const controller={async prompt(request){return[this,request]}},original=controller.prompt,request={sessionId:'s'}
 const restore=installDialogueAdmission(controller,async(id,invoke)=>invoke())
 const result=await controller.prompt(request);assert.equal(result[0],controller);assert.equal(result[1],request)
 controller.prompt=()=>{};assert.throws(restore,/已改变/);assert.notEqual(controller.prompt,original)
})

// Real pinned Controller + Gateway; only their Host service dependencies are
// synthetic. No filesystem Session store, connection, model, or web server exists.
async function pinnedHost(t,{lateController=false}={}) {
 const {createRequire}=await import('node:module')
 const {pathToFileURL}=await import('node:url')
 const {setImmediate:flush}=await import('node:timers/promises')
 assert.ok(process.env.DSH_BOOT_MODULE,'Set DSH_BOOT_MODULE to the pinned 0.1.5-rc.2 runtime; native coverage must not skip')
 const require=createRequire(pathToFileURL(process.env.DSH_BOOT_MODULE))
 for(const name of ['dsh-api-session-controller','dsh-api-gateway']) assert.equal(require('@deepseek-ai/'+name+'/package.json').version,'0.1.5-rc.2')
 const load=async name=>import(pathToFileURL(require.resolve('@deepseek-ai/'+name)).href)
 const {Context}=await load('cordis'),{TypertRegistry}=await load('dsh-typert-registry')
 const {SessionController:NativeController}=await load('dsh-api-session-controller')
 const {TypertGatewayService:Gateway}=await load('dsh-api-gateway')
 const ctx=new Context()
 t.after(()=>ctx.fiber.dispose())
 const counts={agentLookup:0,attachments:0,bindings:0,queued:0}
 const selection={provider:'synthetic-never-called',model:'no-model'}
 ctx.provide('sessionProjections',{register(){},onChanged(){return ()=>{}},stateOf(){return {pending:null}}})
 ctx.provide('fileUploads',{registerAgentResolver(){return ()=>{}},bindPrompt(){counts.bindings++;return {commit(){},[Symbol.dispose](){}}}})
 ctx.provide('attachments',{async admitPromptContent(content){counts.attachments++;return content}})
 ctx.provide('agentDefaultModel',{currentSelection:()=>selection})
 ctx.provide('llm',{listProviders:()=>[{id:selection.provider}]})
 for(const key of ['sessions','sessionQuery','workspaceRegistry'])ctx.provide(key,new Map())
 const agent={id:'synthetic-session',ctx,session:{header:{id:'synthetic-session'},snapshotEvents:()=>[],requestHeader:()=>undefined},
  inbox:{nextTurn:[],nextStep:[]},followup(message){counts.queued++;this.inbox.nextTurn.push(message)}}
 ctx.provide('agents',{get(id){counts.agentLookup++;return id===agent.id?agent:undefined}})
 new TypertRegistry(ctx)
 // Gateway exists before admission is installed, including in the late-service case.
 const gateway=new Gateway(ctx,{websocketHeartbeatIntervalMs:30000})
 let controller
 const publish=()=>controller=new NativeController(ctx,{nativeOpen:false})
 if(!lateController)publish()
 const request=id=>({sessionId:agent.id,requestId:id,content:[{type:'text',text:'unsent draft'}]})
 const invoke=(value,signal=new AbortController().signal)=>gateway.invoke({namespace:'session',method:'prompt',args:{request:value},signal})
 // Evaluate the actual index injection block against real Cordis services, not
 // a copied fake controller or a handwritten replacement Gateway dispatcher.
 async function inject(admit) {
  const {readFile}=await import('node:fs/promises')
  const source=await readFile(new URL('../tavern-plugin/lib/index.js',import.meta.url),'utf8')
  const block=source.match(/if \(mobileBasic\) ctx\.inject\(\['sessionController'\], scope => \{[\s\S]*?\n  \}\)/)
  assert.ok(block,'index must retain the phone sessionController injection')
  new Function('mobileBasic','ctx','effect','installDialogueAdmission','dialogueCommands',block[0])(
   true,ctx,(setup,label)=>ctx.effect(setup,label),installDialogueAdmission,{admitInput:admit})
  await flush()
 }
 return {ctx,gateway,get controller(){return controller},agent,counts,request,invoke,inject,publish,flush}
}

test('pinned Gateway created and called before injection dynamically looks up the later rejecting prompt',async t=>{
 const h=await pinnedHost(t)
 // Positive control: execute real NativeController -> SessionCommandController
 // -> createUserMessage -> synthetic attachments/binding/followup once.
 assert.deepEqual(await h.invoke(h.request('before-install')),{accepted:true})
 assert.equal(h.counts.queued,1)
 assert.equal(h.counts.attachments,1)
 assert.equal(h.counts.bindings,1)
 const before={...h.counts},request=h.request('after-install'),snapshot=structuredClone(request)
 let admissions=0
 const denied=new Error('durable command pending')
 await h.inject(async(id)=>{admissions++;assert.equal(id,'synthetic-session');throw denied})
 await assert.rejects(h.invoke(request),error=>error===denied)
 assert.equal(admissions,1)
 assert.deepEqual(h.counts,before,'rejection must happen before native Agent resolution, attachment admission, binding or queue mutation')
 assert.deepEqual(request,snapshot)
 assert.equal(h.agent.inbox.nextTurn.length,1)
})

test('pinned ctx.inject also installs admission when NativeController is provided after Gateway',async t=>{
 const h=await pinnedHost(t,{lateController:true})
 let admissions=0
 const denied=new Error('late-service admission denied')
 await h.inject(async()=>{admissions++;throw denied})
 assert.equal(admissions,0)
 h.publish();await h.flush()
 const request=h.request('late-controller'),snapshot=structuredClone(request)
 await assert.rejects(h.invoke(request),error=>error===denied)
 assert.equal(admissions,1)
 assert.deepEqual(h.counts,{agentLookup:0,attachments:0,bindings:0,queued:0})
 assert.deepEqual(request,snapshot)
})

test('pinned Gateway reads the current instance prompt on each call, including after restoration',async t=>{
 const h=await pinnedHost(t),seen=[]
 const request=h.request('method-lookup')
 const restore=installDialogueAdmission(h.ctx.get('sessionController'),async()=>{seen.push('first');throw Error('first adapter')})
 try {await assert.rejects(h.invoke(request),/first adapter/)} finally {restore()}
 assert.deepEqual(await h.invoke(request),{accepted:true})
 const stop=installDialogueAdmission(h.ctx.get('sessionController'),async()=>{seen.push('second');throw Error('second adapter')})
 try {await assert.rejects(h.invoke(h.request('second-lookup')),/second adapter/)} finally {stop()}
 assert.deepEqual(seen,['first','second'])
 assert.equal(h.counts.queued,1)
})

test('pinned index admission must preserve the native prompt cancellation argument on allowed calls',async t=>{
 const h=await pinnedHost(t)
 let admissions=0
 await h.inject(async(sessionId,invoke)=>{admissions++;assert.equal(sessionId,'synthetic-session');return invoke()})
 const result=await h.invoke(h.request('allowed-after-injection'))
 assert.deepEqual(result,{accepted:true})
 assert.equal(admissions,1)
 assert.equal(h.counts.queued,1)
})

test('手机拒绝宿主旧原生fork入口，卸载适配器恢复原行为',async()=>{
 let called=0;const controller={prompt:async()=>{},fork:async()=>{called++;return 'legacy'}}
 const restore=installDialogueAdmission(controller,(_id,work)=>work(),{restrictFork:true})
 await assert.rejects(controller.fork({sessionId:'s'}),/MOBILE_FORK_PROTOCOL_REQUIRED/)
 assert.equal(called,0);restore();assert.equal(await controller.fork({sessionId:'s'}),'legacy')
})

test('手机隐藏桌面旧分叉按钮，仅保留持久分支入口',async()=>{
 const {readFile}=await import('node:fs/promises')
 const source=await readFile(new URL('../tavern-plugin/src/client/features/assistant-renderer.js',import.meta.url),'utf8')
 assert.match(source,/const canFork = !TAVERN_HARMONY_BASIC &&/)
})
