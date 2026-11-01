import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import{readFile}from'node:fs/promises'
const source=await readFile(new URL('../tavern-plugin/src/client/features/play-controls.js',import.meta.url),'utf8')
const body=source.slice(source.indexOf('function CandidateQuestion(props)'),source.indexOf('function CandidateGuidePanel(props)'))
function setup(mode='after-send',phone=true){
 let writes=[];let slots=[],cursor=0,effects=[],draft='manual',running=false,panel={sessionId:'s',messageId:'a',phase:'ready',taskId:'task',expanded:true,choices:[{text:'one'},{text:'two'}]}
 const window=new EventTarget();const memory=new Map();window.localStorage={getItem:k=>memory.get(k)??null,setItem:(k,v)=>memory.set(k,v)};window.matchMedia=()=>({matches:true});const document=new EventTarget()
 const React={useSyncExternalStore:(_sub,get)=>get(),createElement:(type,props,...children)=>({type,props:props||{},children:children.flat(Infinity)}),useState(init){let i=cursor++;if(!(i in slots))slots[i]=init;return[slots[i],v=>slots[i]=typeof v==='function'?v(slots[i]):v]},useRef(init){let i=cursor++;return slots[i]??={current:init}},useEffect(fn){let i=cursor++;if(!(i in slots)){slots[i]=true;effects.push(fn)}}}
 const ctx={React,window,document,TAVERN_HARMONY_BASIC:phone,TAVERN_MOBILE_QUERY:'(max-width: 768px)',useCandidatePreferences:()=>mode,useCandidatePanel:()=>panel,useTavernSessionMode:()=> 'story',latestTavernAssistantMessageId:()=> 'a',candidatePanel:{get value(){return panel}},consumedCandidateBatches:new WeakSet(),setCandidatePanel:v=>{panel=v},isPlayMode:()=>true}
 const panelCode=source.slice(source.indexOf('const candidatePanel ='),source.indexOf('function candidateRequestId()'));const api=vm.runInNewContext(panelCode+body+';({C:CandidateQuestion,get:()=>candidatePanel.value,set:setCandidatePanel})',ctx);const C=api.C;api.set(panel)
 const props={sessionId:'s',useInput:fn=>fn({draft}),useSession:fn=>fn({running}),useChat:fn=>fn({}),inputActions:{setDraft:(v,options)=>{draft=v;writes.push({value:v,options})}}}
 const render=()=>{cursor=0;return C(props)},walk=(node,p)=>node&&typeof node==='object'?[...(p(node)?[node]:[]),...node.children.flatMap(n=>walk(n,p))]:[]
 render();effects.forEach(f=>f())
 const options=()=>walk(render(),n=>n.props.className?.includes('question-option'))
 return{render,options,window,document,writes,get panel(){return api.get()},get draft(){return draft},run(){running=true},event(type,detail){window.dispatchEvent(new CustomEvent(type,{detail}))}}
}
test('after-send 多选及聚焦/运行不隐藏，只在匹配确认后收起',()=>{const f=setup();f.options()[0].props.onClick();f.options()[1].props.onClick();assert.equal(f.draft,'manual\none\ntwo');const focus=new Event('focusin');Object.defineProperty(focus,'target',{value:{matches:()=>true}});f.document.dispatchEvent(focus);assert.equal(f.panel.expanded,true);f.run();assert.ok(f.render());f.event('dsh-tavern-composer-begin',{sessionId:'s',token:1});f.event('dsh-tavern-composer-accepted',{sessionId:'other',token:1});assert.ok(f.panel);f.event('dsh-tavern-composer-accepted',{sessionId:'s',token:1});assert.equal(f.panel,null)})
test('after-fill 单选即隐藏；取消选择不误删手改行',()=>{const f=setup('after-fill');f.options()[0].props.onClick();assert.equal(f.panel,null);const g=setup();g.options()[0].props.onClick();g.options()[0].props.onClick();assert.equal(g.draft,'manual')})

test('手机两种候选模式及取消都静默填草稿，桌面保持默认焦点语义',()=>{
 for(const mode of ['after-send','after-fill']){const f=setup(mode);f.options()[0].props.onClick();assert.equal(f.writes[0].options?.focus,false);if(mode==='after-send'){f.options()[0].props.onClick();assert.equal(f.writes[1].options?.focus,false);}}
 const desktop=setup('after-send',false);desktop.options()[0].props.onClick();assert.equal(desktop.writes[0].options,undefined);
})
