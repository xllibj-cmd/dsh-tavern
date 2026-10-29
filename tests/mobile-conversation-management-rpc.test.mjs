import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Isolated real HTTP routes and real native conversation storage, no real model.
// Every child gets a private synthetic DSH_HOME; no installed user profile is read.
async function profile(body, config = { mobileCapabilities: 'harmonyos-basic' }, hostOptions = {}, configExpr = null) {
  const root = await mkdtemp(join(tmpdir(), 'tavern-mobile-rpc-'))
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
      const host = await createPluginHost({config:${configExpr ?? JSON.stringify(config)},...${JSON.stringify(hostOptions)}});
      console.error('[rpc-stage] executing body');
      try { ${body} } finally { await host.dispose(); }
    `], { env: { ...process.env, DSH_HOME: root }, encoding: 'utf8', timeout: 60000 })
    if (result.error) throw new Error(`${result.error.message}
${result.stdout}
${result.stderr}`)
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('phone metadata HTTP: rename/archive/restore are durable and never delete a game',()=>profile(`
 const card=(await host.rpc('importCard',{payload:{kind:'text',name:'card.json',text:'{"name":"Hero"}'}})).card;
 const persistence=createChatPersistence({store:createChatJournalStore({dataRoot:data,newConversations:true})});
 await mkdir(data,{recursive:true});await writeFile(join(data,'sessions.json'),JSON.stringify({'metadata-s':'metadata-chat'}));
 await persistence.write({id:'metadata-chat',sessionId:'metadata-s',mode:'story',cardPath:card.path,requestMode:'dsh',title:'Original',messages:[{id:'m1',role:'assistant',turn:1,text:'Original story'}]});
 // Production rawRpc, forced past the 60s telemetry interval, through actual HTTP dispatch.
 const vm=await import('node:vm'),client=await readFile('./tavern-plugin/src/client/main.js','utf8');
 const rawSource=client.slice(client.indexOf('function rawRpc('),client.indexOf('function recordImageInteraction('));
 let clock=0,telemetryCount=0;
 const scope=vm.createContext({Date:class extends Date{static now(){return clock+=61000}},performance,
  window:{},pagePerformance:{},pagePerformanceStarted:0,performanceReportAt:0,performanceRequests:[],
  readTavernJsonResponse:response=>response.json(),rememberDialogueTarget:()=>{},tavernRuntimeGenerationMonitor:{observe(){}},
  fetch:async(url,request)=>{const args=JSON.parse(request.body);assert.ok(args._performance);telemetryCount++;return {json:()=>host.rpc(url.split('/').at(-1),args)}}});
 const productionRpc=vm.runInContext(rawSource+';rawRpc',scope);
 const target=(await productionRpc('getMobileConversationManagement',{sessionId:'metadata-s',_traceId:'synthetic-management'})).target;
 const request={requestId:'rename-1',kind:'rename',target,title:'Renamed'};
 const saved=await productionRpc('submitMobileConversationManagement',{sessionId:'metadata-s',request});
 assert.equal(saved.command.status,'completed',JSON.stringify(saved));assert.equal(saved.target.title,'Renamed');
 assert.equal((await host.rpc('submitMobileConversationManagement',{sessionId:'metadata-s',request})).target.version,1);
 const archived=await host.rpc('submitMobileConversationManagement',{sessionId:'metadata-s',request:{requestId:'archive-1',kind:'archive',target:saved.target}});
 assert.equal(archived.command.status,'completed');assert.equal(archived.target.archived,true);
 assert.equal((await host.rpc('listSessions')).sessions.some(row=>row.sessionId==='metadata-s'),false);
 assert.equal((await host.rpc('listSessions',{includeArchived:true})).sessions.find(row=>row.sessionId==='metadata-s').mobileArchived,true);
 await assert.rejects(host.rpc('getSession',{sessionId:'metadata-s'}),/已归档/);
 assert.equal((await host.rpc('readMobileHistory',{sessionId:'metadata-s',_performance:{requests:[],observedMs:1},_traceId:'synthetic-history'})).rows[0].text,'Original story');
 const restored=await host.rpc('submitMobileConversationManagement',{sessionId:'metadata-s',request:{requestId:'restore-1',kind:'restore',target:archived.target}});
 assert.equal(restored.command.status,'completed');assert.equal(restored.target.archived,false);
 assert.equal((await host.rpc('listSessions')).sessions.some(row=>row.sessionId==='metadata-s'),true);
 const cancelledRequest={requestId:'cancel-1',kind:'rename',title:'Must not appear',target:restored.target};
 const cancelled=await productionRpc('cancelMobileConversationManagement',{sessionId:'metadata-s',request:cancelledRequest});
 assert.equal(cancelled.command.status,'failed');assert.equal(cancelled.target.title,'Renamed');
 assert.equal((await host.rpc('submitMobileConversationManagement',{sessionId:'metadata-s',request:cancelledRequest})).command.status,'failed');
 assert.equal((await productionRpc('queryMobileConversationManagement',{sessionId:'metadata-s',requestId:'cancel-1'})).command.status,'failed');
 assert.equal(telemetryCount,4);
 await assert.rejects(host.rpc('cancelMobileConversationManagement',{sessionId:'metadata-s',path:'/outside',_performance:{requests:[]},request:cancelledRequest}),/MOBILE_CONVERSATION_INVALID/);
 const actual=await persistence.read('metadata-chat');assert.equal(actual.messages[0].text,'Original story');
 assert.ok(!JSON.stringify(actual.mobileConversationManagement).includes('_performance'));
 assert.ok(!JSON.stringify(actual.mobileConversationManagement).includes('_traceId'));
 assert.equal(actual.dialogueRevision||0,0,'metadata does not increment plot command revision');
 await assert.rejects(host.rpc('submitMobileConversationManagement',{sessionId:'metadata-s',request:{...request,title:'Another title'}}),/MOBILE_CONVERSATION_CONFLICT/);
`,{mobileCapabilities:'harmonyos-basic'}))
