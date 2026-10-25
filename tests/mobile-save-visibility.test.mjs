import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileSaveVisibility, installMobileSaveVisibility } from '../tavern-plugin/lib/domain/mobile-save-visibility.js'
import { MOBILE_SAVE_IMPORT_FORMAT } from '../tavern-plugin/lib/domain/mobile-save-import.js'

const id='session-mobile-12345678-1234-4234-8234-123456789012'
const unknown='session-mobile-22345678-1234-4234-8234-123456789012'
const targets={chatId:'chat-mobile-12345678-1234-4234-8234-123456789012',sessionId:id,cardPath:'cards/mobile-chat-mobile-12345678-1234-4234-8234-123456789012.json'}
const book='worldbooks/mobile-'+targets.chatId+'.json'
function record(phase='native') { return {format:MOBILE_SAVE_IMPORT_FORMAT,version:1,
 request:{requestId:'visibility-1',ticket:'12345678-1234-4234-8234-123456789012',digest:'a'.repeat(64),options:{}},targets,
 phase,summaries:{validate:null,resources:null,history:null,native:null},failure:null,cleanup:{state:'not-needed'}} }
function fixture() {
 let value=record(),reserved=true,hasBook=true
 const io=[],ownerCalls=[]
 const store={list:async signal=>{io.push(['list',signal]);return ['visibility-1']},read:async(key,signal)=>{io.push(['read',key,signal]);return structuredClone(value)}}
 Object.defineProperty(store,'credentials',{get(){assert.fail('no key access')}})
 const gate=createMobileSaveVisibility({store,hasReservation:async(plan,kind,signal)=>{
  ownerCalls.push([plan,kind,signal]);assert.equal(plan.digest,'a'.repeat(64));return reserved&&(kind!=='book'||hasBook)
 }})
 return {gate,io,ownerCalls,store,set(v){value=v},reserve(v){reserved=v},book(v){hasBook=v}}
}
test('durable completed + valid owner permits true owner; staging/unknown sessions stay hidden without key access',async()=>{
 const f=fixture(),signal=new AbortController().signal
 assert.equal(await f.gate.sessionVisible(id,signal),false)
 assert.equal(await f.gate.sessionVisible(unknown,signal),false)
 f.set(record('completed'))
 assert.equal(await f.gate.sessionVisible(id,signal),true)
 f.reserve(false);assert.equal(await f.gate.sessionVisible(id,signal),false)
 const before=f.io.length
 assert.equal(await f.gate.sessionVisible('ordinary-session',signal),true)
 assert.equal(f.io.length,before)
 assert.equal(f.io.every(row=>row.at(-1)===signal),true)
})
test('batch filtering scans atomic snapshots once and hides only prepared noncompleted card/book',async()=>{
 const f=fixture(),signal=new AbortController().signal
 const rows=[{sessionId:id},{sessionId:'normal'},{sessionId:'child',parentSessionId:id},{sessionId:unknown}]
 assert.deepEqual(await f.gate.filterSessions(rows,signal),[rows[1]])
 assert.equal(f.io.filter(row=>row[0]==='list').length,1)
 f.io.length=0
 const paths=[{path:targets.cardPath},{path:book},{path:'cards/ordinary.json'}]
 assert.deepEqual(await f.gate.filterPaths(paths,signal),[paths[2]])
 assert.equal(f.io.filter(row=>row[0]==='list').length,1)
 f.set(record('completed'))
 assert.deepEqual(await f.gate.filterPaths(paths,signal),paths)
 assert.deepEqual(await f.gate.filterSessions(rows,signal),rows.slice(0,3))
})
test('validation rejection with no owner never hides foreign resources, and unreserved book is unaffected',async()=>{
 const f=fixture()
 f.book(false);assert.equal(await f.gate.resourceVisible(book),true)
 f.set({...record(),phase:'failed',summaries:{validate:{rejected:true}},failure:{code:'TAVERN_MOBILE_IMPORT_VALIDATION'},cleanup:{state:'completed'}})
 f.reserve(false)
 assert.equal(await f.gate.resourceVisible(targets.cardPath),true)
 assert.equal(await f.gate.resourceVisible(book),true)
 assert.equal(await f.gate.sessionVisible(id),false)
})
test('corrupt snapshots fail closed for reserved namespace; ordinary reads and paths are not falsely gated',async()=>{
 const f=fixture();f.set({...record('completed'),targets:{...targets,cardPath:'../foreign'}})
 await assert.rejects(f.gate.sessionVisible(id),{code:'TAVERN_MOBILE_IMPORT_RECORD'})
 await assert.rejects(f.gate.resourceVisible(targets.cardPath),{code:'TAVERN_MOBILE_IMPORT_RECORD'})
 assert.equal(await f.gate.sessionVisible('normal'),true)
 assert.equal(await f.gate.resourceVisible('cards/ordinary.json'),true)
})

