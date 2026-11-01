import test from 'node:test'
import assert from 'node:assert/strict'
import{createMobileComposerBridge,patchMobileComposerClient}from'../tavern-plugin/lib/domain/mobile-composer-client.js'
function setup(){const events=[];const input={value:'draft',isConnected:true,blur(){events.push('blur')}};const env={document:{querySelector:()=>input,activeElement:input},CustomEvent:class{constructor(type,init){this.type=type;this.detail=init.detail}},dispatchEvent:e=>events.push(e),location:{assign:x=>events.push(x)}};const bridge=createMobileComposerBridge(env);bridge.activate('s');return{bridge,events,input,env}}
test('只有接受与observed同时满足才确认一次，不等模型回复',()=>{const{bridge,events}=setup();const t=bridge.begin('s','draft');t.bind('r');t.observed({reason:'observed'});assert.equal(events.filter(e=>e.type==='dsh-tavern-composer-accepted').length,0);t.accept();t.accept();assert.equal(events.filter(e=>e.type==='dsh-tavern-composer-accepted').length,1);assert.ok(events.includes('blur'))})
test('拒绝、待确认、旧会话和用户新草稿不误收键盘',()=>{const{bridge,events,input}=setup();bridge.begin('s','draft').accept();assert.ok(!events.includes('blur'));const t=bridge.begin('s','draft');t.bind('r');bridge.activate('other');t.accept();t.observed({reason:'observed'});assert.ok(!events.includes('blur'));bridge.activate('s');const n=bridge.begin('s','draft');n.bind('n');input.value='new draft';n.accept();n.observed({reason:'observed'});assert.ok(!events.includes('blur'))})
test('pinned真实发送模块内存补丁可解析、幂等且拒绝漂移',async()=>{const{createRequire}=await import('node:module');const{readFile}=await import('node:fs/promises');const{Script}=await import('node:vm');const require=createRequire(process.env.DSH_BOOT_MODULE);const source=await readFile(require.resolve('@deepseek-ai/dsh-client-ui-conversation/client'),'utf8');const patched=patchMobileComposerClient(source);new Script(patched);assert.equal(patchMobileComposerClient(patched),patched);assert.throws(()=>patchMobileComposerClient('drift'),/MOBILE_COMPOSER_HOST_DRIFT/)})

test('真实SDK sendSession：observed与准入组合、拒绝/附件失败不误确认',async()=>{
 const{createRequire}=await import('node:module'),{readFile}=await import('node:fs/promises'),vm=await import('node:vm');const require=createRequire(process.env.DSH_BOOT_MODULE)
 const source=patchMobileComposerClient(await readFile(require.resolve('@deepseek-ai/dsh-client-ui-conversation/client'),'utf8'))
 const start=source.indexOf('async sendSession('),end=source.indexOf('\n\t\t\t/**',start);assert.ok(start>0&&end>start)
 for(const outcome of ['accepted','rejected','pending','attachment']){
  const {bridge,events}=setup();let retire
  const session={sessionId:'s',getSnapshot:()=>({subagent:null}),beginSubmission({onRetire}){retire=onRetire;return{requestId:'request',abandon(){}}},async prompt(){retire({reason:outcome==='pending'?'failed':'observed'});return{ok:outcome!=='rejected'}}}
  const method=vm.runInNewContext('({'+source.slice(start,end)+'}).sendSession',{globalThis:{__DSH_TAVERN_COMPOSER__:bridge},nextPaint:async()=>{}})
  const service={resolveDraftAttachments:()=>[],fileUploads:{getSnapshot:()=>({})},settleSubmittedAttachments(){}}
  if(outcome==='attachment')await assert.rejects(method.call(service,session,'draft',['missing'],'queue'))
  else await method.call(service,session,'draft',[],'queue')
  assert.equal(events.filter(e=>e.type==='dsh-tavern-composer-accepted').length,outcome==='accepted'?1:0,outcome)
 }
})

test('迟到确认不打断其他正文/候选要求编辑器的键盘',()=>{const{bridge,events,env}=setup();const t=bridge.begin('s','draft');t.bind('late');env.document.activeElement={value:'other editor'};t.accept();t.observed({reason:'observed'});assert.ok(!events.includes('blur'));assert.ok(!events.includes('/__harmony_host__/keyboard-hide'));assert.equal(events.filter(e=>e.type==='dsh-tavern-composer-accepted').length,1)})

test('原生呈现桥异常不能把已接受发送变成失败',()=>{const{bridge,events,env}=setup();env.location.assign=()=>{throw Error('presentation unavailable')};const t=bridge.begin('s','draft');t.bind('r');t.accept();assert.doesNotThrow(()=>t.observed({reason:'observed'}));assert.equal(events.filter(e=>e.type==='dsh-tavern-composer-accepted').length,1)})

test('点击发送按钮取得焦点仍可收键盘，切换到其他编辑器则保持',()=>{const{bridge,events,env,input}=setup();const button={matches:s=>s==='button'};const root={contains:n=>n===button};input.closest=()=>root;env.document.activeElement=button;const t=bridge.begin('s','draft');t.bind('button');t.accept();t.observed({reason:'observed'});assert.ok(events.includes('/__harmony_host__/keyboard-hide'))})

test('多段contenteditable按可见换行比较，不用拼接的textContent误判新草稿',()=>{const{bridge,events,input}=setup();delete input.value;input.innerText='one\ntwo';input.textContent='onetwo';const t=bridge.begin('s','one\ntwo');t.bind('rich');t.accept();t.observed({reason:'observed'});assert.ok(events.includes('/__harmony_host__/keyboard-hide'))})

test('手机候选静默填草稿保留历史合并，不更新DOM选择或抢焦点；普通setDraft兼容', async()=>{
 const {createRequire}=await import('node:module'),{readFile}=await import('node:fs/promises'),vm=await import('node:vm');const require=createRequire(process.env.DSH_BOOT_MODULE);
 const source=patchMobileComposerClient(await readFile(require.resolve('@deepseek-ai/dsh-client-ui-conversation/client'),'utf8'));
 assert.ok(/setDraft: \(text, options\) => \{\s*this\.setDraft\(text, options\)/.test(source));
 const start=source.indexOf('\n\t\t\tsetDraft(text'),end=source.indexOf('\n\t\t\t/** Append ordered',start);assert.ok(start>0&&end>start);
 let selected=0,applied;const root={clear(){},append(){},selectEnd(){selected++}};
 const method=vm.runInNewContext('({'+source.slice(start,end)+'}).setDraft',{REFERENCE_PLACEHOLDER_RE:/NEVER_MATCH/g,nl:()=>root,es:()=>({append(){}}),Go:text=>text,xo:'history-merge'});
 const service={projection:{clipboardText:''},editor:{update(fn,options){fn();applied=options}}};
 method.call(service,'first\nsecond',{focus:false});assert.ok(applied.tag.includes('history-merge'));assert.ok(applied.tag.includes('skip-dom-selection'));assert.ok(applied.tag.includes('skip-selection-focus'));assert.equal(selected,1);
 method.call(service,'ordinary');assert.equal(applied.tag,'history-merge');
 assert.ok(!/editor\.getRootElement\(\)\?\.focus\(\{ preventScroll: true \}\);\s*editor\.focus/.test(source));
 assert.ok(source.includes('editor?.getRootElement()?.focus({ preventScroll: true });'));
});
