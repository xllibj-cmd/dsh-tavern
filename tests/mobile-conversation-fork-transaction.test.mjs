import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {createMobileForkStore} from '../tavern-plugin/lib/domain/mobile-conversation-fork-store.js'
import {createMobileForkTransaction} from '../tavern-plugin/lib/domain/mobile-conversation-fork-transaction.js'
const request={requestId:'fork-once',sessionId:'source',ticket:'11111111-1111-4111-8111-111111111111'}
async function fixture(t){
 const root=await mkdtemp('/private/tmp/fork-transaction-');t.after(()=>rm(root,{recursive:true,force:true}))
 const store=await createMobileForkStore({root}),visible=new Map(),calls={materialize:0,native:0,publish:0,admitted:0}
 const deps={store,withSource:async(id,work)=>{assert.equal(id,'source');calls.admitted++;return work()},
  preparation:{async materialize(id,ticket,targets){calls.materialize++;assert.equal(id,'source');return {chat:{id:targets.chatId,sessionId:targets.sessionId,mode:'story',cardPath:'cards/original.json',messages:[{role:'assistant',turn:2,text:'source is quoted, not rewritten'}],mobileForkBoundary:{schema:1,messageCount:1,turn:2,atSeq:2},timeline:{branchId:targets.branchId}},native:{sourceSessionId:id,targetSessionId:targets.sessionId,atSeq:2}}}},
  forkNative:async(recipe)=>{calls.native++;return {header:{id:recipe.targetSessionId,parentSession:recipe.sourceSessionId},inheritedEventCount:3,events:[{seq:0,type:'turn/start',data:{turn:2}},{seq:1,type:'assistant/message',data:{turn:2}},{seq:2,type:'turn/end',data:{turn:2,reason:{kind:'completed'}}},{seq:3,type:'session/end-seed',data:{inherited:true}}]}},
  async publish(record,bundle){calls.publish++;visible.set(record.targets.sessionId,{requestId:record.request.requestId,chat:bundle.chat})},
  async isPublished(record){return visible.get(record.targets.sessionId)?.requestId===record.request.requestId}}
 return {root,store,deps,calls,visible,api:createMobileForkTransaction(deps)}
}
test('持久分支一次提交，重复/重启查询返回同一新局，不重新物化或原生分支',async t=>{
 const f=await fixture(t),first=await f.api.commit(request)
 assert.equal(first.phase,'completed');assert.match(first.targets.chatId,/^chat-mobile-fork-/)
 assert.equal(first.targets.branchId.startsWith('branch-mobile-fork-'),true)
 assert.equal(f.visible.get(first.targets.sessionId).chat.messages[0].text,'source is quoted, not rewritten')
 const restarted=createMobileForkTransaction({...f.deps,store:await createMobileForkStore({root:f.root})})
 assert.deepEqual(await restarted.query('fork-once'),first)
 assert.deepEqual(await restarted.commit(request),first)
 assert.equal(f.calls.materialize,1);assert.equal(f.calls.native,1);assert.equal(f.calls.publish,1)
 await assert.rejects(restarted.commit({...request,sessionId:'other'}),{code:'MOBILE_FORK_CONFLICT'})
})

test('逐个持久边界模拟进程消失，重启只恢复发布，不重复源分叉',async t=>{
 for(const method of ['received','stage','staged','publishing','completed'])for(const when of ['before','after']){
  const f=await fixture(t);let dead=false
  const stop=()=>{dead=true;throw new Error('simulated process death')}
  const wrapped={...f.store}
  for(const key of Object.keys(wrapped))wrapped[key]=async(...args)=>{
   if(dead)throw new Error('process is gone')
   const hit=(key==='write'&&args[1].phase===method)||(key==='stage'&&method==='stage')
   if(hit&&when==='before')stop()
   const result=await f.store[key](...args)
   if(hit&&when==='after')stop()
   return result
  }
  await assert.rejects(createMobileForkTransaction({...f.deps,store:wrapped}).commit(request))
  const count={...f.calls},restarted=createMobileForkTransaction({...f.deps,store:await createMobileForkStore({root:f.root})})
  const result=await restarted.recover('fork-once')
  const published=['publishing','completed'].includes(method)&&!(method==='publishing'&&when==='before')
  if(result)assert.equal(result.phase,published?'completed':'failed',method+' '+when)
  else assert.equal(method+' '+when,'received before')
  assert.equal(f.calls.materialize,count.materialize);assert.equal(f.calls.native,count.native)
  assert.equal(f.visible.size,published?1:0)
  if(result)assert.deepEqual(await restarted.recover('fork-once'),result)
 }
})
test('发布中断保留完整暂存；恢复只补发布，查询不执行恢复',async t=>{
 const f=await fixture(t);let fail=true
 const api=createMobileForkTransaction({...f.deps,publish:async(record,bundle)=>{if(fail)throw new Error('registry offline');return f.deps.publish(record,bundle)}})
 await assert.rejects(api.commit(request),{code:'MOBILE_FORK_PUBLICATION_PENDING'})
 const record=await api.query('fork-once');assert.equal(record.phase,'publishing');assert.equal(f.visible.size,0)
 fail=false;assert.equal((await api.recover('fork-once')).phase,'completed')
 assert.equal(f.calls.materialize,1);assert.equal(f.calls.native,1);assert.equal(f.calls.publish,1)
})
test('拒绝或陈旧票据仍绑定请求身份；重试不得重新分叉',async t=>{
 const f=await fixture(t),api=createMobileForkTransaction({...f.deps,preparation:{materialize:async()=>{f.calls.materialize++;throw Object.assign(new Error('stale'),{code:'MOBILE_FORK_STALE'})}}})
 await assert.rejects(api.commit(request),{code:'MOBILE_FORK_STALE'})
 assert.equal((await api.query('fork-once')).phase,'failed')
 await assert.rejects(api.commit(request),{code:'MOBILE_FORK_REJECTED'})
 assert.equal(f.calls.materialize,1);assert.equal(f.calls.native,0)
})

