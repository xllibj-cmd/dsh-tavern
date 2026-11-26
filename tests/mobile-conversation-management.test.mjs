import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileConversationManagement, validateMobileConversationManagementRequest } from '../tavern-plugin/lib/domain/mobile-conversation-management.js'
function fixture(fields={}){
 let chat={id:'chat',sessionId:'s',title:'旧标题',timeline:{revision:7},messages:[{text:'正文'}],...fields}, effects=0,failProject=false,busy=false,failCommit=false
 const deps={forSession:async sid=>sid==='s'?structuredClone(chat):null,read:async()=>structuredClone(chat),update:async(_id,mutate)=>{const next=await mutate(structuredClone(chat));if(failCommit)throw Error('disk');chat=next;effects++},project:async()=>{if(failProject)throw Error('index')},exclusive:async(_sid,work)=>work(),isBusy:()=>busy}
 return {get chat(){return chat},get effects(){return effects},api:createMobileConversationManagement(deps),restart:()=>createMobileConversationManagement(deps),projectionFailure:value=>failProject=value,commitFailure:value=>failCommit=value,busy:value=>busy=value}
}
const command=(kind,target,requestId='operation',title)=>({kind,target,requestId,...(title===undefined?{}:{title})})
test('元数据与回执同边界，重复请求不重复改动且返回当前视图',async()=>{
 const h=fixture(), target=await h.api.view('s'), request=command('rename',target,'rename','新标题')
 const result=await h.api.run('s',request);assert.equal(result.command.status,'completed');assert.equal(h.chat.title,'新标题')
 assert.deepEqual(h.chat.timeline,{revision:7});assert.deepEqual(h.chat.messages,[{text:'正文'}])
 await h.api.run('s',command('archive',result.target,'archive'))
 const before=h.effects,repeated=await h.api.run('s',request)
 assert.equal(h.effects,before);assert.equal(repeated.target.archived,true);assert.equal(repeated.command.resultId,result.command.resultId)
 await assert.rejects(h.api.run('s',{...request,title:'不同参数'}),{code:'MOBILE_CONVERSATION_CONFLICT'})
 const restored=await h.api.run('s',command('restore',repeated.target,'restore'));assert.equal(restored.target.archived,false)
})
test('提交失败不留效果；提交后索引失败只补投影，不重执行或伪造完成',async()=>{
 const h=fixture({mode:'script',requestMode:'dsh',scriptState:{cursor:2}}),request=command('rename',await h.api.view('s'),'rename','新标题')
 h.commitFailure(true);await assert.rejects(h.api.run('s',request),/disk/);assert.equal(h.chat.title,'旧标题')
 h.commitFailure(false);h.projectionFailure(true)
 const pending=await h.api.run('s',request);assert.equal(pending.command.status,'committed');assert.equal(h.chat.title,'新标题')
 h.projectionFailure(false)
 const recovered=await h.restart().query('s','rename');assert.equal(recovered.command.status,'completed');assert.equal(recovered.target.version,1)
 assert.deepEqual(h.chat.scriptState,{cursor:2})
})
test('管理剧本局不会开放卡片工作台、兼容模式或未知模式',async()=>{
 for(const fields of [{mode:'card'},{mode:'script',requestMode:'sillytavern'},{mode:'future'}]){
  const h=fixture(fields)
  await assert.rejects(h.api.view('s'),{code:'MOBILE_CONVERSATION_SESSION'})
  await assert.rejects(h.api.query('s','unknown'),{code:'MOBILE_CONVERSATION_SESSION'})
  assert.equal(h.effects,0)
 }
})
test('陈旧目标、忙碌、串局、危险身份与永久删除在提交前拒绝',async()=>{
 const h=fixture(),target=await h.api.view('s')
 h.busy(true);await assert.rejects(h.api.run('s',command('archive',target)),{code:'MOBILE_CONVERSATION_BUSY'});h.busy(false)
 await assert.rejects(h.api.run('s',command('archive',{...target,title:'已变化'})),{code:'MOBILE_CONVERSATION_STALE'})
 await assert.rejects(h.api.run('wrong',command('archive',target)),{code:'MOBILE_CONVERSATION_INVALID'})
 await assert.rejects(h.api.run('s',command('delete',target)),{code:'MOBILE_CONVERSATION_INVALID'})
 await assert.rejects(h.api.run('s',command('archive',target,'__proto__')),{code:'MOBILE_CONVERSATION_INVALID'})
 assert.equal(h.effects,0)
})
test('同ID进行中请求共享结果，查询不会把尚在提交的请求误报为不存在',async()=>{
 let release, entered
 const entry=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve)
 let chat={id:'chat',sessionId:'s',title:'title'},commits=0
 const api=createMobileConversationManagement({forSession:async()=>structuredClone(chat),read:async()=>structuredClone(chat),update:async(_id,mutate)=>{chat=await mutate(structuredClone(chat));commits++},project:async()=>{},exclusive:async(_id,work)=>{entered();await gate;return work()}})
 const request=command('rename',await api.view('s'),'same','New')
 const first=api.run('s',request);await entry
 const repeated=api.run('s',request),queried=api.query('s','same')
 await assert.rejects(api.run('s',{...request,title:'different'}),{code:'MOBILE_CONVERSATION_CONFLICT'})
 release();const results=await Promise.all([first,repeated,queried])
 assert.ok(results.every(result=>result.command.status==='completed'))
 assert.equal(commits,2,'one effect commit and one completion receipt only')
})
test('索引恢复持有同局互斥，旧投影不会覆盖随后归档',async()=>{
 let chat={id:'chat',sessionId:'s',title:'title'},broken=true,index,blocked,entered
 const entry=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>blocked=resolve)
 let hold=false
 const config={forSession:async()=>structuredClone(chat),read:async()=>structuredClone(chat),update:async(_id,mutate)=>{chat=await mutate(structuredClone(chat))},project:async value=>{if(broken)throw Error('disk');if(hold){entered();await gate}index={archived:value.mobileArchived===true,title:value.title}},exclusive:async(_id,work)=>work()}
 let api=createMobileConversationManagement(config)
 await api.run('s',command('rename',await api.view('s'),'rename','New'))
 broken=false;hold=true;api=createMobileConversationManagement(config)
 const query=api.query('s','rename');await entry
 await assert.rejects(api.run('s',command('archive',await api.view('s'),'archive')),{code:'MOBILE_CONVERSATION_BUSY'})
 blocked();await query;hold=false
 await api.run('s',command('archive',await api.view('s'),'archive'))
 assert.equal(index.archived,true)
})

