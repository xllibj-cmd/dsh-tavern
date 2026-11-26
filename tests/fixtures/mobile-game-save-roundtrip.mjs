import assert from 'node:assert/strict'
import { Readable, Writable } from 'node:stream'
import { mkdir, writeFile, readFile, open, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { registerHooks, createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const requireHost = createRequire(process.env.DSH_BOOT_MODULE)
registerHooks({resolve(specifier, context, next) {
 try { return next(specifier, context) } catch (error) {
  if (!specifier.startsWith('@deepseek-ai/') || !['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error.code)) throw error
  return {url:pathToFileURL(requireHost.resolve(specifier)).href,shortCircuit:true}
 }
}})
const { createPluginHost } = await import('./plugin-host.mjs')
import { buildMobileGameSave, readMobileGameSave } from '../../tavern-plugin/lib/domain/mobile-game-save.js'
import { createScriptContinuity } from '../../tavern-plugin/lib/domain/script-continuity.js'
import { scriptChunkLayout } from '../../tavern-plugin/lib/domain/script-chunks.js'
import { createMobileCapabilities } from '../../tavern-plugin/lib/domain/mobile-capabilities.js'
const capabilities=createMobileCapabilities('harmonyos-basic')
const {Session,SESSION_FORMAT_VERSION}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session')).href)
assert.equal(SESSION_FORMAT_VERSION,3,'this fixture requires the pinned V3 host, not a different installed CLI')
const scripted=process.env.MOBILE_SAVE_SCRIPT==='1'
let host=await createPluginHost({withTools:scripted,config:{mobileCapabilities:'harmonyos-basic'}})
try {
 const root=process.env.DSH_HOME, sessions=host.services.get('sessions'), agents=host.services.get('agents');let creates=0
 const native=new Map()
 let releaseNative, nativeEntered
 const nativeGate=new Promise(resolve=>{releaseNative=resolve})
 const nativeStarted=new Promise(resolve=>{nativeEntered=resolve})
 let failWorkspace=true, attachAttempts=0
 const attached=new Set()
 host.services.set('workspaceRegistry',{resolveByPath:async()=>({
  attachSession:async id=>{attachAttempts++;if(failWorkspace)throw Error('synthetic workspace failure');attached.add(id)},
  detachSession:async id=>attached.delete(id)
 })})
 host.services.set('credentials',new Proxy({}, {get(_target,key){console.error(new Error('credential access '+String(key)).stack);assert.fail('backup must not read credentials')}}))
 host.services.set('connection',{requestRejection:req=>req.headers.cookie==='synthetic-auth'?undefined:401})
 let nativeCloses=0,agentCreates=0
 host.services.set('sessionPersistence',{
  locate:({id})=>({path:join(root,'test-native',id,'session.jsonl')}),
  create:async(header,options)=>{
   creates++
   assert.equal(header.version,3)
   assert.equal(Number.isSafeInteger(options.inheritedEventCount),true)
   const item={id:header.id,header:structuredClone(header),inheritedEventCount:options.inheritedEventCount,events:[]}
   assert.equal(native.has(header.id),false);native.set(header.id,item)
   if(creates===1){nativeEntered();await nativeGate}
   let closed=false
   return {header:item.header,inheritedEventCount:item.inheritedEventCount,
    append:async events=>{assert.equal(closed,false);assert.equal(item.events.length,0);item.events.push(...structuredClone(events))},
    flush:async()=>{
     assert.equal(closed,false)
     const target=host.services.get('sessionPersistence').locate({id:header.id}).path
     await mkdir(join(root,'test-native',header.id),{recursive:true});await writeFile(target,JSON.stringify(item))
    },close:async()=>{if(!closed){nativeCloses++;closed=true}}
   }
  },
  open:async id=>{const item=native.get(id);assert.ok(item);return{header:item.header,inheritedEventCount:item.inheritedEventCount,read:async()=>({events:structuredClone(item.events)}),close:async()=>{}}}
 })
 sessions.flush=async()=>assert.fail('must not register or flush a live Session for import')
 sessions.prepare=()=>assert.fail('must not prepare/register a live Session for import')
 agents.create=async()=>{agentCreates++;nativeEntered();assert.fail('import must not create an Agent or publish created events')}
 class Response extends Writable {
  chunks=[];headersSent=false
  _write(chunk,enc,cb){this.chunks.push(Buffer.from(chunk));cb()}
  writeHead(status,headers={}){this.status=status;this.headers=headers;this.headersSent=true}
 }
 async function transfer(method,url,bytes,cookie='synthetic-auth'){
  const req=Readable.from(bytes?[bytes]:[]);Object.assign(req,{method,url,headers:{cookie}})
  const res=new Response();await host.request(req,res)
  return{status:res.status,headers:res.headers,body:Buffer.concat(res.chunks)}
 }
 const prose='keep chat-source session-source cards/source.json unchanged'
 const input={tavernVersion:'2.7.0',exportedAt:1,
  chat:{id:'chat-source',sessionId:'session-source',cardPath:'cards/source.json',cardName:'Hero',mode:'story',title:'Transfer test',_storageRevision:1,
   messages:[{role:'user',text:'hello',turn:1},{role:'assistant',text:prose,turn:1}],
   timeline:{schemaVersion:1,branchId:'old-branch',revision:1,checkpoints:[]},
   openingWorldbookSnapshot:{version:1,libraryDigest:'old',source:{kind:'standalone',path:'worldbooks/source.json'},document:{name:'Static',entries:[{keys:['gate'],content:'Gate closes at dusk',constant:true,enabled:true}]}}},
  card:{path:'cards/source.json',payload:{kind:'text',name:'source.json',text:JSON.stringify({name:'Hero',description:'Static',first_mes:'Opening'})}},
  revisions:[]}
 if(process.env.MOBILE_SAVE_DECLARATIVE==='1'){
  const raw={ name:'Hero',description:'Static',first_mes:'Opening',
   extensions:{dsh_tavern:{openingSetup:{version:2,fields:[{key:'points',type:'slider',label:'Points',min:0,max:10,variable:'points'}],message:'点数：{points}'}}} }
  input.card.payload.text=JSON.stringify(raw)
  input.chat.cardDefinitionSnapshot={name:'Hero',path:input.chat.cardPath,kind:'dsh-tavern-character-workspace',version:1,raw}
  input.chat.mvu={enabled:false}
  input.chat.macroState={userName:'阿禾',local:{},global:{}}
  input.chat.mobileOpeningReview={version:1,userName:'阿禾',values:{points:3},
   digest:createHash('sha256').update(JSON.stringify(raw.extensions.dsh_tavern.openingSetup)).digest('hex')}
  input.chat.variables={stat_data:{points:3}}
  input.chat.messages.unshift({role:'assistant',text:'Opening',turn:1,greeting:true,swipeId:0,
   swipes:['Opening'],variables:[structuredClone(input.chat.variables)]})
 }
 let scriptBefore
 if(scripted){
  const snapshot={version:1,path:'materials/Roundtrip.md',text:'甲'.repeat(550)+'。\n\n'+'乙'.repeat(551)+'。\n\n'+'{{user}}，继续巡夜。'+'丙'.repeat(510)+'。'}
  const script={title:'Roundtrip.md',...scriptChunkLayout(snapshot.text)}
  const continuity=createScriptContinuity()
  scriptBefore=continuity.start(script,1)
  const prepared=continuity.transition({script,state:scriptBefore,event:{kind:'prepare',nativeTurn:1,userText:'hello'}})
  const committed=continuity.transition({script,state:prepared.state,event:{kind:'commit',nativeTurn:1,userText:'hello'}})
  Object.assign(input.chat,{mode:'script',mobileScriptSnapshot:snapshot,scriptState:committed.state,
   macroState:{userName:'巡夜测试名',local:{synthetic:'不应导出'},global:{}}})
  input.chat.guides=[{id:'原存档指导：'+'a'.repeat(140),text:'保留潮声',createdAt:1},{id:'可移除的旧指导',text:'减少停顿',createdAt:2}]
  const materials=join(root,'profile-data','tavern','data','resources','materials')
  await mkdir(materials,{recursive:true})
  await writeFile(join(materials,'Roundtrip.md'),'Local script intentionally differs.')

 }
 const parent=Session.create('session-parent',undefined,{id:'session-parent',version:3,createdAt:1,isSeeded:false,agentPreset:'tavern'})
 parent.append('turn/start',{turn:1})
 parent.append('user/message',{id:'u',role:'user',source:{kind:'user'},content:[{type:'text',text:'hello'}]},{surfaceOp:'append'})
 parent.append('assistant/message',{turn:1,step:1,stream:[],message:{id:'a',role:'assistant',content:[{type:'text',text:prose}],source:{kind:'model',provider:'synthetic',model:'test'}}},{surfaceOp:'append'})
 parent.append('turn/end',{turn:1,reason:{kind:'completed'}})
 const source=process.env.MOBILE_SAVE_SEEDED_CUT==='1'
  ?Session.create('session-source',parent.snapshotEvents(),{id:'session-source',version:3,createdAt:2,isSeeded:true,agentPreset:'tavern'},parent.snapshotEvents().length)
  :Session.fromRestore('session-source',structuredClone(parent.snapshotEvents()),{id:'session-source',version:3,createdAt:1,isSeeded:false,agentPreset:'tavern'},0,'detached')
 if(process.env.MOBILE_SAVE_SEEDED_CUT==='1')source.append('session/title',{title:'Own title after inherited cut',messageSeqs:[],source:{kind:'user'}})
 if(process.env.MOBILE_SAVE_SEEDED_CUT==='1'){assert.ok(source.inheritedEventCount>0);assert.ok(source.inheritedEventCount<source.snapshotEvents().length)}
 input.session={header:structuredClone(source.header),inheritedEventCount:source.inheritedEventCount,events:structuredClone(source.snapshotEvents())}
 // Real RPC history must restore display ownership for every rollback snapshot,
 // not only the currently selected Chat. Anchors are inert seq references.
 input.chat.messages.at(-1).nativeAnchor={turn:1,input:1,reply:2}
 const historical=structuredClone(input.chat)
 if(scripted)historical.scriptState=scriptBefore
 historical.messages.at(-1).text='historical '+prose
 input.revisions=[{revision:1,state:historical}]
 input.chat._storageRevision=2
 input.chat.timeline.checkpoints=[{id:'saved-before-edit',turn:1,beforeRevision:1}]

 // A readable legacy archive is not silently migrated or created as native.
 const legacy={...structuredClone(input),session:{header:{id:'session-source',version:2},inheritedEventCount:0,events:[
  {seq:0,type:'user/message',data:{id:'legacy-user',role:'user',content:[{type:'text',text:'legacy'}]},intent:{surfaceOp:'append'}}
 ]}}
 for(const state of [legacy.chat,...legacy.revisions.map(row=>row.state)])delete state.messages.at(-1).nativeAnchor
 const legacyBytes=buildMobileGameSave(legacy,{capabilities})
 const oldTicket=(await host.rpc('createMobileSaveUpload')).ticket
 await transfer('POST','/api/dsh-tavern/mobile-save/upload/'+oldTicket,legacyBytes)
 await assert.rejects(host.rpc('inspectMobileSaveImport',{ticket:oldTicket}),/TAVERN_MOBILE_SAVE_NATIVE_VERSION/)
 await assert.rejects(host.rpc('commitMobileSaveImport',{requestId:'reject-legacy',ticket:oldTicket,digest:createHash('sha256').update(legacyBytes).digest('hex')}),/TAVERN_MOBILE_IMPORT_VALIDATION/)
 assert.equal(creates,0);assert.equal(agentCreates,0)
 const failedLegacy=(await host.rpc('getMobileSaveImport',{requestId:'reject-legacy'})).imported
 assert.equal(failedLegacy.phase,'failed')
 const bytes=buildMobileGameSave(input,{capabilities})
 const ticket=(await host.rpc('createMobileSaveUpload')).ticket
 const url='/api/dsh-tavern/mobile-save/upload/'+ticket
 assert.equal((await transfer('POST',url,bytes,'')).status,401)
 assert.equal((await transfer('POST',url,bytes)).status,200)
 const preview=(await host.rpc('inspectMobileSaveImport',{ticket})).preview
 assert.equal(preview.cardName,'Hero');assert.equal(preview.duplicate,false)
 assert.equal(preview.content.declarativeOpening,process.env.MOBILE_SAVE_DECLARATIVE==='1')
 assert.deepEqual(preview.content,{card:true,avatar:false,staticWorldbook:true,declarativeOpening:process.env.MOBILE_SAVE_DECLARATIVE==='1',...(scripted?{pinnedScript:true}:{}),nativeEvents:input.session.events.length})
 assert.deepEqual(preview.conflicts,{alwaysNew:true,duplicate:false})
 const request={requestId:'import-roundtrip',ticket,digest:preview.digest,confirmDuplicate:false}
 const importing=host.rpc('commitMobileSaveImport',request)
 importing.catch(()=>{})
 await nativeStarted
 try { await assert.rejects(host.rpc('listCards'),/正在提交新存档/) } finally {releaseNative()}
 const importResponse=await importing
 assert.equal(importResponse.workspacePending,true)
 const imported=importResponse.imported
 assert.equal(imported.phase,'completed');assert.notEqual(imported.chatId,input.chat.id);assert.equal(creates,1)
 assert.equal(agentCreates,0);assert.equal(nativeCloses,1);assert.equal(sessions.has(imported.sessionId),false)
 const savedNative=native.get(imported.sessionId)
 assert.equal(savedNative.header.version,input.session.header.version)
 assert.equal(savedNative.header.createdAt,input.session.header.createdAt)
 assert.equal(savedNative.header.isSeeded,input.session.header.isSeeded)
 assert.equal(savedNative.inheritedEventCount,input.session.inheritedEventCount)
 assert.deepEqual(savedNative.events,input.session.events,'persistence must not invent/reseed event history')
 const replay=Session.fromRestore(imported.sessionId,structuredClone(savedNative.events),structuredClone(savedNative.header),savedNative.inheritedEventCount,'detached')
 assert.deepEqual(replay.deriveMessages(),source.deriveMessages())
 for(let seq=0;seq<source.seq;seq++)assert.equal(replay.isOwnSeq(seq),source.isOwnSeq(seq),'durable inherited ownership cut must survive')
 const {resolveTavernDataRoot}=await import('../../tavern-plugin/lib/domain/tavern-data.js')
 const ownershipPath=join(resolveTavernDataRoot(),'mobile-save-import-owners',request.requestId+'.json')
 assert.equal(JSON.parse(await readFile(ownershipPath,'utf8')).workspace.state,'pending')
 assert.equal(attachAttempts,1)
 const journalPath=join(resolveTavernDataRoot(),'mobile-save-imports',request.requestId+'.json')
 const completedJournal=JSON.parse(await readFile(journalPath,'utf8'))
 async function journalSnapshot(value){
  const fd=await open(journalPath+'.visibility-test','w',0o600)
  try{await fd.writeFile(JSON.stringify(value));await fd.sync()}finally{await fd.close()}
  await rename(journalPath+'.visibility-test',journalPath)
 }
 // Receipt failure can leave owned files in place after the import flag clears.
 // Test the actual RPC wiring, not a copy of list/catalog/path dispatch logic.
 await journalSnapshot({...completedJournal,phase:'failed',failure:{code:'TAVERN_MOBILE_IMPORT_CLEANUP'},cleanup:{state:'failed'}})
 const bookPath='worldbooks/mobile-'+imported.chatId+'.json'
 assert.equal((await host.rpc('listCards')).cards.some(row=>row.path===imported.cardPath),false)
 assert.equal((await host.rpc('listWorldBooks')).standalone.some(row=>row.path===bookPath),false)
 assert.equal((await host.rpc('listSessions')).sessions.some(row=>row.sessionId===imported.sessionId),false)
 await assert.rejects(host.rpc('getCard',{path:imported.cardPath}),/尚未发布|NOT_VISIBLE/)
 const failedQuery=await host.rpc('getMobileSaveImport',{requestId:request.requestId})
 assert.equal(failedQuery.imported.phase,'failed');assert.equal(failedQuery.workspacePending,false);assert.equal(attachAttempts,1)
 await journalSnapshot(completedJournal)
 assert.equal((await host.rpc('getCard',{path:imported.cardPath})).card.path,imported.cardPath)
 assert.equal((await host.rpc('listCards')).cards.some(row=>row.path===imported.cardPath),true)
 assert.equal((await host.rpc('listWorldBooks')).standalone.some(row=>row.path===bookPath),true)
 assert.equal((await host.rpc('listSessions')).sessions.some(row=>row.sessionId===imported.sessionId),true)
 const pendingQuery=await host.rpc('getMobileSaveImport',{requestId:request.requestId})
 assert.equal(pendingQuery.imported.phase,'completed');assert.equal(pendingQuery.workspacePending,true);assert.equal(attachAttempts,2)
 assert.equal(creates,1);assert.equal(agentCreates,0)
 failWorkspace=false
 if(process.env.MOBILE_SAVE_RESTART_REPAIR==='1') {
  const oldServices=host.services
  await host.dispose()
  // Real apply()/ownership reacquisition, with native/workspace services present
  // BEFORE startup recovery, as on the host. No existing fixture module edits.
  const {apply}=await import('../../tavern-plugin/lib/index.js')
  const names=['settings','llm','tokenMeter','skills','agentPresets','agents','sessions','sessionPersistence','workspaceRegistry','connection','credentials']
  const services=new Map(names.map(name=>[name,oldServices.get(name)])),routes=new Map(),disposers=[]
  services.set('webServer',{register(route){routes.set(route.path,route.handler);return()=>routes.delete(route.path)}})
  const dispose=async()=>{for(const stop of disposers.splice(0).reverse())await stop()}
  const context={get:name=>services.get(name),provide:(name,value)=>services.set(name,value),llm:services.get('llm'),
   inject(names,fn){if(names.every(name=>services.has(name)))return fn(this)},
   effect(setup){const stop=setup();if(typeof stop==='function')disposers.push(stop)},on(){}}
  try {await apply(context,{mobileCapabilities:'harmonyos-basic'})}catch(error){await dispose();throw error}
  host={services,dispose,request:(req,res)=>routes.get('/api/dsh-tavern')(req,res),
   rpc:async(method,args={})=>{
    const req=Readable.from([Buffer.from(JSON.stringify(args))]);Object.assign(req,{method:'POST',url:'/api/dsh-tavern/'+method,headers:{}})
    let status,body;await routes.get('/api/dsh-tavern')(req,{writeHead(code){status=code},end(value){body=value}})
    assert.equal(status,200);const result=JSON.parse(body);assert.equal(result.ok,true,result.error);return result
   }}
  assert.equal((await host.rpc('getMobileSaveImport',{requestId:request.requestId})).imported.phase,'completed')
  assert.equal(attached.has(imported.sessionId),true)
  assert.equal(creates,1,'startup compensation must not recreate native sessions')
 }
 const duplicate=(await host.rpc('commitMobileSaveImport',request)).imported
 assert.equal(attached.has(imported.sessionId),true)
 assert.equal(JSON.parse(await readFile(ownershipPath,'utf8')).workspace.state,'attached')
 assert.equal(duplicate.chatId,imported.chatId);assert.equal(creates,1)
 if(scripted){
  const state=(await host.rpc('getMobileGuidance',{sessionId:imported.sessionId})).conversation
  assert.deepEqual(state.guides,input.chat.guides)
  const edited=await host.rpc('submitMobileGuidance',{request:{requestId:'script-edit-imported-guide',kind:'guide.update',
   target:{scope:'conversation',sessionId:imported.sessionId,chatId:state.chatId,version:state.version},
   payload:{id:input.chat.guides[0].id,expectedText:'保留潮声',text:'保留远处的潮声'}}})
  await host.rpc('submitMobileGuidance',{request:{requestId:'script-remove-imported-guide',kind:'guide.remove',
   target:{scope:'conversation',sessionId:imported.sessionId,chatId:state.chatId,version:edited.targetVersion},
   payload:{id:input.chat.guides[1].id,expectedText:'减少停顿'}}})
  const identity={sessionId:imported.sessionId}
  const original=(await host.rpc('getMobileConversationManagement',identity)).target
  const renameRequest={requestId:'script-meta-rename',kind:'rename',target:original,title:'复原后的巡夜剧本'}
  const renamed=await host.rpc('submitMobileConversationManagement',{...identity,request:renameRequest})
  assert.equal(renamed.command.status,'completed')
  const archiveRequest={requestId:'script-meta-archive',kind:'archive',target:renamed.target}
  const archived=await host.rpc('submitMobileConversationManagement',{...identity,request:archiveRequest})
  assert.equal(archived.command.status,'completed')
  assert.deepEqual(await host.rpc('queryMobileConversationManagement',{...identity,requestId:archiveRequest.requestId}),archived)
  assert.equal((await host.rpc('listSessions')).sessions.some(row=>row.sessionId===identity.sessionId),false)
  const archiveRow=(await host.rpc('listSessions',{includeArchived:true})).sessions.find(row=>row.sessionId===identity.sessionId)
  assert.equal(archiveRow.mode,'script')
  assert.equal(archiveRow.title,renameRequest.title)
  assert.equal(archiveRow.mobileArchived,true)
  await assert.rejects(host.rpc('getSession',identity),/已归档/)
  assert.ok((await host.rpc('readMobileHistory',{...identity,latest:true})).rows.some(row=>row.text===prose))
  const recovered=await host.rpc('submitMobileConversationManagement',{...identity,request:{requestId:'script-meta-restore',kind:'restore',target:archived.target}})
  assert.equal(recovered.command.status,'completed')
  assert.equal(recovered.target.archived,false)
  assert.equal(recovered.target.chatId,original.chatId)
  assert.equal((await host.rpc('getSession',identity)).view.scriptProgress.cursor,2)
  assert.equal(creates,1)
  assert.equal(agentCreates,0)
 }
 const prepared=(await host.rpc('prepareMobileSaveExport',{sessionId:imported.sessionId})).transfer
 const downloaded=await transfer('GET','/api/dsh-tavern/mobile-save/download/'+prepared.ticket)
 assert.equal(downloaded.status,200)
 const restored=readMobileGameSave(downloaded.body,{capabilities,tavernVersion:'2.7.0'})
 assert.equal(restored.chat.messages.at(-1).text,prose)
 assert.equal(restored.chat.messages.at(-1).mobileBodyProjection,true)
 assert.deepEqual(restored.chat.messages.at(-1).nativeAnchor,{turn:1,input:1,reply:2})
 assert.ok(restored.revisions.length>0,'rollback snapshot must survive real RPC re-export')
 for(const revision of restored.revisions) {
  const row=revision.state.messages.at(-1)
  assert.equal(row.text,'historical '+prose)
  assert.equal(row.mobileBodyProjection,true,'historical assistant must retain inert authoritative projection')
  assert.deepEqual(row.nativeAnchor,{turn:1,input:1,reply:2})
  assert.equal(Object.hasOwn(row,'bodyEdit'),false)
 }
 const opened=(await host.rpc('getSession',{sessionId:imported.sessionId})).view
 assert.ok(opened.replyProjections.some(row=>row.text===prose),'real RPC view must carry authoritative body projection')
 if(process.env.MOBILE_SAVE_DECLARATIVE==='1'){
  assert.equal(opened.playerName,'阿禾')
  assert.equal(opened.tavernMvuRuntime,null)
  assert.equal(opened.mobileOpeningState,true)
  const reviewed=(await host.rpc('getMobileOpeningState',{sessionId:imported.sessionId})).openingState
  assert.deepEqual(reviewed,{rows:[{path:['points'],value:'3',truncated:false}],truncated:false})
  assert.equal(restored.manifest.mobileProjection.version,5)
  assert.deepEqual(restored.chat.variables,{stat_data:{points:3}})
  assert.deepEqual(restored.chat.messages[0].variables,[{stat_data:{points:3}}])
  assert.deepEqual(restored.revisions[0].state.variables,{stat_data:{points:3}})
  assert.equal(JSON.parse(restored.card.payload.text).extensions.dsh_tavern.openingSetup.fields[0].variable,'points')
  assert.equal(agentCreates,0)
 }


 if(scripted){
  assert.equal(opened.mode,'script')
  assert.equal(opened.playerName,'巡夜测试名')
  assert.equal(opened.scriptProgress.cursor,2)
  assert.equal(restored.manifest.mobileProjection.version,6)
  assert.deepEqual(restored.chat.mobileScriptSnapshot,input.chat.mobileScriptSnapshot)
  assert.deepEqual(restored.chat.scriptState,input.chat.scriptState)
  assert.equal(restored.chat.title,'复原后的巡夜剧本')
  assert.equal(Object.hasOwn(restored.chat,'mobileConversationManagement'),false)
  assert.deepEqual(restored.chat.guides,[{...input.chat.guides[0],text:'保留远处的潮声'}])
  assert.deepEqual(restored.revisions[0].state.scriptState,scriptBefore)
  assert.deepEqual(restored.revisions[0].state.macroState,{userName:'巡夜测试名',local:{},global:{}})
  const library=await host.rpc('getMobileScriptLibrary',{cardPath:restored.chat.cardPath})
  assert.equal(library.binding,null)
  assert.deepEqual(library.scripts.map(({path,boundCards})=>({path,boundCards})),[{path:'materials/Roundtrip.md',boundCards:[]}])
  assert.equal(await readFile(join(root,'profile-data','tavern','data','resources','materials','Roundtrip.md'),'utf8'),'Local script intentionally differs.')

  const tool=host.registeredTools.get('tavern_read_script')
  const result=await tool.execute({offset:3,limit:1},{agent:{session:{id:imported.sessionId}}})
  assert.equal(result.found,true)
  assert.match(result.chunks[0].text,/丙{8}/)
  assert.match(result.chunks[0].text,/巡夜测试名/)
  assert.equal(agentCreates,0)
 }
 assert.equal(restored.chat.openingWorldbookSnapshot.document.entries[0].content,'Gate closes at dusk')
 assert.equal(restored.chat.id,imported.chatId);assert.equal(creates,1)
 const ticket2=(await host.rpc('createMobileSaveUpload')).ticket
 await transfer('POST','/api/dsh-tavern/mobile-save/upload/'+ticket2,bytes)
 const preview2=(await host.rpc('inspectMobileSaveImport',{ticket:ticket2})).preview
 assert.equal(preview2.duplicate,true)
 assert.deepEqual(preview2.conflicts,{alwaysNew:true,duplicate:true})
 await assert.rejects(host.rpc('commitMobileSaveImport',{requestId:'duplicate-unconfirmed',ticket:ticket2,digest:preview.digest}),/TAVERN_MOBILE_IMPORT_VALIDATION/)
 assert.equal(creates,1)
 await host.rpc('listCards') // failed validation must release the global import flag too
 console.log('MOBILE_SAVE_ROUNDTRIP_PASSED')
} finally {await host.dispose()}