test('锁定SDK真实原生分支保持detached，临时文件落盘后仍恢复同一上下文',async t=>{
 const {Session}=await import('./fixtures/dsh-session-host.mjs')
 const {createDetachedMobileFork}=await import('../tavern-plugin/lib/domain/mobile-conversation-fork-native.js')
 const source=Session.create('source');source.append('turn/start',{turn:2});source.append('step/start',{turn:2,step:1})
 source.append('user/message',{id:'u',role:'user',turn:2,content:[{type:'text',text:'original source ID'}],source:{kind:'user'}},{surfaceOp:'append'})
 source.append('assistant/message',{turn:2,step:1,stream:[],message:{id:'a',role:'assistant',content:[{type:'text',text:'native answer'}],source:{kind:'model',provider:'synthetic',model:'test'}}},{surfaceOp:'append'})
 source.append('step/end',{turn:2,step:1});source.append('turn/end',{turn:2,reason:{kind:'completed'}})
 const before=JSON.stringify(source.snapshotEvents()),f=await fixture(t)
 const detached=createDetachedMobileFork({Session,version:3,read:async()=>source,cwd:f.root,now:()=>1000})
 const {createMobileForkPreparation}=await import('../tavern-plugin/lib/domain/mobile-conversation-fork-preparation.js')
 const state={id:'chat-source',sessionId:'source',cardPath:'cards/original.json',mode:'story',requestMode:'dsh',settleStatus:'done',_storageRevision:1,
  messages:[{role:'user',text:'original source ID'},{role:'assistant',turn:2,text:'native answer'}],timeline:{schemaVersion:1,branchId:'original-branch',revision:1,checkpoints:[]}}
 const preparation=createMobileForkPreparation({read:async()=>state,readRevision:async()=>null,native:async()=>source,assertStatic:async()=>{}})
 const preview=await preparation.prepare('source',2)
 const deps={...f.deps,preparation:{materialize:async(...args)=>{f.calls.materialize++;return preparation.materialize(...args)}},forkNative:async recipe=>{f.calls.native++;return detached(recipe)}}
 const result=await createMobileForkTransaction(deps).commit({...request,ticket:preview.ticket})
 const bundle=await (await createMobileForkStore({root:f.root})).load(result)
 const child=Session.fromRestore(result.targets.sessionId,bundle.session.events,bundle.session.header,bundle.session.inheritedEventCount,'detached')
 assert.equal(child.deriveMessages().at(-1).content[0].text,'native answer')
 assert.equal(bundle.chat.messages.at(-1).text,'native answer')
 assert.equal(bundle.chat.messages[0].text,'original source ID')
 assert.equal(child.header.agentPreset,'tavern');assert.equal(child.header.parentSession,'source');assert.equal(child.inheritedEventCount,6)
 assert.equal(JSON.stringify(source.snapshotEvents()),before)
 assert.equal(f.calls.native,1)
})

