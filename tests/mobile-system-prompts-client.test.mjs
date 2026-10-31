import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFile} from 'node:fs/promises'
const source=await readFile(new URL('../tavern-plugin/src/client/features/system-prompts.js',import.meta.url),'utf8')
function setup(call, memory=new Map()) {
 let slots=[],cursor=0,effects=[],tree;const navigations=[]
 const React={createElement:(type,props,...children)=>({type,props:props||{},children:children.flat(Infinity)}),useState(init){let i=cursor++;if(!(i in slots))slots[i]=typeof init==='function'?init():init;return [slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(init){let i=cursor++;return slots[i]??=( {current:init})},useEffect(fn){let i=cursor++;if(!(i in slots)){slots[i]=true;effects.push(fn)}}}
 const ctx={React,TextEncoder,crypto:{randomUUID:()=> '11111111-1111-4111-8111-111111111111'}}
 const factory=vm.runInNewContext(source+'; createMobileSystemPromptsComponent',ctx)
 const Component=factory(React,call,{getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k)},async()=>true,path=>navigations.push(path))
 const render=()=>{cursor=0;tree=Component();return tree}
 const walk=(predicate,node)=>!node||typeof node!=='object'?[]:[...(predicate(node)?[node]:[]),...node.children.flatMap(n=>walk(predicate,n))];const find=predicate=>walk(predicate,render())
 const click=async label=>{find(n=>n.type==='button'&&n.children.includes(label))[0].props.onClick();await tick()}
 render();return {render,find,click,memory,navigations,mount:async()=>{effects.forEach(f=>f());await tick()},edit:(text)=>find(n=>n.type==='textarea')[0].props.onChange({target:{value:text}})}
}
const tick=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r))}
const view={version:'v1',prompts:[{name:'system-append',label:'附加指令',text:'old',customized:true}],systemAppendEnabled:false}
test('手机先持久化身份再提交；响应丢失仅查询，草稿保留',async()=>{
 const calls=[];const memory=new Map();let saved=false
 const ui=setup(async(method,args)=>{calls.push(method);if(method==='getMobileSystemPrompts')return {view};if(method==='submitMobileSystemPrompts'){assert.ok(memory.size);saved=true;throw Error('lost')};return {operation:null,view}},memory)
 await ui.mount();ui.edit('draft');await ui.click('保存此项');assert.equal(saved,true)
 assert.equal(ui.find(n=>n.type==='textarea')[0].props.value,'draft')
 await ui.click('查询原请求');assert.equal(calls.filter(m=>m==='submitMobileSystemPrompts').length,1)
 assert.ok(memory.size);assert.ok(calls.includes('queryMobileSystemPrompts'))
})

