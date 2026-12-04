import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileForkPreparation } from '../tavern-plugin/lib/domain/mobile-conversation-fork-preparation.js'
import { createMobileCapabilities } from '../tavern-plugin/lib/domain/mobile-capabilities.js'

function fixture(count=55){
 const states=new Map(),events=[],messages=[]
 for(let index=1;index<=count;index++){
  const turn=index*2
  messages.push({role:'user',text:'session-source chat-source original-id '+turn},{role:'assistant',turn,text:'正文'+turn})
  events.push({seq:events.length,type:'turn/start',data:{turn}})
  events.push({seq:events.length,type:'assistant/message',data:{turn,message:{id:'native-'+turn,source:{kind:'model'},content:[{type:'text',text:'正文'+turn}]}}})
  events.push({seq:events.length,type:'turn/end',data:{turn,reason:{kind:'completed'}}})
  states.set(index,{id:'chat-source',sessionId:'session-source',cardPath:'cards/a.json',cardName:'Hero',mode:'story',requestMode:'dsh',_storageRevision:index,settleStatus:'done',messages:structuredClone(messages),
   guides:[{id:'guide',text:'保留叙事偏好',createdAt:1}],userProfileContextSnapshot:'偏好',mobileGenerationSettings:{schema:1,foreground:{provider:'fixture',model:'synth'},candidate:'inherit'},
   timeline:{schemaVersion:1,branchId:'branch-source',revision:index,checkpoints:Array.from({length:index-1},(_,i)=>({turn:(i+2)*2,beforeRevision:i+1}))}})
 }
 let current=states.get(count),busy=false
 const policy=createMobileCapabilities('harmonyos-basic')
 const deps={read:async sid=>sid==='session-source'?current:null,readRevision:async(_id,revision)=>states.get(revision),native:async()=>({events}),
  assertStatic:async chat=>{assert.equal(chat.mode,'story');policy.assertContent(chat.cardDefinitionSnapshot||{})},isBusy:async()=>busy}
 const api=createMobileForkPreparation(deps)
 return {api,current,events,states,deps,busy:value=>busy=value,setCurrent:value=>current=value}
}
const targets={chatId:'chat-mobile-fork-11111111-1111-4111-8111-111111111111',sessionId:'session-mobile-fork-22222222-2222-4222-8222-222222222222',branchId:'branch-mobile-fork-33333333-3333-4333-8333-333333333333'}
test('手机分支预览绑定真实历史与原生边界，新局不复制执行身份且正文不全局替换',async()=>{
 const f=fixture(),sourceBefore=structuredClone(f.current)
 f.states.get(54).macroState={userName:'城门旅人',local:{},global:{}}
 f.states.get(54).hiddenDshErrorTurns=[108,110]
 f.states.get(54).dialogueCommands={secret:'old-request'}
 f.states.get(54).rollbackUndo={ready:true,requestId:'old-undo'}
 f.states.get(54).mobileConversationManagement={requests:{old:{status:'completed'}}}
 Object.defineProperty(f.states.get(54),'apiKey',{enumerable:true,get(){throw Error('secret read')}})
 const preview=await f.api.prepare('session-source',108)
 assert.equal(preview.summary.turn,108)
 assert.equal(preview.target.atSeq,161)
 const fork=await f.api.materialize('session-source',preview.ticket,targets)
 assert.equal(fork.chat.id,targets.chatId)
 assert.equal(fork.chat.sessionId,targets.sessionId)
 assert.equal(fork.chat.timeline.branchId,targets.branchId)
 assert.deepEqual(fork.chat.timeline.checkpoints,[])
 assert.equal(preview.summary.requiresInheritedHistoryReadOnly,true)
 assert.deepEqual(fork.inheritedHistory,{messageCount:108,turn:108,atSeq:161,requiresMutationGuards:true})
 for(const key of ['dialogueCommands','rollbackUndo','mobileConversationManagement','apiKey'])assert.equal(Object.hasOwn(fork.chat,key),false)
 assert.equal(fork.chat.messages[0].text,'session-source chat-source original-id 2')
 assert.equal(fork.chat.messages.at(-1).text,'正文108')
 assert.deepEqual(fork.chat.macroState,{userName:'城门旅人',local:{},global:{}})
 assert.deepEqual(fork.chat.hiddenDshErrorTurns,[108])
 assert.equal(fork.chat.guides[0].text,'保留叙事偏好')
 assert.equal(fork.chat.mobileGenerationSettings.foreground.model,'synth')
 assert.deepEqual(f.current,sourceBefore)
 assert.deepEqual((await f.api.materialize('session-source',preview.ticket,targets)).chat,fork.chat)
})
test('只接受最近50个已完成可见轮次，不按不连续的原生轮号减50',async()=>{
 const f=fixture()
 await f.api.prepare('session-source',12)
 await assert.rejects(f.api.prepare('session-source',10),{code:'MOBILE_FORK_HISTORY_LIMIT'})
 f.events.at(-1).data.reason.kind='error'
 await assert.rejects(f.api.prepare('session-source',110),{code:'MOBILE_FORK_HISTORY_LIMIT'})
})
test('版本、正文或原生前缀变化拒绝物化，不静默更新预览目标',async()=>{
 for(const change of [f=>{f.current._storageRevision++},f=>{f.states.get(54).messages[0].text='修改'},f=>{f.events[1].data.message.content[0].text='同长修改'}]){
  const f=fixture(),preview=await f.api.prepare('session-source',108)
  change(f)
  await assert.rejects(f.api.materialize('session-source',preview.ticket,targets))
 }
})
test('源局忙碌、待确认写或选中边界仍有排队输入时均拒绝',async()=>{
 const f=fixture();f.busy(true)
 await assert.rejects(f.api.prepare('session-source',108),{code:'MOBILE_FORK_UNAVAILABLE'})
 f.busy(false);f.current.mobileConversationManagement={schema:1,requests:{r:{status:'committed'}}}
 await assert.rejects(f.api.prepare('session-source',108),{code:'MOBILE_FORK_PENDING'})
 delete f.current.mobileConversationManagement
 // Input inserted before the selected turn ended but consumed only in a later turn.
 f.events.splice(160,0,{type:'agent/inbox/spliced',data:{target:'next-turn',start:0,inserted:[{id:'queued'}]}})
 f.events.push({type:'agent/inbox/spliced',data:{target:'next-turn',start:0,removedCount:1,inserted:[]}})
 f.events.forEach((event,index)=>event.seq=index)
 await assert.rejects(f.api.prepare('session-source',108),{code:'MOBILE_FORK_INBOX'})
})
test('过期、重启、串局和不同新局身份不得复用预览',async()=>{
 const f=fixture(),preview=await f.api.prepare('session-source',108)
 await assert.rejects(f.api.materialize('another',preview.ticket,targets),{code:'MOBILE_FORK_TICKET'})
 await assert.rejects(createMobileForkPreparation(f.deps).materialize('session-source',preview.ticket,targets),{code:'MOBILE_FORK_TICKET'})
 await f.api.materialize('session-source',preview.ticket,targets)
 await assert.rejects(f.api.materialize('session-source',preview.ticket,{...targets,chatId:targets.chatId.replace('11111111','44444444')}),{code:'MOBILE_FORK_TARGET_CONFLICT'})
 let now=0;const timed=createMobileForkPreparation({...f.deps,now:()=>now}),old=await timed.prepare('session-source',108)
 now=600000;await assert.rejects(timed.materialize('session-source',old.ticket,targets),{code:'MOBILE_FORK_TICKET'})
})
test('异步读取期间即使适配器返回共享对象也不把变化后的版本冒充原预览',async()=>{
 const f=fixture();let checks=0
 const api=createMobileForkPreparation({...f.deps,assertStatic:async state=>{await f.deps.assertStatic(state);if(++checks===2)f.current._storageRevision++}})
 await assert.rejects(api.prepare('session-source',108),{code:'MOBILE_FORK_STALE'})
})
test('物化配方可用于锁定0.1.5-rc.2的真实SessionStore.fork，保留边界上下文且不带后续轮次',async t=>{
 const {mkdtemp,writeFile,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path'),{pathToFileURL}=await import('node:url')
 assert.ok(process.env.DSH_BOOT_MODULE,'pinned runtime is required, never skip')
 const url=pathToFileURL(process.env.DSH_BOOT_MODULE),{boot}=await import(url)
 const root=await mkdtemp(join(tmpdir(),'mobile-fork-native-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const config=join(root,'host.yml');await writeFile(config,'- name: '+new URL('../../dsh-session/lib/index.js',url).href+'\n')
 const ctx=await boot('mobile-fork-native-test',config);t.after(()=>ctx.fiber.dispose())
 const source=ctx.sessions.create('session-source')
 for(const turn of [2,4,6]){
  source.append('turn/start',{turn});source.append('step/start',{turn,step:1})
  source.append('user/message',{id:'u'+turn,role:'user',turn,content:[{type:'text',text:'session-source chat-source original-id '+turn}],source:{kind:'user'}},{surfaceOp:'append'})
  source.append('assistant/message',{turn,step:1,stream:[],message:{id:'a'+turn,role:'assistant',content:[{type:'text',text:'正文'+turn}],source:{kind:'model',provider:'fixture',model:'synthetic'}}},{surfaceOp:'append'})
  source.append('step/end',{turn,step:1});source.append('turn/end',{turn,reason:{kind:'completed'}})
 }
 const before=JSON.stringify(source.snapshotEvents()),f=fixture(3)
 const api=createMobileForkPreparation({...f.deps,native:async()=>source})
 const preview=await api.prepare('session-source',4),plan=await api.materialize('session-source',preview.ticket,targets)
 const child=ctx.sessions.fork(source,plan.native.atSeq,plan.native.targetSessionId)
 assert.equal(child.snapshotEvents().findLast(event=>event.type==='turn/end').data.turn,4)
 assert.equal(child.snapshotEvents().at(-1).type,'session/end-seed')
 assert.deepEqual(child.snapshotEvents().slice(0,plan.native.atSeq+1),source.snapshotEvents().slice(0,plan.native.atSeq+1))
 assert.equal(child.inheritedEventCount,plan.native.atSeq+1)
 assert.equal(child.deriveMessages().at(-1).content[0].text,'正文4')
 assert.equal(child.snapshotEvents().some(event=>event.data.turn===6),false)
 assert.equal(JSON.stringify(source.snapshotEvents()),before)
 assert.equal(child.header.parentSession,source.id)
 const {replaceSessionSurface}=await import('../tavern-plugin/lib/domain/session-surface-mutations.js')
 const oldSeq=source.snapshotEvents().findLast(event=>event.type==='assistant/message'&&event.data.turn===6).seq
 replaceSessionSurface(source,'assistant/message',{turn:6,step:1,message:{id:'edited-real',role:'assistant',content:[{type:'text',text:'真实已编辑正文'}],source:{kind:'model',provider:'fixture',model:'body-edit'}}},{start:oldSeq,end:oldSeq,sourceEventSeqs:[oldSeq]})
 f.current.messages.at(-1).text='真实已编辑正文'
 const editedPreview=await api.prepare('session-source',6)
 const editedTargets={chatId:targets.chatId.replace('11111111','aaaaaaaa'),sessionId:targets.sessionId.replace('22222222','bbbbbbbb'),branchId:targets.branchId.replace('33333333','cccccccc')}
 const editedPlan=await api.materialize('session-source',editedPreview.ticket,editedTargets)
 const editedChild=ctx.sessions.fork(source,editedPlan.native.atSeq,editedTargets.sessionId)
 assert.equal(editedChild.deriveMessages().at(-1).content[0].text,'真实已编辑正文')
 assert.equal(editedPlan.chat.messages.at(-1).text,'真实已编辑正文')
 assert.ok(editedPlan.native.atSeq>source.snapshotEvents().findLast(event=>event.type==='turn/end').seq)
 // In-memory fork only: this does not pretend that SessionStore persists it.
})
test('继承历史的hidden/incomplete只读标记不因白名单投影丢失',async()=>{
 const f=fixture();for(const state of f.states.values()){
  state.messages[1].hidden=true;state.messages[3] && (state.messages[3].incomplete=true)
 }
 const preview=await f.api.prepare('session-source',108),result=await f.api.materialize('session-source',preview.ticket,targets)
 assert.equal(result.chat.messages[1].hidden,true);assert.equal(result.chat.messages[3].incomplete,true)
})
test('原生身份哈希不执行额外getter或toJSON钩子',async()=>{
 for(const name of ['extra','toJSON']){
  const f=fixture();let reads=0
  Object.defineProperty(f.events[0],name,{enumerable:true,get(){reads++;throw Error('unexpected getter')}})
  await assert.rejects(f.api.prepare('session-source',108),{code:'MOBILE_FORK_JSON'})
  assert.equal(reads,0)
 }
 const hidden=fixture();let hiddenReads=0
 Object.defineProperty(hidden.events[0],'toJSON',{get(){hiddenReads++;return ()=>({})}})
 await assert.rejects(hidden.api.prepare('session-source',108),{code:'MOBILE_FORK_JSON'});assert.equal(hiddenReads,0)
 const f=fixture();let invoked=0;f.events[0].toJSON=()=>{invoked++;return {}}
 await assert.rejects(f.api.prepare('session-source',108),{code:'MOBILE_FORK_JSON'})
 assert.equal(invoked,0)
})
test('异步物化中票据过期时再次校验，不能在开始时有效就继续返回',async()=>{
 const f=fixture();let now=0,advance=false
 const api=createMobileForkPreparation({...f.deps,now:()=>now,assertStatic:async state=>{await f.deps.assertStatic(state);if(advance)now=600000}})
 const preview=await api.prepare('session-source',108);advance=true
 await assert.rejects(api.materialize('session-source',preview.ticket,targets),{code:'MOBILE_FORK_TICKET'})
})
test('已完成回合后的正文编辑纳入原生切点，不能给出Chat新正文加原生旧正文的配方',async()=>{
 const f=fixture(3)
 f.current.messages.at(-1).text='edited latest body'
 f.events.push({seq:f.events.length,type:'assistant/message',data:{turn:6,message:{id:'edited',source:{kind:'model'},content:[{type:'text',text:'edited latest body'}]}}})
 const preview=await f.api.prepare('session-source',6),result=await f.api.materialize('session-source',preview.ticket,targets)
 assert.equal(result.chat.messages.at(-1).text,'edited latest body')
 assert.equal(result.native.atSeq,9)
})
test('并发物化不能用一个预览绑定两个新局身份，票据缓存有界',async()=>{
 const f=fixture(3);let hold=false,release
 const gate=new Promise(resolve=>release=resolve)
 const api=createMobileForkPreparation({...f.deps,assertStatic:async state=>{await f.deps.assertStatic(state);if(hold)await gate}})
 const preview=await api.prepare('session-source',6);hold=true
 const a=api.materialize('session-source',preview.ticket,targets),b=api.materialize('session-source',preview.ticket,{...targets,chatId:targets.chatId.replace('11111111','44444444')})
 release();const results=await Promise.allSettled([a,b])
 assert.equal(results.filter(row=>row.status==='fulfilled').length,1)
 assert.equal(results.find(row=>row.status==='rejected').reason.code,'MOBILE_FORK_TARGET_CONFLICT')
 hold=false
 for(let index=0;index<64;index++)await api.prepare('session-source',6)
 await assert.rejects(api.materialize('session-source',preview.ticket,targets),{code:'MOBILE_FORK_TICKET'})
})
test('当前源局去重日志未知版本或未知状态不能作为空闲局放行',async()=>{
 for(const value of [{schema:2,entries:{}},{schema:1,entries:[]},{schema:1,entries:{r:{status:'future'}}}]){
  const f=fixture(3);f.current.dialogueCommands=value
  await assert.rejects(f.api.prepare('session-source',6),{code:'MOBILE_FORK_JOURNAL'})
 }
})

test('目标列表只返回最近50个完成可见轮次的惰性预览目标，不含正文或执行身份',async()=>{
 const f=fixture(),list=await f.api.list('session-source')
 assert.equal(list.turns.length,50);assert.equal(list.turns.at(-1).turn,110)
 assert.equal(list.turns[0].turn,12)
 assert.equal(list.requiresInheritedHistoryReadOnly,true)
 assert.ok(list.turns.every(row=>Object.keys(row).sort().join()==='messageCount,turn'))
})

async function scriptedForkFixture() {
 const {createScriptContinuity}=await import('../tavern-plugin/lib/domain/script-continuity.js')
 const {layoutMobileScriptSnapshot}=await import('../tavern-plugin/lib/domain/mobile-script-snapshot.js')
 const {readMobileOpeningSetup}=await import('../tavern-plugin/lib/domain/mobile-opening-setup.js')
 const snapshot={version:1,path:'materials/Old.md',text:['甲','乙','丙','丁','戊'].map(s=>s.repeat(551)+'。').join('\n\n')}
 const script=layoutMobileScriptSnapshot(snapshot), continuity=createScriptContinuity()
 const raw={name:'Hero',extensions:{dsh_tavern:{openingSetup:{version:2,fields:[
  {key:'route',type:'choice',label:'路线',options:[{label:'东',scriptStart:{chunk:2},variables:{route:'east'}}]}
 ],message:'走东路。'}}}}
 const f=fixture(2)
 let state=continuity.start(script,1)
 for(const [index,chat] of f.states){
  const event={nativeTurn:index*2,userText:'继续'}
  const preparing=continuity.transition({script,state,event:{...event,kind:'prepare'}})
  state=continuity.transition({script,state:preparing.state,event:{...event,kind:'commit'}}).state
  Object.assign(chat,{mode:'script',mobileScriptSnapshot:structuredClone(snapshot),scriptState:state,variables:{stat_data:{route:'east'}},
   mvu:{enabled:false},cardDefinitionSnapshot:{kind:'dsh-tavern-character-workspace',version:1,name:'Hero',raw},
   mobileOpeningReview:{version:1,digest:readMobileOpeningSetup(raw).digest,userName:'巡夜人',values:{route:'东'}},
   macroState:{userName:'巡夜人',local:{},global:{}}})
 }
 return {...f,snapshot,script,continuity,api:createMobileForkPreparation({...f.deps,assertStatic:async()=>{}})}
}

test('剧本分支继承选中轮次的锁定文本及游标，独立推进不改源局',async()=>{
 const f=await scriptedForkFixture(), before=structuredClone(f.current)
 const preview=await f.api.prepare('session-source',2)
 assert.equal(preview.summary.scriptCursor,2)
 const result=await f.api.materialize('session-source',preview.ticket,targets)
 assert.equal(result.chat.mode,'script')
 assert.deepEqual(result.chat.mobileScriptSnapshot,f.snapshot)
 assert.deepEqual(result.chat.variables,{stat_data:{route:'east'}})
 assert.equal(result.chat.macroState.userName,'巡夜人')
 assert.equal(result.chat.scriptState.cursor,2)
 assert.equal(result.chat.mobileForkBoundary.turn,2)
 assert.equal(result.chat.nativeCommits && Object.keys(result.chat.nativeCommits).length,0)
 const next=f.continuity.transition({script:f.script,state:result.chat.scriptState,event:{kind:'prepare',nativeTurn:3,userText:'另走一线'}})
 assert.match(next.reference.text,/丙{8}/)
 assert.deepEqual(f.current,before)
})

test('剧本分支拒绝历史快照替换、未提交进度及伪造开局数据',async()=>{
 for(const mutate of [
  f=>{f.states.get(1).mobileScriptSnapshot.text+='换了剧本'},
  f=>{f.states.get(1).scriptState.prepared={nativeTurn:2}},
  f=>{f.current.scriptState.prepared={nativeTurn:4}},
  f=>{f.states.get(1).variables.stat_data.route='west'},
  f=>{f.states.get(1).messages[1].nativeAnchor={turn:2,input:0,reply:1}},
  f=>{for(const chat of f.states.values()){chat.mode='story';delete chat.mobileScriptSnapshot;delete chat.scriptState}}
 ]) {
  const f=await scriptedForkFixture();mutate(f)
  await assert.rejects(f.api.prepare('session-source',2),/Mobile save|MOBILE_FORK/)
 }
})

test('自由故事分支同样保留经原表单复算的开局状态，不携带宏存储',async()=>{
 const {readMobileOpeningSetup}=await import('../tavern-plugin/lib/domain/mobile-opening-setup.js')
 const f=await scriptedForkFixture()
 for(const chat of f.states.values()){
  delete chat.mobileScriptSnapshot
  delete chat.scriptState
  chat.mode='story'
  const raw=chat.cardDefinitionSnapshot.raw
  raw.extensions.dsh_tavern.openingSetup.fields[0].options[0].scriptStart={mode:'story'}
  chat.mobileOpeningReview.digest=readMobileOpeningSetup(raw).digest
  Object.defineProperty(chat.macroState,'global',{enumerable:true,get(){assert.fail('fork must not read macro store')}})
 }
 const preview=await f.api.prepare('session-source',2)
 const fork=await f.api.materialize('session-source',preview.ticket,targets)
 assert.equal(fork.chat.mode,'story')
 assert.deepEqual(fork.chat.variables,{stat_data:{route:'east'}})
 assert.deepEqual(fork.chat.macroState,{userName:'巡夜人',local:{},global:{}})
 assert.deepEqual(fork.chat.mobileOpeningReview,f.states.get(1).mobileOpeningReview)
 assert.equal(preview.summary.scriptCursor,undefined)
})

// Round 6 is regenerated into the synthetic native round 7: its own reply
// replaces the old one on screen, and a model-only copy lands under round 6.
function regenerate(f,{story=6,synthetic=7,id='regen-'+synthetic}={}) {
 const end=f.events.findLast(event=>event.type==='turn/end'&&Number(event.data.turn)===story).seq
 f.events.push({seq:f.events.length,type:'turn/start',data:{turn:synthetic}})
 f.events.push({seq:f.events.length,type:'assistant/message',data:{turn:synthetic,message:{id,source:{kind:'model'},content:[{type:'text',text:'重生成正文'}]}}})
 f.events.push({seq:f.events.length,type:'turn/end',data:{turn:synthetic,reason:{kind:'completed'}}})
 f.events.push({seq:f.events.length,type:'assistant/message',data:{turn:story,message:{id:'tavern-regen:op',source:{kind:'model'},content:[{type:'text',text:'重生成正文'}]}},surfaceOp:{op:'replace',startSeq:end-1,endSeq:end-1}})
 f.current.messages.at(-1).text='重生成正文'
 f.current.regeneratedDshTurns={[story]:synthetic};f.current.suppressedDshTurns=[synthetic]
}
test('消息入口绑定玩家点的那条回复：重生成后的合成轮回复可用，被替换的旧回复和模型侧副本被拒',async()=>{
 const f=fixture(3);regenerate(f)
 const preview=await f.api.prepare('session-source',6,'regen-7')
 assert.equal(preview.summary.turn,6);assert.equal(preview.summary.messageCount,6)
 // The model-only copy that lands after the synthetic round belongs to the cut.
 assert.equal(preview.target.atSeq,f.events.length-1)
 assert.equal((await f.api.prepare('session-source',6)).target.atSeq,f.events.length-1,'the turn-only entry is unchanged')
 for(const messageId of ['native-6','tavern-regen:op','native-4','missing'])
  await assert.rejects(f.api.prepare('session-source',6,messageId),{code:'MOBILE_FORK_REPLY'})
 await assert.rejects(f.api.prepare('session-source',4,'regen-7'),{code:'MOBILE_FORK_REPLY'})
 assert.equal(f.events.filter(event=>event.surfaceOp?.op==='replace').length,1,'preview writes nothing')
})
test('物化时重验回复身份：预览后该轮又被重生成，即使存档版本未变也不按旧票据创建',async()=>{
 const f=fixture(3);regenerate(f)
 const preview=await f.api.prepare('session-source',6,'regen-7')
 regenerate(f,{synthetic:8})
 const result=await f.api.materialize('session-source',preview.ticket,targets).then(()=>({ok:true}),error=>error.code)
 assert.equal(result,'MOBILE_FORK_REPLY')
 const fresh=await f.api.prepare('session-source',6,'regen-8')
 assert.equal((await f.api.materialize('session-source',fresh.ticket,targets)).inheritedHistory.turn,6)
})
test('同一轮号重新开始后，前一次尝试的回复不再代表这一轮',async()=>{
 const f=fixture(3)
 f.events.push({seq:f.events.length,type:'turn/start',data:{turn:6}})
 f.events.push({seq:f.events.length,type:'assistant/message',data:{turn:6,message:{id:'again-6',source:{kind:'model'},content:[{type:'text',text:'重新开始'}]}}})
 f.events.push({seq:f.events.length,type:'turn/end',data:{turn:6,reason:{kind:'completed'}}})
 await assert.rejects(f.api.prepare('session-source',6,'native-6'),{code:'MOBILE_FORK_REPLY'})
 assert.equal((await f.api.prepare('session-source',6,'again-6')).summary.turn,6)
})
test('回退掉的轮次不再是分支目标，旧回复身份不会落到别的轮次',async()=>{
 const f=fixture(3)
 f.current.messages.splice(-2)
 assert.equal(f.current.messages.at(-1).turn,4)
 await assert.rejects(f.api.prepare('session-source',6,'native-6'),{code:'MOBILE_FORK_HISTORY_LIMIT'})
 assert.equal((await f.api.prepare('session-source',4,'native-4')).summary.turn,4)
})
test('目标列表不读取完整历史；缺失快照在预览返回明确错误',async()=>{
 const f=await scriptedForkFixture()
 f.states.delete(1)
 assert.deepEqual((await f.api.list('session-source')).turns.map(row=>row.turn),[2,4])
 await assert.rejects(f.api.prepare('session-source',2),{code:'MOBILE_FORK_HISTORY_STATE'})
})
