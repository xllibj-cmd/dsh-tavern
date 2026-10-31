import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
const source=readFileSync(new URL('../tavern-plugin/src/client/features/play-controls.js',import.meta.url),'utf8')
const panelCode=source.slice(source.indexOf('const candidatePanel ='),source.indexOf('function candidateRequestId()'))
function setup(storage=new Map(),mobile=true){
 const window=new EventTarget();window.localStorage={getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)}
 const ctx={window,TAVERN_HARMONY_BASIC:mobile,React:{},console}
 const api=vm.runInNewContext(panelCode+`;({ready:readyCandidatePanel,set:setCandidatePanel,get:()=>candidatePanel.value})`,ctx)
 return {...api,storage,event:(name,sessionId,token)=>window.dispatchEvent(new CustomEvent('dsh-tavern-composer-'+name,{detail:{sessionId,token}})),batch:(s='A',m='m',t='task1')=>api.ready(s,m,{choices:[{text:'SECRET_PROSE'}]},t)}
}
test('真实任务批次在接受后消费，反序列化、切回和刷新不重现；相同选项的新任务可见',()=>{
 const f=setup();f.set(f.batch());f.event('begin','A',1);f.event('accepted','A',1)
 assert.equal(f.get(),null)
 f.set(JSON.parse(JSON.stringify(f.batch())));assert.equal(f.get(),null)
 const reloaded=setup(f.storage);reloaded.set(reloaded.batch());assert.equal(reloaded.get(),null)
 reloaded.set(reloaded.batch('A','m','task2'));assert.equal(reloaded.get().taskId,'task2')
 assert.ok(!JSON.stringify([...f.storage]).includes('SECRET_PROSE'))
})
test('A发送后组件卸载切B，A迟到接受只消费A，不清B；回A仍隐藏',()=>{
 const f=setup();f.set(f.batch());f.event('begin','A',2);f.set(null)
 f.set(f.batch('B','m','task1'));f.event('accepted','A',2)
 assert.equal(f.get().sessionId,'B');f.set(null);f.set(f.batch());assert.equal(f.get(),null)
})
test('接受绑定begin时批次，不误消费后来新任务，也不接受错会话或错token',()=>{
 const f=setup();f.set(f.batch());f.event('begin','A',3)
 f.set(f.batch('A','m','new'));f.event('accepted','B',3);f.event('accepted','A',9);assert.equal(f.get().taskId,'new')
 f.event('accepted','A',3);assert.equal(f.get().taskId,'new')
 f.set(null);f.set(f.batch());assert.equal(f.get(),null)
 f.set(f.batch('A','other','task1'));assert.equal(f.get().messageId,'other')
})
test('无确认不消费；同token在不同会话独立；重复确认幂等',()=>{
 const f=setup();f.set(f.batch());f.event('begin','A',4)
 const reload=setup(f.storage);reload.set(reload.batch());assert.ok(reload.get())
 f.set(f.batch('B'));f.event('begin','B',4);f.event('accepted','A',4);assert.equal(f.get().sessionId,'B')
 f.event('accepted','B',4);f.event('accepted','B',4);assert.equal(f.get(),null)
})
test('桌面不处理手机发送事件；缺少真实taskId不伪造消费身份',()=>{
 const desktop=setup(new Map(),false);desktop.set(desktop.batch());desktop.event('begin','A',1);desktop.event('accepted','A',1);assert.ok(desktop.get());assert.equal(desktop.storage.size,0)
 const f=setup();f.set(f.batch('A','m',''));f.event('begin','A',1);f.event('accepted','A',1);assert.ok(f.get());assert.equal(f.storage.size,0)
})
test('重复begin不把已在途请求改绑到新任务',()=>{
 const f=setup();f.set(f.batch());f.event('begin','A',5)
 f.set(f.batch('A','m','new'));f.event('begin','A',5);f.event('accepted','A',5)
 assert.equal(f.get().taskId,'new');f.set(null);f.set(f.batch());assert.equal(f.get(),null)
})
test('CandidateAction使用协调任务taskId而不是候选结果字段',()=>{
 const start=source.indexOf('if (taskForMessage.status === "succeeded"')
 const end=source.indexOf('\n\t\t\t\tif (taskForMessage.terminal)',start)
 const projection=source.slice(start,end)
 const window=new EventTarget();window.localStorage={getItem:()=>null,setItem:()=>{}}
 const api=vm.runInNewContext(panelCode+`;({project:function(taskForMessage){const props={sessionId:'A',messageId:'m'};const setCandidateGuidePanel=()=>{};${projection}}, get:()=>candidatePanel.value})`,{window,TAVERN_HARMONY_BASIC:true})
 api.project({taskId:'real-mailbox-task',status:'succeeded',result:{candidates:{taskId:'not-authoritative',choices:['text']}}})
 assert.equal(api.get().taskId,'real-mailbox-task')
})
function questionFixture(mode='after-send',mobile=true){
 let slots=[],cursor=0,effects=[],draft='manual',running=false
 const window=new EventTarget();window.matchMedia=()=>({matches:true});window.localStorage={getItem:()=>null,setItem:()=>{}}
 const document=new EventTarget()
 const React={createElement:(type,props,...children)=>({type,props:props||{},children:children.flat(Infinity)}),useSyncExternalStore:(_sub,get)=>get(),useState(init){const i=cursor++;if(!(i in slots))slots[i]=init;return [slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(init){const i=cursor++;return slots[i]??={current:init}},useEffect(fn){const i=cursor++;if(!(i in slots)){slots[i]=true;effects.push(fn)}}}
 const body=source.slice(source.indexOf('function CandidateQuestion(props)'),source.indexOf('function CandidateGuidePanel(props)'))
 const api=vm.runInNewContext(panelCode+body+`;({C:CandidateQuestion,set:setCandidatePanel,ready:readyCandidatePanel,get:()=>candidatePanel.value})`,{React,window,document,TAVERN_HARMONY_BASIC:mobile,TAVERN_MOBILE_QUERY:'(max-width:768px)',useCandidatePreferences:()=>mode,useTavernSessionMode:()=> 'story',latestTavernAssistantMessageId:()=> 'm',isPlayMode:()=>true})
 api.set({...api.ready('A','m',{choices:[{text:'one'},{text:'two'}]},'task'),expanded:true})
 const props={sessionId:'A',useInput:fn=>fn({draft}),useSession:fn=>fn({running}),useChat:fn=>fn({}),inputActions:{setDraft:v=>draft=v}}
 const render=()=>{cursor=0;return api.C(props)}
 const walk=n=>n&&typeof n==='object'?[n,...n.children.flatMap(walk)]:[]
 render();effects.forEach(fn=>fn())
 return {...api,render,window,document,options:()=>walk(render()).filter(n=>n.props.className?.includes('question-option')),get draft(){return draft},run:()=>{running=true}}
}
test('真实面板接线保持after-send多选、focus/running不收起，确认后收起',()=>{
 const f=questionFixture();f.options()[0].props.onClick();f.options()[1].props.onClick();assert.equal(f.draft,'manual\none\ntwo')
 const focus=new Event('focusin');Object.defineProperty(focus,'target',{value:{matches:()=>true}});f.document.dispatchEvent(focus);assert.equal(f.get().expanded,true)
 f.run();assert.ok(f.render())
 f.window.dispatchEvent(new CustomEvent('dsh-tavern-composer-begin',{detail:{sessionId:'A',token:8}}))
 f.window.dispatchEvent(new CustomEvent('dsh-tavern-composer-accepted',{detail:{sessionId:'A',token:8}}))
 assert.equal(f.get(),null)
})
test('桌面after-fill仍选即隐藏；after-send仍可再次取消选择',()=>{
 const desktop=questionFixture('after-fill',false);desktop.options()[0].props.onClick();assert.equal(desktop.get(),null)
 const multi=questionFixture();multi.options()[0].props.onClick();multi.options()[0].props.onClick();assert.equal(multi.draft,'manual')
})
