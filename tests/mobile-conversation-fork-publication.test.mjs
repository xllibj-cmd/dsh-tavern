import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {mkdtemp,readFile,writeFile,mkdir,rm,lstat,readdir,symlink,link,rename,appendFile} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {createMobileForkPublication} from '../tavern-plugin/lib/domain/mobile-conversation-fork-publication.js'
const runtime=(await readFile('/private/tmp/dsh-v30-transaction-runtime-path','utf8')).trim()
const require=createRequire(join(runtime,'package.json'))
const load=name=>import(pathToFileURL(require.resolve(name)).href)
const {Context}=await load('@deepseek-ai/cordis')
const {Session}=await load('@deepseek-ai/dsh-session')
const {default:Jsonl}=await load('@deepseek-ai/dsh-session-persistence-jsonl')
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
async function fixture(t,compression='none'){
 const root=await mkdtemp('/private/tmp/fork-publication-');const ctx=new Context()
 await ctx.plugin(Jsonl,{root:join(root,'native'),compression})
 t.after(async()=>{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})})
 const targets=Object.fromEntries(['chat','session','branch'].map(k=>[k+'Id',k+'-mobile-fork-'+randomUUID()]))
 const source=Session.create('source',undefined,{id:'source',version:3,createdAt:1,cwd:root,isSeeded:false,delegationDepth:0});source.append('turn/start',{turn:1})
 source.append('user/message',{id:'u',role:'user',turn:1,content:[{type:'text',text:'user marker'}],source:{kind:'user'}},{surfaceOp:'append'})
 source.append('assistant/message',{turn:1,step:1,stream:[],message:{id:'a',role:'assistant',content:[{type:'text',text:'source marker'}],source:{kind:'model',provider:'test',model:'test'}}},{surfaceOp:'append'})
 source.append('turn/end',{turn:1,reason:{kind:'completed'}})
 const sourceWriter=await ctx.sessionPersistence.create(source.header);await sourceWriter.append(source.snapshotEvents());await sourceWriter.flush();await sourceWriter.close()
 const sourceFile=ctx.sessionPersistence.locate(source.header).path,sourceBytes=await readFile(sourceFile)
 await mkdir(join(root,'cards'));await mkdir(join(root,'books'))
 await writeFile(join(root,'cards/source.json'),'original card marker');await writeFile(join(root,'books/source.json'),'original book marker')
 const child=Session.create(targets.sessionId,source.snapshotEvents(),{id:targets.sessionId,version:3,createdAt:1000,cwd:root,parentSession:'source',isSeeded:true,delegationDepth:0},4)
 const bundle={chat:{id:targets.chatId,sessionId:targets.sessionId,mode:'story',requestMode:'dsh',cardPath:'cards/source.json',worldBookPaths:['books/source.json'],messages:[{role:'user',text:'user marker'},{role:'assistant',turn:1,text:'source marker'}],timeline:{branchId:targets.branchId},mobileForkBoundary:{schema:1,messageCount:2,turn:1,atSeq:3}},session:{header:structuredClone(child.header),events:child.snapshotEvents(),inheritedEventCount:4}}
 const bytes=JSON.stringify(bundle),record={format:'dsh.mobile-conversation-fork',version:1,request:{requestId:'publish-once',sessionId:'source',ticket:randomUUID()},targets,nonce:randomUUID(),phase:'publishing',proof:{sha256:hash(bytes),bytes:Buffer.byteLength(bytes)},errorCode:null}
 const file=join(root,'owner-receipt.json'),chatFile=join(root,'chat.json'),linksFile=join(root,'links.json'),indexFile=join(root,'index.json')
 const read=async(path,fallback)=>{try{return JSON.parse(await readFile(path,'utf8'))}catch(e){if(e.code==='ENOENT')return fallback;throw e}}
 const counters={open:0,create:0,chat:0,links:0,index:0};let active=false
 const deps={store:{read:async()=>read(file,null),write:async(id,obj)=>writeFile(file,JSON.stringify(obj))},cwd:root,
  paths:t=>{const nativeFile=ctx.sessionPersistence.locate({id:t.sessionId,cwd:root}).path;return {nativeDirectory:dirname(nativeFile),nativeFile}},
  persistence:{create:async(...args)=>{counters.create++;return ctx.sessionPersistence.create(...args)},open:async(...args)=>{counters.open++;return ctx.sessionPersistence.open(...args)}},
  readChat:async()=>read(chatFile,null),writeChat:async chat=>{counters.chat++;await writeFile(chatFile,JSON.stringify(chat));return chat},
  readLinks:async()=>read(linksFile,{}),readIndex:async()=>read(indexFile,{chats:[]}),
  updateLinks:async updater=>{counters.links++;const next=updater(await read(linksFile,{}));if(next)await writeFile(linksFile,JSON.stringify(next))},
  syncIndex:async chat=>{counters.index++;await writeFile(indexFile,JSON.stringify({chats:[{id:chat.id,sessionId:chat.sessionId,cardPath:chat.cardPath}]}))},isActive:async()=>active}
 return {root,ctx,source,sourceFile,sourceBytes,bundle,record,deps,file,chatFile,linksFile,indexFile,counters,setActive:value=>{active=value},api:createMobileForkPublication(deps)}
}
test('真实SDK发布与重启重复保持固定身份、源及用户标记，不发布Agent',async t=>{
 const f=await fixture(t),before=JSON.stringify(f.source.snapshotEvents())
 assert.equal(await f.api.hasReservation(f.record),false);assert.equal(await f.api.isPublished(f.record),false)
 await f.api.publish(f.record,f.bundle)
 assert.equal(await f.api.isPublished(f.record),true);assert.equal(await f.api.hasReservation(f.record),true)
 const handle=await f.ctx.sessionPersistence.open(f.record.targets.sessionId,'read')
 assert.deepEqual((await handle.read()).events,f.bundle.session.events);assert.equal(handle.inheritedEventCount,4);await handle.close()
 const chat=JSON.parse(await readFile(f.chatFile));assert.equal(chat.messages[0].text,'user marker');assert.equal(chat.cardPath,'cards/source.json');assert.deepEqual(chat.worldBookPaths,['books/source.json'])
 assert.deepEqual(chat.mobileForkOwner,{requestId:'publish-once',nonce:f.record.nonce})
 await createMobileForkPublication(f.deps).publish(f.record,f.bundle)
 assert.equal(f.counters.create,1);assert.equal(f.counters.chat,1);assert.equal(JSON.stringify(f.source.snapshotEvents()),before)
 assert.deepEqual(await readFile(f.sourceFile),f.sourceBytes)
 assert.equal(await readFile(join(f.root,'cards/source.json'),'utf8'),'original card marker')
 assert.equal(await readFile(join(f.root,'books/source.json'),'utf8'),'original book marker')
})