test('并发相同身份只创建一局，不同身份各自独立',async t=>{
 const f=await fixture(t),results=await Promise.all(Array.from({length:4},()=>f.api.commit(request)))
 assert.ok(results.every(row=>row.targets.chatId===results[0].targets.chatId));assert.equal(f.calls.native,1)
 const other=await f.api.commit({...request,requestId:'another-fork'})
 assert.notEqual(other.targets.chatId,results[0].targets.chatId);assert.equal(f.calls.native,2)
})
test('存储拒绝篡改、额外文件、链接与硬链接，恢复不碰未知或源数据',async t=>{
 const {writeFile,symlink,link,readFile}=await import('node:fs/promises'),{createHash}=await import('node:crypto')
 for(const kind of ['tamper','extra','symlink','hardlink']){
  const f=await fixture(t),api=createMobileForkTransaction({...f.deps,publish:async()=>{throw Error('offline')}})
  await assert.rejects(api.commit(request),{code:'MOBILE_FORK_PUBLICATION_PENDING'})
  const record=await api.query('fork-once'),key=createHash('sha256').update('fork-once').digest('hex'),folder=join(f.root,'staging',key)
  const source=join(f.root,'user-data-marker');await writeFile(source,'do not modify')
  if(kind==='tamper')await writeFile(join(folder,'bundle.json'),'same directory but altered content')
  if(kind==='extra')await writeFile(join(folder,'unknown-file'),'not ours')
  if(['symlink','hardlink'].includes(kind)){await (await import('node:fs/promises')).unlink(join(folder,'bundle.json'));await (kind==='symlink'?symlink:link)(source,join(folder,'bundle.json'))}
  await assert.rejects(api.recover('fork-once'),{code:'MOBILE_FORK_OWNERSHIP'})
  assert.equal((await api.query('fork-once')).phase,'publishing');assert.equal(f.visible.size,0)
  assert.equal(await readFile(source,'utf8'),'do not modify')
  assert.equal(record.phase,'publishing')
 }
})
test('损坏记录不视为不存在，访问器参数不执行，回执不暴露底层错误路径',async t=>{
 const {writeFile}=await import('node:fs/promises'),{createHash}=await import('node:crypto'),f=await fixture(t)
 let accessed=0
 await assert.rejects(f.api.commit({requestId:'getter',sessionId:'source',get ticket(){accessed++;return request.ticket}}),{code:'MOBILE_FORK_INVALID'})
 assert.equal(accessed,0)
 const key=createHash('sha256').update('fork-once').digest('hex');await writeFile(join(f.root,'journal',key+'.json'),'{broken')
 await assert.rejects(f.api.commit(request));assert.equal(f.calls.materialize,0)
 const api=createMobileForkTransaction({...f.deps,preparation:{materialize:async()=>{throw Error('secret path /user/config/credential')}}})
 await assert.rejects(api.commit({...request,requestId:'error-path'}),error=>error.code==='MOBILE_FORK_FAILED'&&!error.message.includes('credential'))
})

test('清理后回执写入中断仍可重复清理，只保留所有权墓碑',async t=>{
 const f=await fixture(t);let dead=false
 const wrapped={...f.store,write:async(id,record)=>{if(record.phase==='publishing'){dead=true;throw Error('process gone')}return f.store.write(id,record)},read:async id=>{if(dead)throw Error('process gone');return f.store.read(id)}}
 await assert.rejects(createMobileForkTransaction({...f.deps,store:wrapped}).commit(request))
 const record=await f.store.read('fork-once');assert.equal(record.phase,'staged')
 await f.store.discard(record)
 // Simulate loss of the failed receipt after exact-file cleanup completed.
 const restarted=createMobileForkTransaction({...f.deps,store:await createMobileForkStore({root:f.root})})
 assert.equal((await restarted.recover('fork-once')).phase,'failed')
 assert.equal((await restarted.recover('fork-once')).phase,'failed')
 assert.equal(f.calls.native,1);assert.equal(f.visible.size,0)
 const {readdir}=await import('node:fs/promises'),{createHash}=await import('node:crypto')
 assert.deepEqual(await readdir(join(f.root,'staging',createHash('sha256').update('fork-once').digest('hex'))),['owner.json'])
})

test('journal或staging目录被替换时同请求不得被当作首次执行，重启也拒绝',async t=>{
 const {rename,mkdir}=await import('node:fs/promises')
 for(const name of ['journal','staging']){
  const f=await fixture(t);await f.api.commit(request)
  await rename(join(f.root,name),join(f.root,name+'-saved'));await mkdir(join(f.root,name))
  await assert.rejects(f.api.query('fork-once'),{code:'MOBILE_FORK_OWNERSHIP'})
  await assert.rejects(f.api.commit(request),{code:'MOBILE_FORK_OWNERSHIP'})
  await assert.rejects(createMobileForkStore({root:f.root}),{code:'MOBILE_FORK_OWNERSHIP'})
  assert.equal(f.calls.native,1);assert.equal(f.calls.publish,1)
 }
})

test('预览后的静态状态校验失败保留固定回执，重启只查询原拒绝',async t=>{
 const f=await fixture(t)
 const deps={...f.deps,preparation:{materialize:async()=>{
  f.calls.materialize++
  throw Object.assign(new Error('private detail omitted'),{code:'MOBILE_FORK_STATIC_STATE'})
 }}}
 await assert.rejects(createMobileForkTransaction(deps).commit(request),{code:'MOBILE_FORK_STATIC_STATE'})
 const restarted=createMobileForkTransaction({...deps,store:await createMobileForkStore({root:f.root})})
 const receipt=await restarted.query(request.requestId)
 assert.equal(receipt.phase,'failed')
 assert.equal(receipt.errorCode,'MOBILE_FORK_STATIC_STATE')
 assert.doesNotMatch(JSON.stringify(receipt),/private detail/)
 await assert.rejects(restarted.commit(request),{code:'MOBILE_FORK_STATIC_STATE'})
 assert.equal(f.calls.materialize,1)
 assert.equal(f.calls.native,0)
 assert.equal(f.calls.publish,0)
})