test('controller list/search batch-filter and forward receiver, request, signal and extra args; ordinary sync control stays sync',async()=>{
 const f=fixture(),signal=new AbortController().signal,extra={sentinel:true},request={query:'q'},calls=[]
 const controller={tag:'true-owner',async list(...args){assert.equal(this.tag,'true-owner');calls.push(args);return{items:[{sessionId:id},{sessionId:'normal'}],cursor:'keep'}},
  async search(...args){calls.push(args);return{items:[{sessionId:id,snippet:'hidden'},{sessionId:'normal',snippet:'ok'}],hasMore:true}},
  cancel(...args){calls.push(args);return{cancelled:true}}}
 Object.defineProperty(controller,'credentials',{get(){assert.fail('no credential getter')}})
 const stop=installMobileSaveVisibility(controller,f.gate)
 assert.deepEqual(await controller.list(request,signal,extra),{items:[{sessionId:'normal'}],cursor:'keep'})
 assert.deepEqual(await controller.search(request,signal,extra),{items:[{sessionId:'normal',snippet:'ok'}],hasMore:true})
 f.set(record('completed'))
 assert.equal((await controller.list(request,signal,extra)).items.length,2)
 assert.deepEqual(calls[0],[request,signal,extra]);assert.deepEqual(calls[1],[request,signal,extra])
 assert.deepEqual(controller.cancel({sessionId:'normal'},signal,extra),{cancelled:true})
 stop();stop()
})

test('addressed methods deny before any native/model call; page/subagent/follow forward all args after publication',async()=>{
 const f=fixture(),calls=[],signal=new AbortController().signal,extra={third:true}
 const controller={}
 for(const name of ['page','prompt','rename','fork','create','cancel','selectModel','attachment','projections','updateQueue','inspect','resolveAgent']){
  controller[name]=function(...args){calls.push([name,...args]);return{name,args}}
 }
 controller.follow=async function*(...args){calls.push(['follow',...args]);yield{type:'snapshot',header:{id}}}
 const stop=installMobileSaveVisibility(controller,f.gate)
 for(const name of ['page','prompt','rename','fork','create','cancel','selectModel','attachment','projections','updateQueue']) {
  const req=name==='page'?{address:{kind:'subagent',parentSessionId:id,childSessionId:'child'}}:{sessionId:id}
  await assert.rejects(Promise.resolve().then(()=>controller[name](req,signal,extra)),{code:'TAVERN_MOBILE_SAVE_NOT_VISIBLE'})
 }
 for(const name of ['inspect','resolveAgent'])await assert.rejects(Promise.resolve().then(()=>controller[name](id,signal,extra)),{code:'TAVERN_MOBILE_SAVE_NOT_VISIBLE'})
 await assert.rejects(controller.follow({address:{kind:'session',sessionId:id}},signal,extra).next(),{code:'TAVERN_MOBILE_SAVE_NOT_VISIBLE'})
 assert.deepEqual(calls,[])
 f.set(record('completed'))
 const req={address:{kind:'session',sessionId:id}}
 assert.deepEqual((await controller.page(req,signal,extra)).args,[req,signal,extra])
 const stream=controller.follow(req,signal,extra)
 assert.equal((await stream.next()).value.header.id,id);await stream.return()
 assert.deepEqual(calls.at(-1),['follow',req,signal,extra])
 stop()
})

test('control filters all baseline maps and old restored per-session frames, then admits completed frames',async()=>{
 const f=fixture(),signal=new AbortController().signal,extra={extra:true};let closed=false,received
 const controller={async *control(...args){received=args;try{
  yield{type:'baseline',value:{queues:{[id]:['hidden'],normal:['ok']},jobs:{[id]:['hidden'],normal:[]},projections:{[id]:{secret:'hidden'},normal:{ok:true}}}}
  yield{type:'queue',sessionId:id,items:['hidden']}
  yield{type:'jobs',sessionId:id,jobs:['hidden']}
  yield{type:'projection',sessionId:id,key:'hidden',value:'hidden',seq:1}
  f.set(record('completed'))
  yield{type:'queue',sessionId:id,items:['visible']}
 }finally{closed=true}}}
 const stop=installMobileSaveVisibility(controller,f.gate)
 const stream=controller.control(signal,extra)
 assert.deepEqual((await stream.next()).value,{type:'baseline',value:{queues:{normal:['ok']},jobs:{normal:[]},projections:{normal:{ok:true}}}})
 assert.deepEqual((await stream.next()).value,{type:'queue',sessionId:id,items:['visible']})
 await stream.return();assert.equal(closed,true);assert.deepEqual(received,[signal,extra]);stop()
})