test('完成后正常Chat编辑和原生日志追加不使query/visibility失效，廉价检查不读SDK',async t=>{
 const f=await fixture(t);await f.api.publish(f.record,f.bundle)
 const chat=JSON.parse(await readFile(f.chatFile));chat.messages.push({role:'assistant',text:'later business'});chat.title='edited title';await writeFile(f.chatFile,JSON.stringify(chat))
 const h=await f.ctx.sessionPersistence.open(f.record.targets.sessionId,'write')
 await h.append([{seq:5,type:'turn/start',data:{turn:2},time:2000}]);await h.flush();await h.close()
 const completed={...f.record,phase:'completed'},count=f.counters.open
 const api=createMobileForkPublication(f.deps)
 for(let i=0;i<20;i++)assert.equal(await api.hasReservation(completed),true)
 assert.equal(await api.isPublished(completed),true);assert.equal(f.counters.open,count)
 await api.publish(completed,f.bundle);assert.equal(f.counters.chat,1)
})

test('pending Chat正文被改不能只凭owner与登记完成；没有Chat归属的既有link不采纳',async t=>{
 const f=await fixture(t)
 const api=createMobileForkPublication({...f.deps,syncIndex:async chat=>{await f.deps.syncIndex(chat);throw Error('after index')}})
 await assert.rejects(api.publish(f.record,f.bundle))
 const chat=JSON.parse(await readFile(f.chatFile));chat.messages[0].text='foreign change';await writeFile(f.chatFile,JSON.stringify(chat))
 await assert.rejects(f.api.isPublished(f.record),{code:'MOBILE_FORK_OWNERSHIP'})
 const g=await fixture(t)
 await assert.rejects(createMobileForkPublication({...g.deps,writeChat:async()=>{throw Error('stop')}}).publish(g.record,g.bundle))
 await writeFile(g.linksFile,JSON.stringify({[g.record.targets.sessionId]:g.record.targets.chatId}))
 await assert.rejects(g.api.publish(g.record,g.bundle),{code:'MOBILE_FORK_OWNERSHIP'})
})

