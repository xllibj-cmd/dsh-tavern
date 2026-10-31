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

test('真实HTTP与JSONL原生存储：分支提交、可见性、重复身份及重启回执',()=>profile(`
 const {Session}=await import(requireHost.resolve('@deepseek-ai/dsh-session'));
 const source=Session.create('fork-source');
 source.append('turn/start',{turn:2});source.append('step/start',{turn:2,step:1});
 source.append('user/message',{id:'u',role:'user',turn:2,content:[{type:'text',text:'source id stays quoted'}],source:{kind:'user'}},{surfaceOp:'append'});
 source.append('assistant/message',{turn:2,step:1,stream:[],message:{id:'a',role:'assistant',content:[{type:'text',text:'original prose'}],source:{kind:'model',provider:'synthetic',model:'test'}}},{surfaceOp:'append'});
 source.append('step/end',{turn:2,step:1});source.append('turn/end',{turn:2,reason:{kind:'completed'}});
 const handle=await nativeCtx.sessionPersistence.create({...source.header,cwd:join(data,'resources')});
 await handle.append(source.snapshotEvents());await handle.flush();await handle.close();
 const card=(await host.rpc('importCard',{payload:{kind:'text',name:'card.json',text:'{"name":"Fork test"}'}})).card;
 const persistence=createChatPersistence({store:createChatJournalStore({dataRoot:data,newConversations:true})});
 await writeFile(join(data,'sessions.json'),JSON.stringify({'fork-source':'fork-chat'}));
 const before=await persistence.write({id:'fork-chat',sessionId:'fork-source',cardPath:card.path,mode:'story',requestMode:'dsh',settleStatus:'done',backgroundConfigVersion:1,conversationFeaturesVersion:1,messages:[{role:'user',text:'source id stays quoted'},{role:'assistant',turn:2,text:'original prose'}],timeline:{schemaVersion:1,branchId:'original',revision:1,checkpoints:[]}});
 // A long ordinary view must ignore fullView/historyFrom and keep absolute IDs.
 const longMessages=Array.from({length:600},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',turn:Math.floor(i/2)+1,text:'固定长对话'+i+' 😀'}));
 await persistence.write({...before,id:'long-chat',sessionId:'long-source',_storageRevision:0,messages:longMessages});
 const map=JSON.parse(await readFile(join(data,'sessions.json'),'utf8'));map['long-source']='long-chat';await writeFile(join(data,'sessions.json'),JSON.stringify(map));
 const long=await host.rpc('getSession',{sessionId:'long-source',fullView:true,historyFrom:0});
 assert.equal(long.view.historyWindow.from,560);assert.equal(long.view.historyWindow.messageCount,600);
 assert.equal(long.view.historyWindow.to,599);
 assert.deepEqual(long.view.dialogueTarget,dialogueTarget(await persistence.read('long-chat'),null));
 if(long.view.tavernHelper){assert.equal(long.view.tavernHelper.messages.length,40);assert.equal(long.view.tavernHelper.messages[0].message_id,560);}
 const migration=await host.rpc('getStorageMigration',{sessionId:'fork-source'});assert.equal(migration.format,'native');
 await assert.rejects(host.rpc('getStorageMigration',{sessionId:'fork-source',chatId:'other'}),/MOBILE_MIGRATION_ARGUMENTS/);
 await assert.rejects(host.rpc('migrateStorage',{sessionId:'fork-source',path:'outside'}),/MOBILE_MIGRATION_ARGUMENTS/);
 const targets=await host.rpc('listMobileForkTargets',{sessionId:'fork-source'});assert.equal(targets.turns.at(-1).turn,2);
 const preview=await host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:2});
 const request={requestId:'http-fork',sessionId:'fork-source',ticket:preview.ticket};
 const first=await host.rpc('commitMobileFork',{sessionId:'fork-source',request});assert.equal(first.fork.phase,'completed');
 const repeated=await host.rpc('commitMobileFork',{sessionId:'fork-source',request});assert.equal(repeated.fork.sessionId,first.fork.sessionId);
 assert.equal((await host.rpc('listSessions')).sessions.filter(row=>row.sessionId===first.fork.sessionId).length,1);
 const childView=(await host.rpc('getSession',{sessionId:first.fork.sessionId})).view;
 assert.equal(childView.inheritedHistoryReadOnly,true);assert.equal(childView.canEditBody,false);assert.equal(childView.canRegenerate,false);
 const child=await persistence.read(first.fork.chatId);assert.equal(child.messages.at(-1).text,'original prose');assert.equal(child.messages[0].text,'source id stays quoted');
 assert.deepEqual((await persistence.read('fork-chat')).messages,before.messages);
 await assert.rejects(host.rpc('prepareMobileFork',{sessionId:'fork-source',turn:2,path:'/outside'}),/MOBILE_FORK_INVALID/);
 await assert.rejects(host.rpc('queryMobileFork',{sessionId:'another',requestId:'http-fork'}),/MOBILE_FORK_SESSION/);
 assert.ok(!JSON.stringify(first).includes('nonce'));
 await host.dispose();
 const restarted=await createPluginHost({hostServices:{sessionPersistence:nativeCtx.sessionPersistence,sessionQuery:nativeQuery},config:{mobileCapabilities:'harmonyos-basic'}});
 try{
  const receipt=await restarted.rpc('queryMobileFork',{sessionId:'fork-source',requestId:'http-fork'});
  assert.equal(receipt.fork.sessionId,first.fork.sessionId);
  assert.equal((await restarted.rpc('listSessions')).sessions.filter(row=>row.sessionId===first.fork.sessionId).length,1);
 }finally{await restarted.dispose()}

`,{mobileCapabilities:'harmonyos-basic'}))