test('instance descriptor cleanup works with real Cordis contextual method proxies',async()=>{
 const {createRequire}=await import('node:module'),{pathToFileURL}=await import('node:url')
 const require=createRequire(process.env.DSH_BOOT_MODULE)
 const {Context,getTraceable,symbols}=await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
 const ctx=new Context(),target={ctx,tag:'native',prompt(request,...rest){assert.equal(this.tag,'native');return{request,rest}}}
 Object.defineProperty(target,symbols.tracker,{value:{property:'ctx'}})
 const controller=getTraceable(ctx,target),before=Object.getOwnPropertyDescriptor(target,'prompt')
 const stop=installMobileSaveVisibility(controller,async()=>true)
 const installed=Object.getOwnPropertyDescriptor(target,'prompt').value
 assert.notEqual(controller.prompt,installed,'Cordis method reads are contextual proxies')
 assert.equal((await controller.prompt({sessionId:id})).request.sessionId,id)
 stop();stop();assert.deepEqual(Object.getOwnPropertyDescriptor(target,'prompt'),before)
})

test('installation is atomic for nonconfigurable methods and cleanup refuses an externally replaced descriptor',()=>{
 const controller={list(){return{items:[]}},prompt(){return{}}},before=Object.getOwnPropertyDescriptor(controller,'list')
 Object.defineProperty(controller,'prompt',{value:controller.prompt,configurable:false})
 assert.throws(()=>installMobileSaveVisibility(controller,async()=>true),{code:'TAVERN_MOBILE_SAVE_VISIBILITY_INVALID'})
 assert.deepEqual(Object.getOwnPropertyDescriptor(controller,'list'),before)
 const writable={prompt(){return{}}},stop=installMobileSaveVisibility(writable,async()=>true),installed=Object.getOwnPropertyDescriptor(writable,'prompt')
 const replacement=()=>({replacement:true});Object.defineProperty(writable,'prompt',{value:replacement,configurable:true})
 assert.throws(stop,{code:'TAVERN_MOBILE_SAVE_VISIBILITY_CHANGED'});assert.equal(writable.prompt,replacement)
 Object.defineProperty(writable,'prompt',installed);stop()
})

test('visibility reads durable planned snapshot while transaction query is locked, without waiting on commit',async()=>{
 const {createMobileSaveImport}=await import('../tavern-plugin/lib/domain/mobile-save-import.js')
 let current=null,release,entered,queried=false
 const gate=new Promise(resolve=>{release=resolve}),started=new Promise(resolve=>{entered=resolve})
 const store={read:async()=>structuredClone(current),write:async(_id,row)=>{current=structuredClone(row)},list:async()=>current?['visibility-1']:[]}
 const coordinator=createMobileSaveImport({store,makeIds:()=>targets,validate:()=>null,
  resources:async()=>{entered();await gate;return null},history:()=>null,native:()=>null,publish:()=>null,isPublished:()=>true,cleanup:()=>assert.fail('no cleanup')})
 const visibility=createMobileSaveVisibility({store,hasReservation:async()=>true})
 const committing=coordinator.commit(record().request)
 await started
 const waiting=coordinator.query('visibility-1').then(value=>{queried=true;return value})
 try {
  assert.equal(await visibility.sessionVisible(id),false)
  assert.equal(await visibility.resourceVisible(targets.cardPath),false)
  assert.equal(queried,false,'serialized query is still blocked, visibility must not be')
 } finally {release()}
 await committing;await waiting
 assert.equal(await visibility.sessionVisible(id),true)
})

test('abort propagates through snapshots and wrappers, with no native request admitted on a cancelled read',async()=>{
 const f=fixture(),cancel=new AbortController(),reason=new Error('caller cancelled')
 cancel.abort(reason)
 await assert.rejects(f.gate.sessionVisible(id,cancel.signal),error=>error===reason)
 let called=false
 const controller={prompt(){called=true;return{}}},stop=installMobileSaveVisibility(controller,f.gate)
 await assert.rejects(Promise.resolve().then(()=>controller.prompt({sessionId:id},cancel.signal)),error=>error===reason)
 assert.equal(called,false);assert.deepEqual(f.io,[]);stop()
})