test('真实持久Chat附加revision不阻断发布，index不必包含sessionId',async t=>{
 const f=await fixture(t),api=createMobileForkPublication({...f.deps,
  writeChat:async chat=>f.deps.writeChat({...chat,_storageRevision:1,updatedAt:9999}),
  syncIndex:async chat=>writeFile(f.indexFile,JSON.stringify({chats:[{id:chat.id,cardPath:chat.cardPath}]}))})
 await api.publish(f.record,f.bundle);assert.equal(await api.isPublished(f.record),true)
})

test('每个真实SDK/Chat/link/index边界前后失败可重启复用，完整原生不再创建',async t=>{
 for(const boundary of ['create','append','flush','close','writeChat','updateLinks','syncIndex'])for(const when of ['before','after']){
  const f=await fixture(t);let hit=false
  const effect=async(name,fn,args)=>{if(name===boundary&&!hit&&when==='before'){hit=true;throw Error('cut '+name)}const result=await fn(...args);if(name===boundary&&!hit&&when==='after'){hit=true;throw Error('cut '+name)}return result}
  const deps={...f.deps,persistence:{...f.deps.persistence,create:async(...args)=>{
   // create returns an in-process writer: a before/after-create crash releases
   // it, exactly as process teardown would, before a fresh service retries.
   if(boundary==='create'&&!hit&&when==='before'){hit=true;throw Error('cut create')}
   const h=await f.deps.persistence.create(...args)
   if(boundary==='create'&&!hit&&when==='after'){hit=true;await h.close();throw Error('cut create')}
   return {append:(...a)=>effect('append',h.append.bind(h),a),flush:(...a)=>effect('flush',h.flush.bind(h),a),close:async()=>{
    if(boundary==='close'&&!hit&&when==='before'){hit=true;await h.close();throw Error('cut close')}
    return effect('close',h.close.bind(h),[])
   }}
  }}}
  for(const name of ['writeChat','updateLinks','syncIndex'])deps[name]=(...a)=>effect(name,f.deps[name],a)
  await assert.rejects(createMobileForkPublication(deps).publish(f.record,f.bundle),undefined,boundary+' '+when)
  assert.equal(hit,true)
  const creates=f.counters.create,exists=await lstat(f.deps.paths(f.record.targets).nativeFile).catch(()=>null)
  const restarted=createMobileForkPublication(f.deps);await restarted.publish(f.record,f.bundle)
  assert.equal(await restarted.isPublished(f.record),true,boundary+' '+when)
  if(exists)assert.equal(f.counters.create,creates,boundary+' '+when)
  assert.equal(JSON.parse(await readFile(f.chatFile)).messages[0].text,'user marker')
 }
})

test('有inode回执的部分Native可按同一快照修复，未回执部分保留，完整未回执可复用',async t=>{
 for(const mode of ['receipted','unreceipted','full']){
  const f=await fixture(t)
  await assert.rejects(createMobileForkPublication({...f.deps,writeChat:async()=>{throw Error('cut')}}).publish(f.record,f.bundle))
  const p=f.deps.paths(f.record.targets),text=await readFile(p.nativeFile,'utf8')
  if(mode!=='full')await writeFile(p.nativeFile,text.split('\n').slice(0,3).join('\n')+'\n')
  if(mode!=='receipted'){const row=JSON.parse(await readFile(f.file));row.native=null;await writeFile(f.file,JSON.stringify(row))}
  if(mode==='unreceipted'){
   const before=await readFile(p.nativeFile)
   await assert.rejects(createMobileForkPublication(f.deps).publish(f.record,f.bundle))
   assert.deepEqual(await readFile(p.nativeFile),before)
  }else{
   await createMobileForkPublication(f.deps).publish(f.record,f.bundle)
   assert.equal(await f.api.isPublished(f.record),true)
   assert.equal(f.counters.create,mode==='receipted'?2:1)
   assert.equal(await readFile(p.nativeFile,'utf8'),text)
  }
 }
})

