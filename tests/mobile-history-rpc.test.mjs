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

test('phone history HTTP routes bind session/version and persist positions outside Chat', () => profile(`
 const persistence=createChatPersistence({store:createChatJournalStore({dataRoot:data,newConversations:true})});
 await mkdir(data,{recursive:true});
 await writeFile(join(data,'sessions.json'),JSON.stringify({'history-session':'history-chat','alias-session':'history-chat'}));
 await persistence.write({id:'history-chat',sessionId:'history-session',mode:'story',messages:Array.from({length:600},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',turn:Math.floor(i/2)+1,text:'城门 CAFÉ '+i+' 😀'}))});
 const before=await persistence.version('history-chat');
 const page=await host.rpc('readMobileHistory',{sessionId:'history-session'});
 assert.equal(page.rows.length,30);assert.ok(page.next);
 assert.equal((await host.rpc('searchMobileHistory',{sessionId:'history-session',query:'café'})).matches.length,20);
 await assert.rejects(host.rpc('readMobileHistory',{sessionId:'alias-session',cursor:page.next}),/MOBILE_HISTORY_SESSION/);
 await assert.rejects(host.rpc('readMobileHistory',{sessionId:'history-session',path:'/not-an-interface'}),/MOBILE_HISTORY_INVALID/);
 await assert.rejects(host.rpc('saveMobileReadingPosition',{sessionId:'history-session',index:1,messageId:'m1',offset:0}),/MOBILE_HISTORY_POSITION_VERSION_REQUIRED/);
 await host.rpc('saveMobileReadingPosition',{sessionId:'history-session',index:1,messageId:'m1',offset:0,revision:page.revision});
 assert.equal((await host.rpc('getMobileReadingPosition',{sessionId:'history-session'})).position.messageId,'m1');
 assert.equal(await persistence.version('history-chat'),before,'reading position must not invalidate story/candidates');
 await persistence.update('history-chat',chat=>{chat.messages[1].text='edited';return chat});
 await assert.rejects(host.rpc('readMobileHistory',{sessionId:'history-session',cursor:page.next}),/MOBILE_HISTORY_STALE/);
 assert.equal((await host.rpc('getMobileReadingPosition',{sessionId:'history-session'})).position.status,'missing');
 const next=await host.rpc('readMobileHistory',{sessionId:'history-session'});
 await assert.rejects(host.rpc('saveMobileReadingPosition',{sessionId:'history-session',index:1,messageId:'m1',offset:0,revision:page.revision}),/MOBILE_HISTORY_STALE/);
 assert.equal(next.rows[1].text,'edited');
 assert.equal(globalThis.historyModelCalls,0);
`,{mobileCapabilities:'harmonyos-basic'}, {}, `(()=>{globalThis.historyModelCalls=0;return {mobileCapabilities:'harmonyos-basic',llm:{prepareCall:async()=>{globalThis.historyModelCalls++;throw Error('No model requests permitted')}}}})()`))
