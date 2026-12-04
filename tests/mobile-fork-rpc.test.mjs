import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Isolated real HTTP routes and real native conversation storage, no real model.
// Every child gets a private synthetic DSH_HOME; no installed user profile is read.
async function profile(body, config = { mobileCapabilities: 'harmonyos-basic' }, hostOptions = {}, configExpr = null) {
  const root = await mkdtemp('/private/tmp/tavern-mobile-fork-rpc-')
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { registerHooks, createRequire } from 'node:module';
      import { pathToFileURL } from 'node:url';
      import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
      import { Readable } from 'node:stream';
      import { dialogueTarget } from './tavern-plugin/lib/domain/dialogue-commands.js';
      import { createChatJournalStore } from './tavern-plugin/lib/domain/chat-journal-store.js';
      import { createChatPersistence } from './tavern-plugin/lib/domain/chat-persistence.js';
      import { join } from 'node:path';
      const requireHost = createRequire(process.env.DSH_BOOT_MODULE);
      registerHooks({resolve(specifier, context, next) {
        try { return next(specifier, context); } catch (error) {
          if (!specifier.startsWith('@deepseek-ai/') || !['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error.code)) throw error;
          return {url:pathToFileURL(requireHost.resolve(specifier)).href,shortCircuit:true};
        }
      }});
      console.error('[rpc-stage] importing host');
      const { createPluginHost } = await import('./tests/fixtures/plugin-host.mjs');
      const data = join(process.env.DSH_HOME,'profile-data/tavern/data');
      const payload = (name, raw) => ({kind:'text',name:name+'.json',text:JSON.stringify(raw)});
      console.error('[rpc-stage] creating host');
      const {Context}=await import(requireHost.resolve('@deepseek-ai/cordis'));
      const {default:Jsonl}=await import(requireHost.resolve('@deepseek-ai/dsh-session-persistence-jsonl'));
      const {SessionQueryEngine}=await import(requireHost.resolve('@deepseek-ai/dsh-session-query'));
      const nativeCtx=new Context();await nativeCtx.plugin(Jsonl,{root:join(process.env.DSH_HOME,'sessions'),compression:'none'});const nativeQuery=new SessionQueryEngine(nativeCtx);
      const host = await createPluginHost({hostServices:{sessionPersistence:nativeCtx.sessionPersistence,sessionQuery:nativeQuery},config:${configExpr ?? JSON.stringify(config)},...${JSON.stringify(hostOptions)}});
      console.error('[rpc-stage] executing body');
      try { ${body} } finally { await host.dispose(); await nativeCtx.fiber.dispose(); }
    `], { env: { ...process.env, DSH_HOME: root }, encoding: 'utf8', timeout: 60000 })
    if (result.error) throw new Error(`${result.error.message}
${result.stdout}
${result.stderr}`)
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally { await rm(root, { recursive: true, force: true }) }
}

for (const scripted of [false,true]) test('真实HTTP与JSONL原生存储：'+(scripted?'剧本':'普通')+'分支提交、可见性、重复身份及重启回执',()=>profile(`
 const scripted=${scripted};
 const {Session}=await import(requireHost.resolve('@deepseek-ai/dsh-session'));
 const source=Session.create('fork-source');
 source.append('turn/start',{turn:2});source.append('step/start',{turn:2,step:1});
 source.append('user/message',{id:'u',role:'user',turn:2,content:[{type:'text',text:'source id stays quoted'}],source:{kind:'user'}},{surfaceOp:'append'});
 source.append('assistant/message',{turn:2,step:1,stream:[],message:{id:'a',role:'assistant',content:[{type:'text',text:'original prose'}],source:{kind:'model',provider:'synthetic',model:'test'}}},{surfaceOp:'append'});
 source.append('step/end',{turn:2,step:1});source.append('turn/end',{turn:2,reason:{kind:'completed'}});
 if(scripted){
  source.append('turn/start',{turn:4});source.append('step/start',{turn:4,step:1});
  source.append('user/message',{id:'u4',role:'user',turn:4,content:[{type:'text',text:'later input'}],source:{kind:'user'}},{surfaceOp:'append'});
  source.append('assistant/message',{turn:4,step:1,stream:[],message:{id:'a4',role:'assistant',content:[{type:'text',text:'later prose'}],source:{kind:'model',provider:'synthetic',model:'test'}}},{surfaceOp:'append'});
  source.append('step/end',{turn:4,step:1});source.append('turn/end',{turn:4,reason:{kind:'completed'}});
 }
 const handle=await nativeCtx.sessionPersistence.create({...source.header,cwd:join(data,'resources')});
 await handle.append(source.snapshotEvents());await handle.flush();await handle.close();
 const card=(await host.rpc('importCard',{payload:{kind:'text',name:'card.json',text:'{"name":"Fork test"}'}})).card;
 const persistence=createChatPersistence({store:createChatJournalStore({dataRoot:data,newConversations:true})});
 await writeFile(join(data,'sessions.json'),JSON.stringify({'fork-source':'fork-chat'}));
 let pinned={}, laterState
 if(scripted){
  const {createScriptContinuity}=await import('./tavern-plugin/lib/domain/script-continuity.js');
  const {layoutMobileScriptSnapshot}=await import('./tavern-plugin/lib/domain/mobile-script-snapshot.js');
  const snapshot={version:1,path:'materials/source.md',text:'甲'.repeat(551)+'。'+ '乙'.repeat(552)+'。'+'丙'.repeat(553)+'。'};
  const layout=layoutMobileScriptSnapshot(snapshot),script=createScriptContinuity();
  const prepared=script.transition({script:layout,state:script.start(layout,1),event:{kind:'prepare',nativeTurn:2,userText:'source id stays quoted'}});
  const committed=script.transition({script:layout,state:prepared.state,event:{kind:'commit',nativeTurn:2,userText:'source id stays quoted'}});
  const later=script.transition({script:layout,state:committed.state,event:{kind:'prepare',nativeTurn:4,userText:'later input'}});
  laterState=script.transition({script:layout,state:later.state,event:{kind:'commit',nativeTurn:4,userText:'later input'}}).state;
  pinned={mode:'script',mobileScriptSnapshot:snapshot,scriptState:committed.state,macroState:{userName:'旅人',local:{},global:{}}};
 }
 const before=await persistence.write({id:'fork-chat',sessionId:'fork-source',cardPath:card.path,mode:'story',requestMode:'dsh',settleStatus:'done',backgroundConfigVersion:1,conversationFeaturesVersion:1,messages:[{role:'user',text:'source id stays quoted'},{role:'assistant',turn:2,text:'original prose',nativeAnchor:{turn:2,input:2,reply:3}}],timeline:{schemaVersion:1,branchId:'original',revision:1,checkpoints:[]},...pinned});
 const live=scripted?await persistence.write({...before,scriptState:laterState,
   messages:[...before.messages,{role:'user',text:'later input'},{role:'assistant',turn:4,text:'later prose',nativeAnchor:{turn:4,input:8,reply:9}}],
   timeline:{...before.timeline,revision:2,checkpoints:[{turn:4,beforeRevision:before._storageRevision}]}}):before;
 // A long ordinary view must ignore fullView/historyFrom and keep absolute IDs.
 const longMessages=Array.from({length:600},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',turn:Math.floor(i/2)+1,text:'固定长对话'+i+' 😀'}));
 await persistence.write({...before,id:'long-chat',sessionId:'long-source',_storageRevision:0,messages:longMessages,mode:'story',scriptState:null,mobileScriptSnapshot:undefined});
 const map=JSON.parse(await readFile(join(data,'sessions.json'),'utf8'));map['long-source']='long-chat';await writeFile(join(data,'sessions.json'),JSON.stringify(map));
 const long=await host.rpc('getSession',{sessionId:'long-source',fullView:true,historyFrom:0});
 assert.equal(long.view.historyWindow.from,560);assert.equal(long.view.historyWindow.messageCount,600);
 assert.equal(long.view.historyWindow.to,599);
 assert.deepEqual(long.view.dialogueTarget,dialogueTarget(await persistence.read('long-chat'),null));
 if(long.view.tavernHelper){assert.equal(long.view.tavernHelper.messages.length,40);assert.equal(long.view.tavernHelper.messages[0].message_id,560);}
 const migration=await host.rpc('getStorageMigration',{sessionId:'fork-source'});assert.equal(migration.format,'native');
 await assert.rejects(host.rpc('getStorageMigration',{sessionId:'fork-source',chatId:'other'}),/MOBILE_MIGRATION_ARGUMENTS/);
 await assert.rejects(host.rpc('migrateStorage',{sessionId:'fork-source',path:'outside'}),/MOBILE_MIGRATION_ARGUMENTS/);
 const targets=await host.rpc('listMobileForkTargets',{sessionId:'fork-source'});assert.equal(targets.turns.at(-1).turn,scripted?4:2);
 const preview=await host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:2});
 if(scripted)assert.equal(preview.summary.scriptCursor,2);
 // The message entry names the reply it tapped; the server binds it or refuses.
 const fromReply=await host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:2,messageId:'a'});
 assert.equal(fromReply.summary.turn,2);assert.equal(fromReply.summary.messageCount,2);assert.equal(typeof fromReply.summary.title,'string')
 await assert.rejects(host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:2,messageId:'no-such-reply'}),/MOBILE_FORK_REPLY/);
 await assert.rejects(host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:2,messageId:{id:'a'}}),/MOBILE_FORK_INVALID/);
 if(scripted)await assert.rejects(host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:4,messageId:'a'}),/MOBILE_FORK_REPLY/);
 assert.equal((await host.rpc('listMobileForkTargets',{sessionId:'fork-source'})).turns.some(row=>row.messageId),false)

 const request={requestId:'http-fork',sessionId:'fork-source',ticket:preview.ticket};
 const first=await host.rpc('commitMobileFork',{sessionId:'fork-source',request});assert.equal(first.fork.phase,'completed');
 const repeated=await host.rpc('commitMobileFork',{sessionId:'fork-source',request});assert.equal(repeated.fork.sessionId,first.fork.sessionId);
 assert.equal((await host.rpc('listSessions')).sessions.filter(row=>row.sessionId===first.fork.sessionId).length,1);
 const childView=(await host.rpc('getSession',{sessionId:first.fork.sessionId})).view;
 assert.equal(childView.inheritedHistoryReadOnly,true);assert.equal(childView.canEditBody,false);assert.equal(childView.canRegenerate,false);
 const child=await persistence.read(first.fork.chatId);assert.equal(child.messages.at(-1).text,'original prose');assert.equal(child.messages[0].text,'source id stays quoted');
 assert.deepEqual((await persistence.read('fork-chat')).messages,live.messages);
 if(scripted){
  assert.equal(childView.mode,'script');assert.equal(childView.scriptProgress.cursor,2);
  assert.equal(childView.playerName,'旅人');
  assert.deepEqual(child.mobileScriptSnapshot,before.mobileScriptSnapshot);
  assert.deepEqual((await persistence.read('fork-chat')).scriptState,live.scriptState);
  const library=await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  assert.equal(library.binding,null);assert.deepEqual(library.scripts,[]);
  const backup=await host.rpc('prepareMobileSaveExport',{sessionId:first.fork.sessionId});
  assert.ok(backup.transfer.ticket);
 }

 await assert.rejects(host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:2,path:'/outside'}),/MOBILE_FORK_INVALID/);
 const replyFork=await host.rpc('commitMobileFork',{sessionId:'fork-source',request:{requestId:'http-fork-reply',sessionId:'fork-source',ticket:fromReply.ticket}});
 assert.equal(replyFork.fork.phase,'completed');assert.notEqual(replyFork.fork.sessionId,first.fork.sessionId);
 assert.equal((await persistence.read(replyFork.fork.chatId)).messages.at(-1).text,'original prose');
 assert.deepEqual((await persistence.read('fork-chat')).messages,live.messages,'the source game is untouched');
 await assert.rejects(host.rpc('queryMobileFork',{sessionId:'another',requestId:'http-fork'}),/MOBILE_FORK_SESSION/);
 assert.ok(!JSON.stringify(first).includes('nonce'));
 await host.dispose();
 const restarted=await createPluginHost({hostServices:{sessionPersistence:nativeCtx.sessionPersistence,sessionQuery:nativeQuery},config:{mobileCapabilities:'harmonyos-basic'}});
 try{
  const receipt=await restarted.rpc('queryMobileFork',{sessionId:'fork-source',requestId:'http-fork'});
  assert.equal(receipt.fork.sessionId,first.fork.sessionId);
  if(scripted){
   const restored=(await restarted.rpc('getSession',{sessionId:receipt.fork.sessionId})).view;
   assert.equal(restored.mode,'script');assert.equal(restored.scriptProgress.cursor,2);
  }

  assert.equal((await restarted.rpc('listSessions')).sessions.filter(row=>row.sessionId===first.fork.sessionId).length,1);
 }finally{await restarted.dispose()}

`,{mobileCapabilities:'harmonyos-basic'}))