test('无bundle的isPublished仍核对原始Native快照，不采纳写入中的错误回执',async t=>{
 const f=await fixture(t)
 // Faulty backend durably writes a different but valid event. A crash before
 // final snapshot validation must not let registry entries certify that log.
 const deps={...f.deps,persistence:{...f.deps.persistence,create:async(...args)=>{
  const h=await f.deps.persistence.create(...args)
  return {append:events=>{events[1].data.content[0].text='wrong native';return h.append(events)},flush:async()=>{throw Error('cut before validate')},close:()=>h.close()}
 }}}
 await assert.rejects(createMobileForkPublication(deps).publish(f.record,f.bundle))
 await f.deps.writeChat({...f.bundle.chat,mobileForkOwner:{requestId:f.record.request.requestId,nonce:f.record.nonce}})
 await f.deps.updateLinks(()=>({[f.record.targets.sessionId]:f.record.targets.chatId}));await f.deps.syncIndex(f.bundle.chat)
 await assert.rejects(f.api.isPublished(f.record),{code:'MOBILE_FORK_OWNERSHIP'})
})

test('hasReservation只用四字段owner切片，不读取完整Chat/SDK/index/link',async t=>{
 const f=await fixture(t);await f.api.publish(f.record,f.bundle)
 let slices=0
 const forbidden=async()=>{throw Error('expensive read forbidden')}
 const api=createMobileForkPublication({...f.deps,readChat:forbidden,readLinks:forbidden,readIndex:forbidden,persistence:{...f.deps.persistence,open:forbidden},readChatOwner:async id=>{
  slices++;const chat=await f.deps.readChat(id)
  return Object.fromEntries(['id','sessionId','cardPath','mobileForkOwner'].map(k=>[k,chat[k]]))
 }})
 for(let i=0;i<30;i++)assert.equal(await api.hasReservation({...f.record,phase:'completed'}),true)
 assert.equal(slices,30)
 const chat=JSON.parse(await readFile(f.chatFile));chat.mobileForkOwner.nonce=randomUUID();await writeFile(f.chatFile,JSON.stringify(chat))
 assert.equal(await api.hasReservation(f.record),false)
})

test('固定UUID、请求nonce、bundle摘要和可信locate路径严格绑定',async t=>{
 for(const change of [r=>{r.targets.chatId='chat-mobile-fork-../../bad'},r=>{r.targets.sessionId='source'},r=>{r.targets.branchId='branch-mobile-fork-'+randomUUID().toUpperCase()},r=>{r.nonce='not-a-uuid'}]){
  const f=await fixture(t),r=structuredClone(f.record);change(r)
  await assert.rejects(f.api.publish(r,f.bundle));assert.equal(f.counters.create,0)
 }
 const f=await fixture(t),bundle=structuredClone(f.bundle);bundle.chat.messages[0].text='swapped snapshot'
 await assert.rejects(f.api.publish(f.record,bundle),{code:'MOBILE_FORK_RECORD'})
 assert.equal(f.counters.create,0)
 await assert.rejects(createMobileForkPublication({...f.deps,paths:()=>({nativeDirectory:f.root,nativeFile:join(dirname(f.root),'foreign.jsonl')})}).publish(f.record,f.bundle),{code:'MOBILE_FORK_OWNERSHIP'})
 await f.api.publish(f.record,f.bundle)
 await assert.rejects(f.api.publish({...f.record,nonce:randomUUID()},f.bundle),{code:'MOBILE_FORK_OWNERSHIP'})
 assert.equal(await f.api.hasReservation({...f.record,nonce:randomUUID()}),false)
})