test('重开恢复原身份与草稿，不自动提交；查询完成只清目标草稿',async()=>{
 const mem=new Map();let first=true
 const call=async(method,args)=>{if(method==='getMobileSystemPrompts')return {view};if(method==='submitMobileSystemPrompts'){first=false;throw Error('lost')};assert.equal(args.requestId,'11111111-1111-4111-8111-111111111111');return {operation:{requestId:args.requestId,status:'completed'},view:{...view,prompts:[{...view.prompts[0],text:'new'}]}}}
 const ui=setup(call,mem);await ui.mount();ui.edit('new');await ui.click('保存此项');assert.equal(first,false)
 const calls=[];const reopened=setup((...args)=>{calls.push(args[0]);return call(...args)},mem);await reopened.mount()
 assert.equal(reopened.find(n=>n.type==='textarea')[0].props.value,'new');assert.deepEqual(calls,['getMobileSystemPrompts']);await reopened.click('查询原请求')
 assert.equal(mem.size,0);assert.equal(reopened.find(n=>n.type==='textarea')[0].props.value,'new');assert.ok(!calls.includes('submitMobileSystemPrompts'))
})
test('版本冲突保留编辑草稿并展示最新视图，不自动重试',async()=>{
 let submitted=0;const ui=setup(async(method,args)=>method==='getMobileSystemPrompts'?{view}:(submitted++,{operation:{requestId:args.request.requestId,status:'failed',errorCode:'VERSION_CONFLICT'},view:{...view,version:'v2'}}))
 await ui.mount();ui.edit('keep me');await ui.click('保存此项');assert.equal(submitted,1);assert.equal(ui.find(n=>n.type==='textarea')[0].props.value,'keep me');assert.ok(ui.find(n=>n.props.role==='alert').length)
})
test('存储不可用时禁止提交，不降级为临时身份',async()=>{
 let writes=0;const ui=setup(async method=>{if(method==='submitMobileSystemPrompts')writes++;return {view}},{get(){throw Error('denied')}})
 await ui.mount();assert.equal(ui.find(n=>n.type==='textarea')[0].props.disabled,true);assert.equal(writes,0)
})
test('导入先校验与预览，确认才提交；开关未写入payload',async()=>{
 const calls=[];const ui=setup(async(method,args)=>{calls.push({method,args});if(method==='getMobileSystemPrompts')return {view};return {operation:{requestId:args.request.requestId,status:'completed'},view}})
 await ui.mount();const file={size:100,text:async()=>JSON.stringify({spec:'dsh-tavern.system-prompts',version:1,prompts:{'system-append':'imported'},systemAppendEnabled:true})}
 ui.find(n=>n.type==='input')[0].props.onChange({target:{files:[file],value:'file'}});await tick();assert.equal(calls.length,1);assert.ok(ui.find(n=>n.props['aria-label']==='导入差异预览').length)
 await ui.click('确认整套替换');const req=calls[1].args.request;assert.equal(req.kind,'import');assert.deepEqual(Object.keys(req.payload),['payload']);assert.equal(req.payload.enabled,undefined)
})
test('坏文件和超限不提交，不展示成功',async()=>{
 const calls=[];const ui=setup(async method=>{calls.push(method);return {view}});await ui.mount()
 for(const file of [{size:1048577,text:async()=>{throw Error('must not read')}},{size:4,text:async()=>'nope'}]){ui.find(n=>n.type==='input')[0].props.onChange({target:{files:[file],value:'x'}});await tick();assert.ok(ui.find(n=>n.props.role==='alert').length)}
 assert.deepEqual(calls,['getMobileSystemPrompts'])
})
test('授权导出仅打开固定JSON保存票据，不误报完成',async()=>{
 const calls=[];const ui=setup(async method=>{calls.push(method);if(method==='getMobileSystemPrompts')return {view};return {transfer:{ticket:'22222222-2222-4222-8222-222222222222'}}})
 await ui.mount();await ui.click('导出 JSON');assert.deepEqual(ui.navigations,['/__harmony_host__/system-prompts-save/22222222-2222-4222-8222-222222222222']);assert.deepEqual(calls,['getMobileSystemPrompts','prepareMobileSystemPromptsExport']);assert.ok(!ui.find(n=>n.props.role==='status').some(n=>n.children.some(c=>typeof c==='string'&&c.includes('已导出'))))
})
test('12项全目录可编辑；手机支持与仅保存提示明确',async()=>{
 const {SYSTEM_PROMPT_DEFINITIONS}=await import('../tavern-plugin/lib/prompt-catalog.js')
 const ui=setup(async()=>({view:{...view,prompts:SYSTEM_PROMPT_DEFINITIONS.map(x=>({...x,text:'original'}))}}));await ui.mount();assert.equal(ui.find(n=>n.type==='textarea').length,12)
 const notes=ui.find(n=>n.props.role==='note').map(n=>n.children.join(''));assert.equal(notes.filter(s=>s.includes('仅保存')).length,8)
})

test('超长草稿提交前拒绝，不写outbox且保留草稿',async()=>{
 const calls=[],memory=new Map();const ui=setup(async method=>{calls.push(method);return {view}},memory)
 await ui.mount();ui.edit('x'.repeat(100001));await ui.click('保存此项')
 assert.equal(calls.includes('submitMobileSystemPrompts'),false);assert.equal(memory.size,0)
 assert.equal(ui.find(n=>n.type==='textarea')[0].props.value.length,100001)
})

test('业务拒绝响应丢失，重开查询failed解除pending且保留草稿',async()=>{
 const memory=new Map();const call=async(method,args)=>{
  if(method==='getMobileSystemPrompts')return {view}
  if(method==='submitMobileSystemPrompts')throw Error('synthetic lost response')
  return {operation:{requestId:args.requestId,status:'failed',errorCode:'MOBILE_SYSTEM_PROMPTS_INVALID'},view}
 }
 const first=setup(call,memory);await first.mount();first.edit('my draft');await first.click('保存此项')
 const reopened=setup(call,memory);await reopened.mount();await reopened.click('查询原请求')
 assert.equal(memory.size,0);assert.equal(reopened.find(n=>n.type==='textarea')[0].props.value,'my draft')
 assert.equal(reopened.find(n=>n.type==='textarea')[0].props.disabled,false)
})
