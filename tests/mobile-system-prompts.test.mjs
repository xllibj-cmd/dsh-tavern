import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileSystemPrompts } from '../tavern-plugin/lib/domain/mobile-system-prompts.js'
function fixture(){let doc={},writes=0;const api=createMobileSystemPrompts({read:async()=>structuredClone(doc),update:async f=>{const next=f(structuredClone(doc));doc=next;writes++;return next}});return {api,doc:()=>doc,writes:()=>writes}}
test('原子写入、重试返回当前视图、相同身份不同参数拒绝',async()=>{
 const f=fixture(),{view}=await f.api.get({});assert.equal(view.prompts.length,12)
 const request={requestId:'test-save-1',expectedVersion:view.version,kind:'save',payload:{name:'story',text:'新正文规则'}}
 const first=await f.api.submit({request});assert.equal(first.operation.status,'completed');assert.equal(f.writes(),1)
 const v=first.view.version;await f.api.submit({request:{requestId:'test-toggle-1',expectedVersion:v,kind:'setAppendEnabled',payload:{enabled:false}}})
 const retry=await f.api.submit({request});assert.equal(retry.view.systemAppendEnabled,false);assert.equal(f.writes(),2)
 await assert.rejects(f.api.submit({request:{...request,payload:{name:'story',text:'不同'}}}),/ID_REUSED/)
 assert.equal((await f.api.query({requestId:'missing'})).operation,null)
})
test('未知参数与带凭据导出字段拒绝，开关/空内容及冲突保留',async()=>{
 const f=fixture();let {view}=await f.api.get({});
 assert.equal((await f.api.submit({request:{requestId:'x',expectedVersion:view.version,kind:'save',payload:{name:'card-system',text:'',TOKEN:'secret'}}})).operation.status,'failed')
 const saved=await f.api.submit({request:{requestId:'empty',expectedVersion:view.version,kind:'save',payload:{name:'card-system',text:''}}});assert.equal(saved.operation.status,'completed')
 await f.api.submit({request:{requestId:'off',expectedVersion:saved.view.version,kind:'setAppendEnabled',payload:{enabled:false}}})
 const conflict=await f.api.submit({request:{requestId:'stale',expectedVersion:view.version,kind:'resetAll',payload:{}}});assert.equal(conflict.operation.errorCode,'MOBILE_SYSTEM_PROMPTS_VERSION_CONFLICT')
 const current=(await f.api.get({})).view
 await f.api.submit({request:{requestId:'reset',expectedVersion:current.version,kind:'resetAll',payload:{}}})
 assert.equal((await f.api.get({})).view.systemAppendEnabled,false)
 const {bytes,filename}=await f.api.export({});assert.equal(filename,'dsh-tavern-system-prompts.json');assert.deepEqual(Object.keys(JSON.parse(bytes)),['spec','version','prompts']);assert.equal(JSON.parse(bytes).version,1)
})
test('请求身份不受对象原型属性干扰',async()=>{const f=fixture();let {view}=await f.api.get({});await f.api.submit({request:{requestId:'first',expectedVersion:view.version,kind:'resetAll',payload:{}}});view=(await f.api.get({})).view;const result=await f.api.submit({request:{requestId:'constructor',expectedVersion:view.version,kind:'resetAll',payload:{}}});assert.equal(result.operation.status,'completed')})
test('提交写入失败不发布成功，重启后可按原身份重试',async()=>{
 let document={},interrupt=true;const create=()=>createMobileSystemPrompts({read:async()=>structuredClone(document),update:async f=>{const next=f(structuredClone(document));if(interrupt)throw new Error('synthetic interruption');document=next;return next}})
 let api=create();const {view}=await api.get({}),request={requestId:'interrupted',expectedVersion:view.version,kind:'save',payload:{name:'story',text:'恢复验证'}}
 await assert.rejects(api.submit({request}),/synthetic interruption/);assert.equal((await api.query({requestId:request.requestId})).operation,null)
 interrupt=false;api=create();assert.equal((await api.submit({request})).operation.status,'completed')
})
test('原版JSON往返保留关闭开关，拒绝超限及缺项；无关设置不改变版本且不导出',async()=>{
 let doc={modelKey:'SYNTHETIC_SECRET_MARKER'};const api=createMobileSystemPrompts({read:async()=>structuredClone(doc),update:async f=>doc=f(structuredClone(doc))})
 let {view}=await api.get({});const version=view.version;doc.otherSetting=true;assert.equal((await api.get({})).view.version,version)
 const out=await api.export({});assert.equal(out.bytes.includes('SYNTHETIC_SECRET_MARKER'),false)
 await api.submit({request:{requestId:'disable',expectedVersion:version,kind:'setAppendEnabled',payload:{enabled:false}}});view=(await api.get({})).view
 const imported=await api.submit({request:{requestId:'import',expectedVersion:view.version,kind:'import',payload:{payload:{kind:'text',name:'system.json',text:out.bytes.toString()}}}});assert.equal(imported.view.systemAppendEnabled,false)
 assert.equal((await api.submit({request:{requestId:'large',expectedVersion:imported.view.version,kind:'import',payload:{payload:{text:'x'.repeat(1024*1024+1)}}}})).operation.errorCode,'MOBILE_SYSTEM_PROMPTS_LIMIT')
 assert.equal((await api.submit({request:{requestId:'missing-field',expectedVersion:imported.view.version,kind:'import',payload:{payload:{text:JSON.stringify({spec:'dsh-tavern.system-prompts',version:1,prompts:{}})}}}})).operation.status,'failed')
})

test('合法身份的超长正文与坏导入原子记录failed，查询与重启可终结pending',async()=>{
 const f=fixture(),{view}=await f.api.get({})
 for(const [requestId,kind,payload] of [['too-long','save',{name:'story',text:'x'.repeat(100001)}],['bad-import','import',{payload:{text:'{'}}]]){
  const request={requestId,expectedVersion:view.version,kind,payload}
  const result=await f.api.submit({request});assert.equal(result.operation.status,'failed')
  assert.equal((await f.api.query({requestId})).operation.status,'failed')
  assert.equal(result.view.version,view.version)
  assert.equal((await f.api.submit({request})).operation.status,'failed')
 }
})

test('拒绝回执原子写入中断不发布失败，重启用同身份得到failed且不改正文',async()=>{
 let document={},interrupt=true
 const create=()=>createMobileSystemPrompts({read:async()=>structuredClone(document),update:async f=>{const next=f(structuredClone(document));if(interrupt)throw Error('durability interruption');document=next;return next}})
 let api=create();const {view}=await api.get({});const request={requestId:'rejected-interrupted',expectedVersion:view.version,kind:'save',payload:{name:'story',text:'x'.repeat(100001)}}
 await assert.rejects(api.submit({request}),/durability interruption/);assert.equal((await api.query({requestId:request.requestId})).operation,null)
 interrupt=false;api=create();assert.equal((await api.submit({request})).operation.status,'failed');assert.equal((await api.get({})).view.version,view.version)
})