test('任何预存非本事务Chat/Native/link/index/别名冲突均保留拒绝',async t=>{
 for(const mode of ['chat','native','link','alias','index','index-alias','duplicate']){
  const f=await fixture(t),{chatId,sessionId}=f.record.targets
  if(mode==='chat')await writeFile(f.chatFile,JSON.stringify({...f.bundle.chat,mobileForkOwner:{requestId:'other',nonce:randomUUID()}}))
  if(mode==='native')await mkdir(f.deps.paths(f.record.targets).nativeDirectory,{recursive:true})
  if(mode==='link')await writeFile(f.linksFile,JSON.stringify({[sessionId]:'foreign-chat'}))
  if(mode==='alias')await writeFile(f.linksFile,JSON.stringify({'foreign-session':chatId}))
  if(mode==='index')await writeFile(f.indexFile,JSON.stringify({chats:[{id:chatId,cardPath:'foreign'}]}))
  if(mode==='index-alias')await writeFile(f.indexFile,JSON.stringify({chats:[{id:'other',sessionId}]}))
  if(mode==='duplicate')await writeFile(f.indexFile,JSON.stringify({chats:[{id:chatId},{id:chatId}]}))
  const before=await Promise.all([f.chatFile,f.linksFile,f.indexFile].map(p=>readFile(p,'utf8').catch(()=>null)))
  await assert.rejects(f.api.publish(f.record,f.bundle),{code:'MOBILE_FORK_OWNERSHIP'},mode)
  const after=await Promise.all([f.chatFile,f.linksFile,f.indexFile].map(p=>readFile(p,'utf8').catch(()=>null)))
  assert.deepEqual(after,before);assert.equal(f.counters.create,0)
 }
})

test('发布中断后的目录/marker/lock/Native替换、额外文件与软硬链接均保留',async t=>{
 for(const mode of ['extra','dir','marker','nonce','lock','native','symlink','hardlink']){
  const f=await fixture(t)
  await assert.rejects(createMobileForkPublication({...f.deps,writeChat:async()=>{throw Error('cut')}}).publish(f.record,f.bundle))
  const p=f.deps.paths(f.record.targets),marker=join(p.nativeDirectory,'.mobile-fork-owner.json')
  if(mode==='extra')await writeFile(join(p.nativeDirectory,'unexpected'),'unknown')
  if(mode==='dir'){await rename(p.nativeDirectory,p.nativeDirectory+'.old');await mkdir(p.nativeDirectory)}
  if(mode==='marker'){await rename(marker,join(f.root,'old-marker'));await writeFile(marker,'{}')}
  if(mode==='nonce'){const row=JSON.parse(await readFile(marker));row.nonce=randomUUID();await writeFile(marker,JSON.stringify(row))}
  if(mode==='lock'){await rename(join(p.nativeDirectory,'session.lock'),join(f.root,'old-lock'));await writeFile(join(p.nativeDirectory,'session.lock'),'')}
  if(mode==='native'){await rename(p.nativeFile,join(f.root,'old-native'));await writeFile(p.nativeFile,'foreign')}
  if(mode==='symlink'){await rename(p.nativeFile,join(f.root,'old-native'));await symlink(join(f.root,'old-native'),p.nativeFile)}
  if(mode==='hardlink')await link(p.nativeFile,join(f.root,'hard-native'))
  const before=await readdir(p.nativeDirectory),count=f.counters.create
  await assert.rejects(createMobileForkPublication(f.deps).publish(f.record,f.bundle),{code:'MOBILE_FORK_OWNERSHIP'},mode)
  assert.deepEqual(await readdir(p.nativeDirectory),before);assert.equal(f.counters.create,count)
  assert.equal(await createMobileForkPublication(f.deps).hasReservation(f.record),false)
 }
})

test('活跃目标、未回执目录和完成后丢失Native均不重建或删除',async t=>{
 const f=await fixture(t);f.setActive(true)
 await assert.rejects(f.api.publish(f.record,f.bundle),{code:'MOBILE_FORK_PUBLICATION_PENDING'});assert.equal(f.counters.create,0)
 f.setActive(false);await f.api.publish(f.record,f.bundle)
 const p=f.deps.paths(f.record.targets);await writeFile(p.nativeFile,'')
 assert.equal(await f.api.hasReservation({...f.record,phase:'completed'}),false)
 await assert.rejects(f.api.isPublished({...f.record,phase:'completed'}),{code:'MOBILE_FORK_OWNERSHIP'})
 const g=await fixture(t);let calls=0
 const api=createMobileForkPublication({...g.deps,store:{...g.deps.store,write:async(...a)=>{calls++;if(calls===2)throw Error('cut before directory receipt');return g.deps.store.write(...a)}}})
 await assert.rejects(api.publish(g.record,g.bundle))
 const names=await readdir(g.deps.paths(g.record.targets).nativeDirectory)
 await assert.rejects(g.api.publish(g.record,g.bundle),{code:'MOBILE_FORK_OWNERSHIP'})
 assert.deepEqual(await readdir(g.deps.paths(g.record.targets).nativeDirectory),names)
})