test('RPC顶层严格限定身份字段，不接受路径和另一个Chat作为旁路参数',()=>{
 assert.equal(validateMobileConversationManagementRequest('getMobileConversationManagement',{sessionId:'s'}),true)
 for(const key of ['path','chatId','url','payload']) assert.throws(()=>validateMobileConversationManagementRequest('getMobileConversationManagement',{sessionId:'s',[key]:'outside'}),{code:'MOBILE_CONVERSATION_INVALID'})
 assert.equal(validateMobileConversationManagementRequest('unrelated',{}),false)
})
test('原型链同名请求身份不伪造回执或污染日志，仍可正常提交',async()=>{
 for(const id of ['toString','valueOf','hasOwnProperty','isPrototypeOf','propertyIsEnumerable','toLocaleString']){
  const f=fixture()
  assert.equal((await f.api.query('s',id)).command,null)
  assert.equal(f.effects,0)
  const response=await f.api.run('s',command('rename',await f.api.view('s'),id,'New'))
  assert.equal(response.command.status,'completed')
  assert.equal((await f.restart().query('s',id)).command.resultId,'conversation:'+id)
 }
})
test('显式放弃未提交请求留下持久失败身份，迟到原请求不执行；已提交操作不能被取消',async()=>{
 const f=fixture(),request=command('rename',await f.api.view('s'),'abandoned','Never')
 const stopped=await f.api.cancel('s',request)
 assert.equal(stopped.command.status,'failed')
 assert.equal(f.chat.title,'旧标题')
 assert.equal((await f.restart().run('s',request)).command.status,'failed')
 assert.equal(f.chat.title,'旧标题')
 const accepted=command('rename',await f.api.view('s'),'accepted','New')
 await f.api.run('s',accepted)
 const result=await f.api.cancel('s',accepted)
 assert.equal(result.command.status,'completed')
 assert.equal(f.chat.title,'New')
})
test('已经在处理的操作只核对最终结果，不因随后终止而撤销；异参终止明确拒绝',async()=>{
 let release,entered,chat={id:'chat',sessionId:'s',title:'Old'}
 const entry=new Promise(resolve=>entered=resolve),gate=new Promise(resolve=>release=resolve)
 const api=createMobileConversationManagement({forSession:async()=>structuredClone(chat),read:async()=>structuredClone(chat),update:async(_id,mutate)=>{chat=await mutate(structuredClone(chat))},project:async()=>{},exclusive:async(_id,work)=>{entered();await gate;return work()}})
 const request=command('rename',await api.view('s'),'running','New'),started=api.run('s',request)
 await entry;const cancellation=api.cancel('s',request)
 await assert.rejects(api.cancel('s',{...request,title:'Other'}),{code:'MOBILE_CONVERSATION_CONFLICT'})
 release();assert.equal((await started).command.status,'completed');assert.equal((await cancellation).command.status,'completed');assert.equal(chat.title,'New')
})
