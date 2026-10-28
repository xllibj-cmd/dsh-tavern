import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Real apply + real HTTP RPC. Only host services/dependency resolution are adapted.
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

test('real phone preset import and durable per-game generation settings', () => profile(`
  try {
    const preset={prompts:[
      {identifier:'main',name:'Main',role:'system',content:'STATIC_PRESET_BEFORE',enabled:true},
      {identifier:'chatHistory',marker:true,enabled:true}
    ],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true},{identifier:'chatHistory',enabled:true}]}],
      temperature:0.9,extensions:{regex_scripts:[{id:'x',scriptName:'disabled',findRegex:'a',replaceString:'b',disabled:true}]}};
    const text=JSON.stringify(preset,null,2);
    const req=Readable.from([Buffer.from(text)]);
    Object.assign(req,{method:'POST',url:'/api/dsh-tavern/card-upload',headers:{}});
    let status,body='';
    await host.request(req,{writeHead(code){status=code},end(value){body=String(value||'')}});
    assert.equal(status,200);
    const upload=JSON.parse(body); assert.equal(upload.ok,true);
    const preview=await host.rpc('previewMobilePresetUpload',{uploadId:upload.uploadId,name:'mobile.json'});
    assert.equal(preview.selectedOrderGroupIndex,0);
    assert.equal(preview.regex.applied,false);
    assert.equal(preview.modelSettings,'ignored');
    const imported=await host.rpc('submitMobileResourceEdit',{request:{sessionId:'resources',requestId:'preset-import-real',kind:'resource.presetImport',
      target:{version:0},payload:{uploadId:upload.uploadId,expectedDigest:preview.digest,name:'mobile.json'}}});
    assert.equal(imported.status,'completed');
    assert.equal(imported.result.path,'presets/mobile.json');

    const card=(await host.rpc('importCard',{payload:payload('preset-card',{name:'预设测试',first_mes:'开场'})})).card;
    await mkdir(join(data,'chats'),{recursive:true});
    await writeFile(join(data,'sessions.json'),JSON.stringify({'preset-game':'preset-chat'}));
    await writeFile(join(data,'chats/preset-chat.json'),JSON.stringify({id:'preset-chat',sessionId:'preset-game',mode:'story',requestMode:'dsh',cardPath:card.path,
      messages:[{role:'assistant',greeting:true,text:'开场',turn:1}],mvu:{enabled:false},_storageRevision:1}));
    const opened=await host.rpc('getSession',{sessionId:'preset-game'});
    assert.equal(opened.view.mode,'story');
    const target=opened.view.dialogueTarget;
    assert.ok(target);
    const before=await host.rpc('getConversationGenerationSettings',{sessionId:'preset-game'});
    assert.equal(before.settings.candidate.mode,'inherit');
    assert.equal(before.settings.foreground.effective.provider,'p');

    const saved=await host.rpc('submitDialogueCommand',{sessionId:'preset-game',requestId:'generation-real-1',kind:'setConversationGenerationSettings',target,
      payload:{foreground:{provider:'p',model:'r',reasoningEffort:'high',maxTokens:800},candidate:{provider:'p',model:'m',maxTokens:256}}});
    assert.equal(saved.command.status,'completed',JSON.stringify(saved));
    const savedSettings=(await host.rpc('getConversationGenerationSettings',{sessionId:'preset-game'})).settings;
    assert.equal(savedSettings.foreground.effective.model,'r');
    assert.equal(savedSettings.candidate.effective.model,'m');
    assert.equal(savedSettings.candidate.effective.maxTokens,256);
    assert.equal(savedSettings.revision,1);

    const applyTarget=(await host.rpc('getSession',{sessionId:'preset-game'})).view.dialogueTarget;
    const presetPreview=await host.rpc('previewConversationPreset',{sessionId:'preset-game',path:'presets/mobile.json'});
    assert.equal(presetPreview.preview.effect,'next-request-only');
    assert.ok(presetPreview.preview.phases.front.entries.some(item=>item.kind==='added'));
    const applied=await host.rpc('submitDialogueCommand',{sessionId:'preset-game',requestId:'preset-apply-real-1',kind:'applyConversationPreset',target:applyTarget,payload:{path:'presets/mobile.json',expectedDigest:presetPreview.preview.expectedDigest}});
    assert.equal(applied.command.status,'completed',JSON.stringify(applied));
    const appliedSession=await host.rpc('getSession',{sessionId:'preset-game'});
    const appliedSettings=(await host.rpc('getConversationGenerationSettings',{sessionId:'preset-game'})).settings;
    const chatReader=createChatPersistence({store:createChatJournalStore({dataRoot:data,newConversations:true})});
    const authoritativeAppliedChat=await chatReader.read('preset-chat');
    assert.equal(appliedSession.view.runtimePreset.id,'presets/mobile.json');
    assert.equal(appliedSettings.preset.digest.length,64);
    assert.equal(appliedSettings.revision,2);
    assert.equal(authoritativeAppliedChat.runtimePresetSnapshot.front.text,'STATIC_PRESET_BEFORE');

    const version=await host.rpc('getMobilePresetVersion',{path:'presets/mobile.json'});
    const edited=await host.rpc('submitMobileResourceEdit',{request:{sessionId:'resources',requestId:'preset-edit-real-1',kind:'resource.presetSave',
      target:{version:version.version},payload:{mode:'original',sourcePath:'presets/mobile.json',expectedDigest:version.digest,
      update:{entryPatch:{entryKey:'main#1',patch:{content:'STATIC_PRESET_AFTER'}}}}}});
    assert.equal(edited.status,'completed');
    const editedVersion=await host.rpc('getMobilePresetVersion',{path:'presets/mobile.json'});
    assert.notEqual(editedVersion.digest,version.digest);
        const between=await host.rpc('getConversationGenerationSettings',{sessionId:'preset-game'});
    assert.equal(between.settings.preset.digest,appliedSettings.preset.digest,'library edits must not silently refresh a phone game');
    const target2=(await host.rpc('getSession',{sessionId:'preset-game'})).view.dialogueTarget;
    const reapplied=await host.rpc('submitDialogueCommand',{sessionId:'preset-game',requestId:'preset-apply-real-2',kind:'applyConversationPreset',target:target2,payload:{path:'presets/mobile.json',expectedDigest:(await host.rpc('previewConversationPreset',{sessionId:'preset-game',path:'presets/mobile.json'})).preview.expectedDigest}});
    const reappliedSettings=(await host.rpc('getConversationGenerationSettings',{sessionId:'preset-game'})).settings;
    const authoritativeReappliedChat=await chatReader.read('preset-chat');
    assert.notEqual(reappliedSettings.preset.digest,appliedSettings.preset.digest);
    assert.equal(reappliedSettings.revision,3);
    assert.equal(authoritativeReappliedChat.runtimePresetSnapshot.front.text,'STATIC_PRESET_AFTER');

    const replayed=await host.rpc('submitDialogueCommand',{sessionId:'preset-game',requestId:'generation-real-1',kind:'setConversationGenerationSettings',target,
      payload:{foreground:{provider:'p',model:'r',reasoningEffort:'high',maxTokens:800},candidate:{provider:'p',model:'m',maxTokens:256}}});
    assert.equal(replayed.command.resultId,saved.command.resultId);
    assert.equal(replayed.view.dialogueTarget.commandRevision,3,'duplicate returns current view, not stale result view');
    await assert.rejects(host.rpc('submitDialogueCommand',{sessionId:'preset-game',requestId:'generation-real-1',kind:'setConversationGenerationSettings',target,payload:{foreground:null}}),/不同参数/);
    const stalePreview=await host.rpc('submitDialogueCommand',{sessionId:'preset-game',requestId:'preset-stale-preview',kind:'applyConversationPreset',
      target:(await host.rpc('getSession',{sessionId:'preset-game'})).view.dialogueTarget,payload:{path:'presets/mobile.json',expectedDigest:presetPreview.preview.expectedDigest}});
    assert.equal(stalePreview.command.status,'failed');
    assert.equal((await host.rpc('getConversationGenerationSettings',{sessionId:'preset-game'})).settings.preset.digest,reappliedSettings.preset.digest);

    // Phone callers cannot bypass the durable command protocol.
    await assert.rejects(host.rpc('setConversationGenerationSettings',{sessionId:'preset-game',foreground:null}),/持久请求协议/);
    await assert.rejects(host.rpc('applyConversationPreset',{sessionId:'preset-game',path:'presets/mobile.json'}),/持久请求协议/);
    // The installed foreground waterfall replaces route, effort and output cap.
    const routingHandler=host.eventHandlers.get('agent/request').find(handler=>handler.toString().includes('applyGenerationConfig'));
    assert.equal(typeof routingHandler,'function','foreground generation hook must be installed');
    const routed=await routingHandler({agent:{session:{id:'preset-game',events:[]}},turn:99,step:1,signal:new AbortController().signal},
      async()=>({provider:'p',model:'m',reasoningEffort:'low',maxTokens:123,temperature:0.7}));
    assert.deepEqual(routed,{provider:'p',model:'r',reasoningEffort:'high',maxTokens:800,temperature:0.7});
  } finally { await host.dispose() }
`, {mobileCapabilities: 'harmonyos-basic'}, {}, `{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true,
    llm:{listProviders:()=>[{id:'p',name:'Provider'}],listModels:async()=>[{id:'m',name:'Main model'},{id:'r',name:'Reasoning model'}],
      resolveModelInfo:async(provider,model)=>model==='r'?{context:{contextWindow:2000},defaultMaxTokens:500,reasoning:{efforts:[{id:'high',name:'High'}]}}:{context:{contextWindow:1000},defaultMaxTokens:300}},
    agentDefaultModel:{currentSelection:()=>({provider:'p',model:'m'})}}`))