test('回执与目录确认后的并发重复仅发布一局，Chat写后异常不删除Chat',async t=>{
 const f=await fixture(t);await Promise.all(Array.from({length:8},()=>f.api.publish(f.record,f.bundle)))
 assert.equal(f.counters.create,1);assert.equal(f.counters.chat,1);assert.equal(f.counters.links,1);assert.equal(f.counters.index,1)
 const g=await fixture(t)
 await assert.rejects(createMobileForkPublication({...g.deps,writeChat:async chat=>{await g.deps.writeChat(chat);throw Error('cut after chat')}}).publish(g.record,g.bundle))
 assert.equal(JSON.parse(await readFile(g.chatFile)).mobileForkOwner.nonce,g.record.nonce)
 assert.equal(await g.api.hasReservation(g.record),true);assert.equal(await g.api.isPublished(g.record),false)
 await g.api.publish(g.record,g.bundle);assert.equal(g.counters.chat,1)
})

test('伴随回执五个写入边界前后中断：可证明则恢复，不可证明则原样保留',async t=>{
 for(let cut=1;cut<=5;cut++)for(const when of ['before','after']){
  const f=await fixture(t);let calls=0,hit=false
  const api=createMobileForkPublication({...f.deps,store:{...f.deps.store,write:async(...a)=>{
   calls++;if(calls===cut&&when==='before'){hit=true;throw Error('receipt cut')}
   await f.deps.store.write(...a)
   if(calls===cut&&when==='after'){hit=true;throw Error('receipt cut')}
  }}})
  await assert.rejects(api.publish(f.record,f.bundle));assert.equal(hit,true)
  if(cut===2&&when==='before'){
   const p=f.deps.paths(f.record.targets),before=await readdir(p.nativeDirectory)
   await assert.rejects(createMobileForkPublication(f.deps).publish(f.record,f.bundle),{code:'MOBILE_FORK_OWNERSHIP'})
   assert.deepEqual(await readdir(p.nativeDirectory),before)
  }else{
   const fresh=createMobileForkPublication(f.deps);await fresh.publish(f.record,f.bundle)
   assert.equal(await fresh.isPublished(f.record),true)
  }
 }
})

test('SDK压缩JSONL同样生成真实完整证明且可重启查询',async t=>{
 const f=await fixture(t,'zstd');await f.api.publish(f.record,f.bundle)
 const p=f.deps.paths(f.record.targets);assert.match(p.nativeFile,/\.zstd$/)
 assert.equal(await createMobileForkPublication(f.deps).isPublished(f.record),true)
 const h=await f.ctx.sessionPersistence.open(f.record.targets.sessionId,'read')
 assert.deepEqual((await h.read()).events,f.bundle.session.events);await h.close()
})

test('完整行后有撕裂尾部不能当作完整证明，仅修复有回执inode',async t=>{
 const f=await fixture(t)
 await assert.rejects(createMobileForkPublication({...f.deps,writeChat:async()=>{throw Error('cut')}}).publish(f.record,f.bundle))
 const p=f.deps.paths(f.record.targets),original=await readFile(p.nativeFile)
 await appendFile(p.nativeFile,'{"seq":5')
 await f.api.publish(f.record,f.bundle)
 assert.deepEqual(await readFile(p.nativeFile),original);assert.equal(f.counters.create,2)
})

test('300轮完成会话的visibility只读取owner，正常日志和正文增长不做快照重放',async t=>{
 const f=await fixture(t);await f.api.publish(f.record,f.bundle)
 const events=[]
 for(let turn=2;turn<=301;turn++){
  events.push({seq:events.length+5,type:'turn/start',time:turn,data:{turn}})
  events.push({seq:events.length+5,type:'turn/end',time:turn,data:{turn,reason:{kind:'completed'}}})
 }
 const h=await f.ctx.sessionPersistence.open(f.record.targets.sessionId,'write');await h.append(events);await h.close()
 const chat=await f.deps.readChat();for(let i=0;i<300;i++)chat.messages.push({role:'assistant',turn:i+2,text:'later round '+i});await f.deps.writeChat(chat)
 const owner=Object.fromEntries(['id','sessionId','cardPath','mobileForkOwner'].map(k=>[k,chat[k]]))
 const no=async()=>{throw Error('full read forbidden')}
 const api=createMobileForkPublication({...f.deps,readChat:no,readChatOwner:async()=>structuredClone(owner),persistence:{...f.deps.persistence,open:no}})
 assert.equal(await api.hasReservation({...f.record,phase:'completed'}),true)
 assert.equal(await f.api.isPublished({...f.record,phase:'completed'}),true)
 assert.equal(f.counters.create,1)
})

test('实际事务store+detached SDK+发布适配器：索引失败重启后才completed，不重新源fork',async t=>{
 const {createMobileForkStore}=await import('../tavern-plugin/lib/domain/mobile-conversation-fork-store.js')
 const {createMobileForkTransaction}=await import('../tavern-plugin/lib/domain/mobile-conversation-fork-transaction.js')
 const {createDetachedMobileFork}=await import('../tavern-plugin/lib/domain/mobile-conversation-fork-native.js')
 const f=await fixture(t),store=await createMobileForkStore({root:join(f.root,'transactions')})
 let fail=true,materialized=0,forks=0
 const publisher=createMobileForkPublication({...f.deps,syncIndex:async chat=>{if(fail)throw Error('index unavailable');await f.deps.syncIndex(chat)}})
 const fork=createDetachedMobileFork({Session,version:3,cwd:f.root,read:async()=>f.source,now:()=>1000})
 const deps={store,withSource:async(_id,work)=>work(),preparation:{materialize:async(_id,_ticket,targets)=>{
  materialized++;const chat=structuredClone(f.bundle.chat);chat.id=targets.chatId;chat.sessionId=targets.sessionId;chat.timeline.branchId=targets.branchId
  return {chat,native:{sourceSessionId:'source',targetSessionId:targets.sessionId,atSeq:3}}
 }},forkNative:async recipe=>{forks++;return fork(recipe)},publish:publisher.publish,isPublished:publisher.isPublished}
 const api=createMobileForkTransaction(deps)
 await assert.rejects(api.commit(f.record.request),{code:'MOBILE_FORK_PUBLICATION_PENDING'})
 const pending=await api.query(f.record.request.requestId);assert.equal(pending.phase,'publishing')
 assert.equal(await publisher.hasReservation(pending),true);assert.equal(await publisher.isPublished(pending),false)
 fail=false
 const freshPublisher=createMobileForkPublication(f.deps),fresh=createMobileForkTransaction({...deps,store:await createMobileForkStore({root:join(f.root,'transactions')}),publish:freshPublisher.publish,isPublished:freshPublisher.isPublished})
 const complete=await fresh.recover(f.record.request.requestId)
 assert.equal(complete.phase,'completed');assert.equal(await freshPublisher.isPublished(complete),true)
 assert.deepEqual((await fresh.commit(f.record.request)).targets,pending.targets)
 assert.equal(materialized,1);assert.equal(forks,1);assert.equal(f.counters.create,1)
})

test('登记后异常的恢复若直接isPublished成功，也必须封存证明以允许后续正常修改',async t=>{
 const f=await fixture(t)
 await assert.rejects(createMobileForkPublication({...f.deps,syncIndex:async chat=>{await f.deps.syncIndex(chat);throw Error('index durable, callback failed')}}).publish(f.record,f.bundle))
 assert.equal(JSON.parse(await readFile(f.file)).sealed,false)
 assert.equal(await createMobileForkPublication(f.deps).isPublished(f.record),true)
 assert.equal(JSON.parse(await readFile(f.file)).sealed,true)
 const chat=await f.deps.readChat();chat.messages[0].text='legal later edit';await f.deps.writeChat(chat)
 assert.equal(await f.api.isPublished({...f.record,phase:'completed'}),true)
})

test('坏伴随owner记录不会被当作首次发布；参数访问器不执行',async t=>{
 const f=await fixture(t);await f.api.publish(f.record,f.bundle)
 const row=JSON.parse(await readFile(f.file));row.nativeHash='bad';await writeFile(f.file,JSON.stringify(row))
 assert.equal(await f.api.hasReservation(f.record),false)
 await assert.rejects(f.api.publish(f.record,f.bundle),{code:'MOBILE_FORK_OWNERSHIP'});assert.equal(f.counters.create,1)
 let calls=0
 const forged={...f.record};Object.defineProperty(forged,'request',{enumerable:true,get(){calls++;throw Error('getter')}})
 await assert.rejects(f.api.publish(forged,f.bundle));assert.equal(calls,0)
})

test('默认zstd下生成和手动压缩形状的真实SDK追加保持Native inode及completed可见性',async t=>{
 const f=await fixture(t,'zstd');await f.api.publish(f.record,f.bundle)
 const p=f.deps.paths(f.record.targets),before=await lstat(p.nativeFile)
 const session=Session.fromRestore(f.record.targets.sessionId,structuredClone(f.bundle.session.events),structuredClone(f.bundle.session.header),4,'detached')
 const floor=session.snapshotEvents().length
 session.append('turn/start',{turn:2})
 const user=session.append('user/message',{id:'later-u',role:'user',turn:2,content:[{type:'text',text:'later question'}],source:{kind:'user'}},{surfaceOp:'append'})
 const answer=session.append('assistant/message',{turn:2,step:1,stream:[],message:{id:'later-a',role:'assistant',content:[{type:'text',text:'later answer'}],source:{kind:'model',provider:'test',model:'test'}}},{surfaceOp:'append'})
 session.append('turn/end',{turn:2,reason:{kind:'completed'}})
 let writer=await f.ctx.sessionPersistence.open(session.id,'write');await writer.append(session.snapshotEvents().slice(floor));await writer.flush();await writer.close()
 const afterGeneration=await lstat(p.nativeFile);assert.equal(afterGeneration.ino,before.ino);assert.equal(afterGeneration.dev,before.dev)
 const generated=session.snapshotEvents().length
 session.append('compaction/start',{compactionId:'manual-test',trigger:'manual'})
 session.append('compaction/summary',{compactionId:'manual-test',summary:'later round summary',shadowedRange:{start:user.seq,end:answer.seq},shadowedSeqs:[user.seq,answer.seq],shadowedTokenCount:10,provider:'test',model:'test'})
 session.append('user/message',{id:'summary',role:'user',content:[{type:'text',text:'later round summary'}],source:{kind:'compaction',compactionId:'manual-test'}},{surfaceOp:{op:'replace',startSeq:user.seq,endSeq:answer.seq},sourceEventSeqs:[user.seq,answer.seq]})
 session.append('compaction/end',{compactionId:'manual-test',trigger:'manual'})
 writer=await f.ctx.sessionPersistence.open(session.id,'write');await writer.append(session.snapshotEvents().slice(generated));await writer.flush();await writer.close()
 const afterCompaction=await lstat(p.nativeFile);assert.equal(afterCompaction.ino,before.ino);assert.equal(afterCompaction.dev,before.dev);assert.ok(afterCompaction.size>afterGeneration.size)
 const reader=await f.ctx.sessionPersistence.open(session.id,'read');assert.deepEqual((await reader.read()).events,session.snapshotEvents());await reader.close()
 const completed={...f.record,phase:'completed'}
 assert.equal(await f.api.hasReservation(completed),true);assert.equal(await f.api.isPublished(completed),true)
 const count=f.counters.open;for(let i=0;i<10;i++)assert.equal(await f.api.hasReservation(completed),true);assert.equal(f.counters.open,count)
})

test('完成后的正常换卡不改变稳定归属或隐藏分支',async t=>{
 const f=await fixture(t);await f.api.publish(f.record,f.bundle)
 const completed={...f.record,phase:'completed'},chat=JSON.parse(await readFile(f.chatFile));chat.cardPath='cards/another.json'
 await writeFile(f.chatFile,JSON.stringify(chat));await f.deps.syncIndex(chat)
 assert.equal(await f.api.hasReservation(completed),true)
 assert.equal(await f.api.isPublished(completed),true)
})
