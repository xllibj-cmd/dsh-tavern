import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Real apply + real HTTP RPC. Only host services/dependency resolution are adapted.
// Every child gets a private synthetic DSH_HOME; no installed user profile is read.
async function profile(body, config = { mobileCapabilities: 'harmonyos-basic' }, hostOptions = {}, configExpr = null, hostOptionsExpr = null, setup = '') {
  const root = await mkdtemp(join(tmpdir(), 'tavern-mobile-rpc-'))
  try {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { registerHooks, createRequire } from 'node:module';
      import { pathToFileURL } from 'node:url';
      import { mkdir, writeFile, readFile, readdir, symlink } from 'node:fs/promises';
      import { join } from 'node:path';
      const requireHost = createRequire(process.env.DSH_BOOT_MODULE);
      registerHooks({resolve(specifier, context, next) {
        try { return next(specifier, context); } catch (error) {
          if (!specifier.startsWith('@deepseek-ai/') || !['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(error.code)) throw error;
          return {url:pathToFileURL(requireHost.resolve(specifier)).href,shortCircuit:true};
        }
      }});
      const { createPluginHost } = await import('./tests/fixtures/plugin-host.mjs');
      const data = join(process.env.DSH_HOME,'profile-data/tavern/data');
      const payload = (name, raw) => ({kind:'text',name:name+'.json',text:JSON.stringify(raw)});
      ${setup}
      const host = await createPluginHost({config:${configExpr ?? JSON.stringify(config)},...${hostOptionsExpr ?? JSON.stringify(hostOptions)}});
      try { ${body} } finally { await host.dispose(); }
    `], { env: { ...process.env, DSH_HOME: root }, encoding: 'utf8', timeout: 60000 })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stdout + result.stderr)
  } finally { await rm(root, { recursive: true, force: true }) }
}

test('real RPC imports ordinary JSON/PNG cards, static worldbooks and starts a plain game', () => profile(`
  const { capabilities } = await host.rpc('getMobileCapabilities');
  assert.equal(capabilities.javascript, false);
  const source = payload('plain',{name:'普通角色',first_mes:'你好',extensions:{}});
  const imported = (await host.rpc('importCard',{payload:source})).card;
  assert.equal(imported.compatibility.playable,true);
  assert.equal(await readFile(join(data,'originals/cards/plain.json'),'utf8'),source.text);
  const book = payload('book',{name:'静态世界书',entries:{0:{uid:0,key:['城门'],content:'日落关闭',constant:true,disable:false}}});
  const worldBook = (await host.rpc('importWorldBook',{payload:book})).worldBook;
  assert.equal(await readFile(join(data,'originals',worldBook.path),'utf8'),book.text);
  await host.rpc('bindWorldBook',{cardPath:imported.path,source:{kind:'standalone',path:worldBook.path}});
  const opened = await host.rpc('startChat',{path:imported.path,mode:'story'});
  assert.equal(opened.view.tavernMvuRuntime,null);
  assert.deepEqual(opened.view.tavernHelperScripts,[]);
  assert.equal(opened.view.mobileCapabilities.ejs,false);
  assert.equal(opened.view.tavernRuntimePolicy.trustedCardMode,false);
  const { pngWithCard } = await import('./tavern-plugin/lib/domain/card-assets.js');
  const png = pngWithCard(Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000049454e44ae426082','hex'),source.text);
  const pngPayload = {kind:'png',name:'picture.png',b64:Buffer.from(source.text).toString('base64'),fileB64:png.toString('base64')};
  const picture = (await host.rpc('importCard',{payload:pngPayload})).card;
  assert.equal(picture.compatibility.playable,true);
  assert.deepEqual(await readFile(join(data,'originals/cards/picture.png')),png);
  const pngOpened = await host.rpc('startChat',{path:picture.path,mode:'story'});
  assert.equal(pngOpened.view.tavernMvuRuntime,null);
  const complexSource = payload('static-complex',{
    spec:'chara_card_v3',spec_version:'3.0',
    data:{
      name:'静态复杂卡',first_mes:'<START>{{user}} 来到城门，{{char}} 抬起头。',
      description:'<WritingDirectives>保持正文连贯</WritingDirectives>',
      system_prompt:'<V27_Narrative_and_Style_Rules>只输出正文</V27_Narrative_and_Style_Rules>',
      mes_example:'<START>{{user}}: 城门关了吗？\\n{{char}}: 日落后关闭。',
      extensions:{talkativeness:'0.5',fav:false,world:'',depth_prompt:{prompt:'保持叙述连贯',depth:4,role:'system'},
        regex_scripts:[],TavernHelper_scripts:[],tavern_helper:{scripts:[],variables:{}}},
      character_book:{entries:[{keys:['城门'],secondary_keys:[],content:'城门日落后关闭',constant:true,selective:false,insertion_order:3,enabled:true,
        extensions:{position:4,depth:3,role:0,probability:80,useProbability:true,displayIndex:2,selectiveLogic:0,scanDepth:null,caseSensitive:null,matchWholeWords:null,group:'',groupOverride:false,groupWeight:100,useGroupScoring:false,vectorized:false,excludeRecursion:false,preventRecursion:false,delayUntilRecursion:false,automationId:'',sticky:0,cooldown:0,delay:0,triggers:[]}}]}
    }
  });
  const complex = (await host.rpc('importCard',{payload:complexSource})).card;
  assert.equal(complex.compatibility.playable,true);
  assert.deepEqual(complex.compatibility.reasons,[]);
  const complexOpened = await host.rpc('startChat',{path:complex.path,mode:'story'});
  assert.equal(complexOpened.view.mobileCapabilities.ejs,false);
  assert.equal(complexOpened.view.tavernMvuRuntime,null);
  const retained = JSON.parse(await readFile(join(data,'originals',complex.path),'utf8'));
  assert.deepEqual(retained.data.extensions.tavern_helper,{scripts:[],variables:{}});
`))

test('complex cards remain lossless in storage but direct opening and execution RPC fail closed', () => profile(`
  const unsafeCards = [
    {name:'JS',extensions:{tavern_helper:{scripts:[{id:'x',type:'script',content:'globalThis.executed=true',enabled:false}]}}},
    {name:'EJS',first_mes:'<% globalThis.executed=true %>'},
    {name:'MVU',extensions:{mvu:{enabled:true}}},
    {name:'未知',extensions:{future_plugin:{version:1}}},
    {name:'HTML',first_mes:'<script>globalThis.executed=true</script>'}
  ];
  for (const [index,raw] of unsafeCards.entries()) {
    const source = payload('complex-'+index,raw);
    const card = (await host.rpc('importCard',{payload:source})).card;
    assert.equal(card.compatibility.playable,false);
    assert.equal(card.compatibility.originalPreserved,true);
    assert.ok(card.compatibility.reasons.length);
    const before = await readFile(join(data,'originals',card.path),'utf8');
    assert.equal(before,source.text);
    for (const method of ['startChat','getCardOpenings','createOpeningPreparation']) {
      await assert.rejects(host.rpc(method,{path:card.path,mode:'story',mobileCapabilities:undefined}),/harmonyos-basic/);
    }
    assert.equal(await readFile(join(data,'originals',card.path),'utf8'),before);
    const stored = JSON.parse(await readFile(join(data,'resources',card.path),'utf8'));
    assert.deepEqual(stored.raw,raw);
  }
  for (const method of ['executeFullTemplateCommand','initializeOpeningTemplate','callOpeningRuntime',
    'claimTavernScriptWork','startTavernScriptWork','completeTavernHelperEvent','generateTavernHelper',
    'setCardPlugins','setGamePlugin','startPluginTask','callPluginHandler','importCardUpload',
    'importGameSave','continue','futureExecutionRpc']) {
    await assert.rejects(host.rpc(method,{mobileCapabilities:'desktop'}),/harmonyos-basic/);
  }
  assert.equal(globalThis.executed,undefined);
  assert.equal((await host.rpc('listCards')).cards.length,unsafeCards.length);
  assert.equal((await readdir(join(data,'chats')).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e))).length,0);
`))

test('old cards and subsequently changed bound/global worldbooks cannot bypass startChat', () => profile(`
  const card = (await host.rpc('importCard',{payload:payload('plain',{name:'普通角色',first_mes:'你好'})})).card;
  const source = payload('book',{name:'书',entries:{0:{uid:0,content:'静态',key:['城门'],disable:false}}});
  const book = (await host.rpc('importWorldBook',{payload:source})).worldBook;
  await host.rpc('bindWorldBook',{cardPath:card.path,source:{kind:'standalone',path:book.path}});
  await writeFile(join(data,'resources',book.path),JSON.stringify({entries:{0:{uid:0,content:'<%= run() %>'}}}));
  await assert.rejects(host.rpc('startChat',{path:card.path,mode:'story'}),/harmonyos-basic/);
  await writeFile(join(data,'resources',book.path),source.text);
  const global = (await host.rpc('importWorldBook',{payload:payload('global',{entries:{0:{uid:0,content:'静态'}}})})).worldBook;
  const { createFileResourceStore } = await import('./tavern-plugin/lib/domain/file-resources.js');
  await createFileResourceStore({dataRoot:data}).setGlobalWorldBook(global.path,true);
  // Secondary metadata is omitted by merging; the raw source must still be checked.
  await writeFile(join(data,'resources',global.path),JSON.stringify({entries:{0:{uid:0,content:'静态'}},extensions:{unknown_plugin:true}}));
  await assert.rejects(host.rpc('startChat',{path:card.path,mode:'story'}),/harmonyos-basic/);
  const badBook = payload('bad-book',{entries:{0:{uid:0,content:'静态',extensions:{unknown:true}}}});
  await assert.rejects(host.rpc('importWorldBook',{payload:badBook}),/harmonyos-basic/);
  await assert.rejects(readFile(join(data,'originals/worldbooks/bad-book.json')), {code:'ENOENT'});
  await mkdir(join(data,'resources/cards'),{recursive:true});
  const raw = {name:'旧卡',first_mes:'<script>run()</script>',extensions:{unknown:'retained'}};
  await writeFile(join(data,'resources/cards/old.json'),JSON.stringify(raw));
  await assert.rejects(host.rpc('startChat',{path:'cards/old.json',mode:'story'}),/harmonyos-basic/);
  assert.deepEqual(JSON.parse(await readFile(join(data,'resources/cards/old.json'),'utf8')),raw);
`))

test('native request/continue rechecks persisted chats before reaching next middleware', () => profile(`
  const plain = (await host.rpc('importCard',{payload:payload('plain',{name:'普通角色',first_mes:'你好'})})).card;
  const unsafe = (await host.rpc('importCard',{payload:payload('unsafe',{name:'脚本卡',extensions:{tavern_helper:{scripts:[]}}})})).card;
  await mkdir(join(data,'chats'),{recursive:true});
  const saved = path => ({id:'legacy',sessionId:'native',mode:'story',requestMode:'dsh',cardPath:path,messages:[],mvu:{enabled:false},_storageRevision:1});
  await writeFile(join(data,'sessions.json'),JSON.stringify({native:'legacy'}));
  await writeFile(join(data,'chats/legacy.json'),JSON.stringify(saved(plain.path)));
  const guard = host.eventHandlers.get('agent/request')[0];
  let reached = 0;
  const next = () => { reached++; return 'native-next'; };
  const request = {agent:{session:{id:'native'}},turn:2,step:1,signal:new AbortController().signal};
  assert.equal(await guard(request,next),'native-next');
  assert.equal(Object.hasOwn(request,'messages'),false,'native agent/request supplies config coordinates, not messages');
  const { createChatJournalStore } = await import('./tavern-plugin/lib/domain/chat-journal-store.js');
  const { createChatPersistence } = await import('./tavern-plugin/lib/domain/chat-persistence.js');
  const writer = createChatPersistence({store:createChatJournalStore({dataRoot:data})});
  await writer.update('legacy', chat => ({...chat,cardPath:unsafe.path}));
  await assert.rejects(guard(request,next),/harmonyos-basic/);
  assert.equal(reached,1);
`))

test('default desktop keeps imports unrestricted and does not add mobile view restrictions', () => profile(`
  assert.equal((await host.rpc('getMobileCapabilities')).capabilities.restricted,false);
  const source = payload('desktop',{name:'桌面扩展卡',extensions:{future_extension:{retained:true}}});
  const card = (await host.rpc('importCard',{payload:source})).card;
  assert.equal(card.compatibility,undefined);
  assert.equal(await readFile(join(data,'originals',card.path),'utf8'),source.text);
`, {}))

test('mobile backend refuses a second storage owner; disposed backend reopens the same saved library', () => profile(`
  const source = payload('saved',{name:'保留的角色',first_mes:'你好'});
  await host.rpc('importCard',{payload:source});
  await assert.rejects(createPluginHost({config:{mobileCapabilities:'harmonyos-basic'}}),/存储所有者/);
  await host.dispose();
  const reopened = await createPluginHost({config:{mobileCapabilities:'harmonyos-basic'}});
  try { assert.equal((await reopened.rpc('listCards')).cards[0].name,'保留的角色'); }
  finally { await reopened.dispose(); }
`))


test('phone owner also refuses a second backend with default configuration', () => profile(`
  await assert.rejects(createPluginHost({config:{}}), /存储所有者/);
  await host.rpc('importCard',{payload:payload('still-owned',{name:'仍可写',first_mes:'你好'})});
`))

test('shutdown drains fileResources RPC before releasing ownership and rejects new requests', () => profile(`
  const fs = await import('node:fs');
  const {syncBuiltinESMExports} = await import('node:module');
  const originalWrite = fs.default.promises.writeFile;
  let entered, release;
  const waiting = new Promise(resolve => {entered=resolve});
  const gate = new Promise(resolve => {release=resolve});
  fs.default.promises.writeFile = async (file,...args) => {
    if(String(file)===join(data,'originals/cards/inflight.json')) {entered();await gate;}
    return originalWrite(file,...args);
  };
  syncBuiltinESMExports();
  let pending, stopping, reopened;
  try {
    pending=host.rpc('importCard',{payload:payload('inflight',{name:'在途导入',first_mes:'你好'})});
    await waiting;
    let stopped=false;
    stopping=host.dispose().then(()=>{stopped=true});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(stopped,false,'dispose must wait for the real fileResources writer');
    await assert.rejects(createPluginHost({config:{}}), /存储所有者/);
    await assert.rejects(createPluginHost({config:{mobileCapabilities:'harmonyos-basic'}}), /存储所有者/);
    await assert.rejects(host.rpc('importCard',{payload:payload('late',{name:'不得写入'})}), /503|关闭|停止/);
    release();
    assert.equal((await pending).card.path,'cards/inflight.json');
    await stopping;
    reopened=await createPluginHost({config:{mobileCapabilities:'harmonyos-basic'}});
    assert.equal((await reopened.rpc('listCards')).cards.length,1);
    assert.equal(await readFile(join(data,'originals/cards/inflight.json'),'utf8'),payload('inflight',{name:'在途导入',first_mes:'你好'}).text);
    await assert.rejects(readFile(join(data,'originals/cards/late.json')),{code:'ENOENT'});
  } finally {
    release();
    await pending?.catch(()=>{});await stopping?.catch(()=>{});
    fs.default.promises.writeFile=originalWrite;syncBuiltinESMExports();
    await reopened?.dispose();
  }
`))

test('full apply constructs the phone backend without updater sub-stores and permits opening reads', () => profile(`
  host.services.get('llm').listProviders=()=>[];
  for(const method of ['getResourceWorkspace','getUserPreferenceProfile','getDisplayPreferences','getTavernSettings','getCardOrganization']) {
    await host.rpc(method);
  }
  for(const method of ['updateCard','setConversationBackgroundConfig','executeFullTemplateCommand','setCardPlugins','getUpdateStatus','checkUpdate','startUpdate','cancelUpdate']) {
    await assert.rejects(host.rpc(method),/harmonyos-basic/);
  }
`))

test('phone dialogue allowlist retains the native patch gate and keeps unknown execution RPC closed', () => profile(`
  assert.equal((await host.rpc('getBackgroundProgress', {})).progress, null);
  const patch = (await host.rpc('getSessionPatchStatus')).patch;
  const replacementMethods = new Set(['getBodyEdit']);
  if (patch.status === 'failed') {
    // This deliberately minimal HTTP fixture has no native JSONL persistence.
    // A pinned host must fail closed here; actual native writes are covered by
    // body-editor-native and regeneration-recovery with a real Session/store.
    assert.equal(patch.reason, '宿主没有 JSONL 会话存储，不能安装补丁');
  }
  for (const method of ['submitTask','getBodyEdit','saveBodyEdit','regenBody','replayTurn',
    'rollbackTurn','undoRollbackTurn','stopBackground','setFailedErrorVisibility']) {
    if (['saveBodyEdit','regenBody','replayTurn','rollbackTurn','undoRollbackTurn'].includes(method)) {
      await assert.rejects(host.rpc(method, {}), /持久请求协议 submitDialogueCommand/);
      continue;
    }
    if (patch.status === 'failed' && replacementMethods.has(method)) {
      await assert.rejects(host.rpc(method, {}), error => error.message.includes(patch.reason));
    } else {
      await assert.rejects(host.rpc(method, {}), /当前会话|会话不存在|对话不存在|聊天不存在|请先打开游玩会话|暂不支持的持久任务类型|没有可撤销的回退/);
    }
  }
  await assert.rejects(host.rpc('getBodyEdit', { chatId: 'another-game' }), /chatId 与当前会话不匹配/);
  await assert.rejects(host.rpc('futureDialogueRpc'), /harmonyos-basic/);
`))


test('real native Agent contracts check pre-step messages and request/continue persisted ownership', () => profile(`
  const {createInitializationNative}=await import('./tests/fixtures/conversation-initialization-native.mjs');
  const h=await createInitializationNative(process.env.DSH_BOOT_MODULE,{assembleStablePrefix:false});
  try {
    const card=(await host.rpc('importCard',{payload:payload('native-contract',{name:'普通角色',first_mes:'你好'})})).card;
    await mkdir(join(data,'chats'),{recursive:true});
    await writeFile(join(data,'sessions.json'),JSON.stringify({'opening-session':'native-contract'}));
    await writeFile(join(data,'chats/native-contract.json'),JSON.stringify({id:'native-contract',sessionId:'opening-session',mode:'story',requestMode:'dsh',cardPath:card.path,messages:[],mvu:{enabled:false},_storageRevision:1}));
    const requestGuard=host.eventHandlers.get('agent/request').find(fn => fn.toString().includes('dialogueStepAdmissions.get'));
    const inputGuard=host.eventHandlers.get('agent/pre-step').find(fn => fn.toString().includes('dialogueStepInputs(payload.messages)'));
    assert.equal(typeof requestGuard,'function','actual phone request guard must be installed');
    assert.equal(typeof inputGuard,'function','actual phone step guard must be installed');
    let requests=0,inputs=0;
    h.ctx.on('agent/request',async(payload,next)=>{
      requests++;
      assert.equal(Object.hasOwn(payload,'messages'),false);
      assert.ok(payload.agent.session);
      assert.ok(Number.isInteger(payload.turn)&&Number.isInteger(payload.step));
      return requestGuard(payload,next);
    },{prepend:true});
    h.ctx.on('agent/pre-step',async(payload,next)=>{
      inputs++;
      assert.ok(Array.isArray(payload.messages));
      return inputGuard(payload,next);
    },{prepend:true});
    const follow=async text=>{
      h.target.agent.followup({id:crypto.randomUUID(),role:'user',content:[{type:'text',text}],source:{kind:'human'}});
      await h.target.agent.whenIdle();
    };
    await follow('继续');
    assert.equal(requests,1);assert.equal(h.requests.length,1);
    await follow('<% run() %>');
    assert.equal(inputs,2);assert.equal(requests,2);assert.equal(h.requests.length,2,'inert user prose reaches the model unchanged');
    assert.ok(JSON.stringify(h.requests.at(-1)).includes('<% run() %>'));
    await h.checkpoint();
    await h.continueWithAgent();
    assert.equal(requests,3);assert.equal(h.requests.length,3,'real restored native continue remains playable');
  } finally {await h.dispose()}
`))


test('phone foreground completion persists prose and explicitly skips dynamic background settlement', () => profile(`
  host.services.get('llm').listProviders=()=>[];
  let backgroundStarts=0;
  host.services.get('agents').create=async()=>{backgroundStarts++;throw Error('phone must not create background Agent or restrict missing skill')};
  host.services.get('llm').stream=()=>{backgroundStarts++;throw Error('phone must not call a background model')};
  const card=(await host.rpc('importCard',{payload:payload('static-round',{name:'静态角色',first_mes:'你好'})})).card;
  const {createStoryTimeline}=await import('./tavern-plugin/lib/domain/story-timeline.js');
  const {createChatJournalStore}=await import('./tavern-plugin/lib/domain/chat-journal-store.js');
  const {createChatPersistence}=await import('./tavern-plugin/lib/domain/chat-persistence.js');
  const writer=createChatPersistence({store:createChatJournalStore({dataRoot:data,newConversations:true})});
  const timeline=createStoryTimeline();
  const fence=String.fromCharCode(96).repeat(3);
  const staticProse='<script>globalThis.executed=true</script>'+fence+'js run() '+fence+' @@INJECT';
  const initial={id:'static-round',sessionId:'native-static',cardPath:card.path,cardName:'静态角色',mode:'story',requestMode:'dsh',messages:[],mvu:{enabled:false},backgroundTasks:{variables:true,posture:true,characterDesign:true},backgroundConfigVersion:1,conversationFeaturesVersion:1};
  const begun=timeline.apply({chat:initial,intent:{kind:'body.begin',turn:2,userText:'继续'}});
  const completed=timeline.complete({chat:begun.chat,operationId:begun.value.operationId,basedOn:begun.value.basedOn,outcome:{status:'success'},apply(draft){draft.messages.push({role:'user',text:'继续'},{role:'assistant',text:staticProse,turn:2});draft.settleStatus='pending'}});
  await writer.write(completed.chat);
  assert.match(await writer.version('static-round'),/^native:/);
  await writeFile(join(data,'sessions.json'),JSON.stringify({'native-static':'static-round'}));
  const end=async()=>{
    for(const handler of host.eventHandlers.get('session/event')) await handler({id:'native-static'},{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}});
  };
  await end();
  let saved;
  for(let attempt=0;attempt<100;attempt++){
    saved=await writer.read('static-round');
    if(saved.lastSettle?.status==='skipped')break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(saved.lastSettle?.status,'skipped');
  assert.equal(saved.settleStatus,'skipped');
  assert.match(saved.lastSettle.reason,/harmonyos-basic/);
  assert.equal(saved.messages.at(-1).text,staticProse);
  assert.equal(saved.timeline.operations[begun.value.operationId].background.phase,'skipped');
  assert.equal(Object.values(saved.timeline.operations).filter(op=>op.kind==='agent').length,0);
  assert.equal(backgroundStarts,0);
  const sync=await host.rpc('syncSession',{sessionId:'native-static',kind:'candidate'});
  assert.equal(sync.sync.activity.busy,false);
  assert.equal(sync.sync.task,null);
  await host.rpc('markConversationOpened',{sessionId:'native-static'});
  await end();await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(backgroundStarts,0);
  assert.equal((await writer.read('static-round')).lastSettle.status,'skipped');
  for(const method of ['castForTurns','pluginMediaTurns','sceneImageStatus','retrySettle'])await assert.rejects(host.rpc(method,{sessionId:'native-static'}),/harmonyos-basic/);
  await host.dispose();
  const reopened=await createPluginHost({config:{mobileCapabilities:'harmonyos-basic'}});
  try{
    assert.equal((await reopened.rpc('syncSession',{sessionId:'native-static'})).sync.activity.busy,false);
    assert.equal((await writer.read('static-round')).messages.at(-1).text,staticProse);
  }finally{await reopened.dispose()}
`))

test('phone durable command RPC persists identity and rejects mismatched retries without enabling legacy writes', () => profile(`
  const card=(await host.rpc('importCard',{payload:payload('command-card',{name:'命令测试',first_mes:'开场'})})).card;
  await mkdir(join(data,'chats'),{recursive:true});
  await writeFile(join(data,'sessions.json'),JSON.stringify({'command-session':'command-contract'}));
  await writeFile(join(data,'chats/command-contract.json'),JSON.stringify({id:'command-contract',sessionId:'command-session',mode:'story',requestMode:'dsh',cardPath:card.path,messages:[{role:'assistant',greeting:true,text:'开场',turn:1}],mvu:{enabled:false},backgroundConfigVersion:1,conversationFeaturesVersion:1,_storageRevision:1}));
  // This fixture is created after apply(), so explicitly perform the same
  // opt-in conversion required of a real legacy save before opening it.
  const {createChatJournalStore}=await import('./tavern-plugin/lib/domain/chat-journal-store.js');
  const fixtureStore=createChatJournalStore({dataRoot:data});
  assert.equal((await fixtureStore.migrateNative('command-contract')).status,'native');
  assert.match(await fixtureStore.version('command-contract'),/^native:/);
  const opened=(await host.rpc('getSession',{sessionId:'command-session'})).view;
  assert.ok(opened.dialogueTarget);
  const sessionId=opened.dialogueTarget.sessionId;
  const envelope={sessionId,requestId:'protocol-test-1',kind:'saveBodyEdit',target:opened.dialogueTarget,payload:{token:'invalid',texts:['test']}};
  const one=await host.rpc('submitDialogueCommand',envelope);
  assert.equal(one.command.status,'failed');
  const two=await host.rpc('submitDialogueCommand',envelope);
  assert.equal(two.command.requestId,one.command.requestId);
  const queried=await host.rpc('getDialogueCommand',{sessionId,requestId:envelope.requestId});
  assert.equal(queried.command.status,'failed');
  await assert.rejects(host.rpc('submitDialogueCommand',{...envelope,payload:{token:'other',texts:['changed']}}),/同一请求身份/);
  await assert.rejects(host.rpc('submitDialogueCommand',{...envelope,requestId:'other',target:{...envelope.target,chatId:'another'}}),/目标会话不匹配/);
`))

test('real mobile guidance RPC persists Guide and profile writes with stable identities', () => profile(`
  const card=(await host.rpc('importCard',{payload:payload('guidance-card',{name:'普通角色',first_mes:'你好',extensions:{}})})).card;
  await mkdir(join(data,'chats'),{recursive:true});
  const sessionId='guidance-session';
  await writeFile(join(data,'sessions.json'),JSON.stringify({[sessionId]:'guidance-card'}));
  await writeFile(join(data,'chats/guidance-card.json'),JSON.stringify({id:'guidance-card',sessionId,mode:'story',requestMode:'dsh',cardPath:card.path,messages:[{role:'assistant',greeting:true,text:'你好',turn:1}],mvu:{enabled:false},_storageRevision:1}));
  let state=await host.rpc('getMobileGuidance',{sessionId});
  const request={requestId:'mobile-guide-1',kind:'guide.add',target:{scope:'conversation',version:state.conversation.version,sessionId,chatId:state.conversation.chatId},payload:{text:'慢热但持续推进'}};
  const first=await host.rpc('submitMobileGuidance',{request});
  assert.equal(first.status,'completed');
  assert.equal(first.result.guides.length,1);
  assert.deepEqual(await host.rpc('submitMobileGuidance',{request}),first);
  await assert.rejects(host.rpc('submitMobileGuidance',{request:{...request,payload:{text:'不同参数'}}}),/不同参数|CONFLICT/);
  state=await host.rpc('getMobileGuidance',{sessionId});
  assert.equal(state.conversation.guides[0].text,'慢热但持续推进');
  const created=await host.rpc('submitMobileGuidance',{request:{requestId:'mobile-profile-1',kind:'profile.manage',target:{scope:'profiles',version:state.profiles.version},payload:{action:'create',name:'手机偏好'}}});
  assert.equal(created.status,'completed');
  assert.ok(created.result.userProfile.profiles.some(item=>item.name==='手机偏好'));
`))

test('real restricted preference interview RPC never offers tools and saves only after confirmation', () => profile(`
  let state=await host.rpc('getMobileGuidance',{});
  const started=await host.rpc('submitMobileGuidance',{request:{requestId:'interview-start',kind:'interview.start',target:{scope:'interview',version:0},payload:{}}});
  const id=started.result.interview.id;
  let interview=(await host.rpc('readMobileGuidanceInterview',{id})).interview;
  assert.equal(interview.phase,'active');
  const questions=await host.rpc('submitMobileGuidance',{request:{requestId:'interview-next',kind:'interview.next',target:{scope:'interview',version:interview.version,id},payload:{}}});
  interview=questions.result.interview;
  assert.equal(interview.questions.length,2);
  const answered=await host.rpc('submitMobileGuidance',{request:{requestId:'interview-answer',kind:'interview.answer',target:{scope:'interview',version:interview.version,id},payload:{answers:[{questionId:interview.questions[0].id,answer:'慢热'}],skip:true}}});
  interview=answered.result.interview;
  const drafted=await host.rpc('submitMobileGuidance',{request:{requestId:'interview-draft',kind:'interview.draft',target:{scope:'interview',version:interview.version,id},payload:{}}});
  interview=drafted.result.interview;
  assert.equal(interview.phase,'draft');
  assert.equal((await host.rpc('getMobileGuidance',{})).profiles.hasConfirmed,false);
  state=await host.rpc('getMobileGuidance',{});
  const confirmed=await host.rpc('submitMobileGuidance',{request:{requestId:'interview-confirm',kind:'interview.confirm',target:{scope:'interview',version:interview.version,id},payload:{confirmation:'确认保存用户画像',profilesVersion:state.profiles.version,libraryVersion:state.library.version}}});
  assert.equal(confirmed.status,'completed');
  assert.equal(confirmed.result.interview.phase,'completed');
  assert.ok(confirmed.result.userProfile.hasConfirmed);
`, { mobileCapabilities: 'harmonyos-basic', syntheticInterviewLlm: true }))

const guideInterviewBody = [
  "  const started=await host.rpc('submitMobileGuidance',{request:{requestId:'guide-interview-start',kind:'interview.start',target:{scope:'interview',version:0},payload:{purpose:'guide'}}});",
  "  const id=started.result.interview.id;",
  "  let interview=(await host.rpc('readMobileGuidanceInterview',{id})).interview;",
  "  assert.equal(interview.purpose,'guide');",
  "  const asked=await host.rpc('submitMobileGuidance',{request:{requestId:'guide-interview-next',kind:'interview.next',target:{scope:'interview',version:interview.version,id},payload:{}}});",
  "  interview=asked.result.interview;",
  "  const answered=await host.rpc('submitMobileGuidance',{request:{requestId:'guide-interview-answer',kind:'interview.answer',target:{scope:'interview',version:interview.version,id},payload:{answers:[],skip:true}}});",
  "  interview=answered.result.interview;",
  "  const drafted=await host.rpc('submitMobileGuidance',{request:{requestId:'guide-interview-draft',kind:'interview.draft',target:{scope:'interview',version:interview.version,id},payload:{}}});",
  "  interview=drafted.result.interview;",
  "  assert.deepEqual(interview.draft,{name:'Guide访谈',guides:['慢热但持续推进']});",
  "  const state=await host.rpc('getMobileGuidance',{});",
  "  const saved=await host.rpc('submitMobileGuidance',{request:{requestId:'guide-interview-confirm',kind:'interview.confirm',target:{scope:'interview',version:interview.version,id},payload:{confirmation:'确认保存用户画像',profilesVersion:state.profiles.version,libraryVersion:state.library.version}}});",
  "  assert.equal(saved.status,'completed');",
  "  assert.deepEqual(saved.result.item.guides,['慢热但持续推进']);"
].join('\n')

test('real restricted Guide interview follows the guide draft schema and saves to the library', () =>
  profile(guideInterviewBody, { mobileCapabilities: 'harmonyos-basic', syntheticInterviewLlm: true }))

test('real phone resource RPC prepares edited copy before publication and preserves source', () => profile(`
  const card=(await host.rpc('importCard',{payload:payload('resource-source',{name:'原角色',description:'old',first_mes:'开场'})})).card;
  const version=await host.rpc('getMobileCardVersion',{path:card.path});
  const request={sessionId:'resources',requestId:'resource-copy-real',kind:'resource.cardSave',target:{version:version.version},payload:{mode:'copy',sourcePath:card.path,expectedDigest:version.digest,patch:{name:'new-copy',description:'updated'}}};
  const result=await host.rpc('submitMobileResourceEdit',{sessionId:'resources',request});
  assert.equal(result.status,'completed');
  assert.equal(result.result.card.description,'updated');
  assert.equal(result.result.card.name,'new-copy');
  assert.equal(result.result.path,'cards/new-copy.json');
  const source=(await host.rpc('getCard',{path:card.path})).card;
  assert.equal(source.description,'old');
  const again=await host.rpc('submitMobileResourceEdit',{sessionId:'resources',request});
  assert.deepEqual(again,result);
  await host.dispose();
  const journalPath=join(data,'mobile-resource-commands/resources.json');
  const journal=JSON.parse(await readFile(journalPath,'utf8'));
  delete journal.receipts[request.requestId];
  journal.plans[request.requestId].status='running';
  await writeFile(journalPath,JSON.stringify(journal));
  const restoredHost=await createPluginHost({config:{mobileCapabilities:'harmonyos-basic'}});
  try {
    const recovered=await restoredHost.rpc('queryMobileResourceEdit',{sessionId:'resources',requestId:request.requestId});
    assert.equal(recovered.status,'completed');
    await assert.rejects(restoredHost.rpc('submitMobileResourceEdit',{sessionId:'other',request:{...request,requestId:'cross-owner'}}),/不匹配/);
    assert.equal(recovered.result.recovered,true);
    assert.equal(recovered.result.path,result.result.path);
    assert.equal(recovered.result.card.description,'updated');
    await assert.rejects(restoredHost.rpc('submitMobileResourceEdit',{sessionId:'resources',request:{...request,payload:{...request.payload,patch:{description:'changed'}}}}),/CONFLICT|不同参数/);
  } finally { await restoredHost.dispose() }

`))

test('phone original card preview is exact, read-only and refuses a changed baseline', () => profile(`
 const card=(await host.rpc('importCard',{payload:payload('reviewed-original',{name:'原名',description:'前'.repeat(90)+'旧尾部',first_mes:'开场不变'})})).card;
 const workFile=join(data,'resources',card.path);
 const before=await readFile(workFile,'utf8');
 const importedOriginal=join(data,'originals',card.path);
 const originalBytes=await readFile(importedOriginal,'utf8');
 const input={path:card.path,base:{name:'原名',description:'前'.repeat(90)+'旧尾部'},patch:{name:'  新名  ',description:'前'.repeat(90)+'新尾部'}};
 const preview=await host.rpc('previewMobileCardEdit',input);
 assert.deepEqual(preview.changes,{
  description:{before:input.base.description,after:input.patch.description},
  name:{before:'原名',after:'新名'}
 });
 assert.deepEqual(preview.patch,{name:'新名',description:input.patch.description});
 assert.equal(await readFile(workFile,'utf8'),before);
 assert.equal(preview.version,0);
 await assert.rejects(host.rpc('previewMobileCardEdit',{...input,base:{...input.base,description:'过期之前'}}),/MOBILE_RESOURCE_STALE/);
 await assert.rejects(host.rpc('previewMobileCardEdit',{...input,patch:{...input.patch,extensions:{}}}),/MOBILE_RESOURCE_INVALID/);
 const submit=(requestId,view,payload={})=>host.rpc('submitMobileResourceEdit',{request:{requestId,kind:'resource.cardSave',
  target:{version:view.version},payload:{mode:'original',sourcePath:card.path,expectedDigest:view.digest,patch:view.patch,reviewTicket:view.reviewTicket,...payload}}});
 await assert.rejects(submit('missing-proof',preview,{reviewTicket:undefined}),/MOBILE_RESOURCE_CARD_REVIEW_REQUIRED/);
 await assert.rejects(submit('changed-proof',preview,{patch:{description:'未审核补丁'}}),/MOBILE_RESOURCE_CARD_REVIEW_REQUIRED/);
 await assert.rejects(submit('wrong-path-proof',preview,{sourcePath:'cards/other.json'}),/MOBILE_RESOURCE_CARD_REVIEW_REQUIRED/);
 const replacement=JSON.parse(before);
 replacement.meta.id='same-display-different-card-identity';
 await writeFile(workFile,JSON.stringify(replacement));
 await assert.rejects(submit('replaced-work-file',preview),/工作文件已变化/);
 assert.equal((await host.rpc('queryMobileResourceEdit',{requestId:'replaced-work-file'})).errorCode,'MOBILE_RESOURCE_STALE');
 assert.equal(await readFile(workFile,'utf8'),JSON.stringify(replacement));
 await writeFile(workFile,before);
 const fresh=await host.rpc('previewMobileCardEdit',input);
 const result=await submit('reviewed-original-save',fresh);
 assert.deepEqual(await submit('reviewed-original-save',fresh),result);
 assert.equal(result.result.card.description,input.patch.description);
 assert.equal(result.result.card.name,'新名');
 assert.equal(result.result.card.first_mes,'开场不变');
 assert.equal(await readFile(importedOriginal,'utf8'),originalBytes);
 await assert.rejects(host.rpc('previewMobileCardEdit',input),/MOBILE_RESOURCE_STALE/);
 const legacy='{"name":"尚未读取的旧卡","description":"旧内容"}';
 const legacyFile=join(data,'resources','cards','raw-edit-fixture.json');
 await writeFile(legacyFile,legacy);
 await assert.rejects(host.rpc('previewMobileCardEdit',{
  path:'cards/raw-edit-fixture.json',base:{description:'旧内容'},patch:{description:'不应物化'}
 }),/重新打开原卡/);
 assert.equal(await readFile(legacyFile,'utf8'),legacy);
`));

test('phone card management uses durable reviewed transactions and optional chat removal', () => profile(`
  const source = payload('manage-card',{name:'管理角色',first_mes:'你好',extensions:{}});
  const imported = (await host.rpc('importCard',{payload:source})).card;
  const initial = await host.rpc('getMobileCardManagement');
  assert.equal(initial.version,0,JSON.stringify(initial));
  assert.ok(initial.cards.some(card => card.path === imported.path));
  const preview = await host.rpc('previewMobileCardDelete',{paths:[imported.path]});
  assert.equal(preview.cards[0].path,imported.path);
  assert.deepEqual(preview.cards[0].chatIds,[]);
  const organize = await host.rpc('submitMobileResourceEdit',{request:{
    requestId:'organize-card',kind:'resource.cardOrganize',target:{version:preview.version},
    payload:{operation:{action:'create',name:'手机分组'},expectedOrganizationDigest:preview.organizationDigest,expectedLibraryDigest:preview.libraryDigest}
  }});
  assert.ok(organize.result.groups.includes('手机分组'));
  const moved = await host.rpc('submitMobileResourceEdit',{request:{
    requestId:'move-card',kind:'resource.cardOrganize',target:{version:organize.targetVersion},
    payload:{operation:{action:'cards',paths:[imported.path],group:'手机分组'},expectedOrganizationDigest:organize.result.organizationDigest,expectedLibraryDigest:organize.result.libraryDigest}
  }});
  assert.equal(moved.result.groups.includes('手机分组'),true);
  assert.equal((await host.rpc('listCards')).cards.find(card=>card.path===imported.path).group,'手机分组');
  const version = await host.rpc('getMobileCardVersion',{path:imported.path});
  const renamed = await host.rpc('submitMobileResourceEdit',{request:{
    requestId:'rename-card',kind:'resource.cardRename',target:{version:moved.targetVersion},
    payload:{path:imported.path,expectedDigest:version.digest,name:'管理角色改'}
  }});
  const renamedPath = renamed.result.path;
  assert.notEqual(renamedPath,imported.path);
  assert.equal((await host.rpc('listCards')).cards.some(card=>card.path===renamedPath),true);
  const opened = await host.rpc('startChat',{path:renamedPath,sessionId:'management-game',mode:'story'});
  const deletePreview = await host.rpc('previewMobileCardDelete',{paths:[renamedPath]});
  assert.equal(deletePreview.cards[0].chatIds.length,1);
  const deleted = await host.rpc('submitMobileResourceEdit',{request:{
    requestId:'delete-card',kind:'resource.cardDelete',target:{version:renamed.targetVersion},
    payload:{path:renamedPath,expectedDigest:deletePreview.cards[0].digest,deleteChats:true,chatIds:deletePreview.cards[0].chatIds}
  }});
  assert.equal(deleted.result.deleted,true);
  assert.deepEqual(deleted.result.chatsRemoved,deletePreview.cards[0].chatIds);
  assert.equal((await host.rpc('listCards')).cards.some(card=>card.path===renamedPath),false);
  const sessions = await host.rpc('listSessions',{includeArchived:true});
  assert.equal(sessions.sessions.some(item=>item.cardPath===renamedPath),false);
  for (const method of ['organizeCards','deleteCard','renameResource','prepareDeleteChats','deleteChats']) {
    await assert.rejects(host.rpc(method,{}),/静态能力许可/);
  }
`, {mobileCapabilities:'harmonyos-basic'}, {}, `{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true}`,
    `{hostServices:{sessions:{get:id=>id=='management-game'?(()=>{const events=[];return {id:'management-game',header:{},snapshotEvents:()=>events.slice(),append:(type,data)=>{const event={seq:events.length,type,data};events.push(event);return event}}})():undefined,flush:async()=>{}}}}`))

// Expose only host adapter seams; real domain logic, persistence and HTTP stay in use.
const cardManagementSeams = `
  globalThis.managementHooks = {};
  registerHooks({load(url, context, next) {
    const result = next(url, context);
    const factories = {
      'mobile-card-management.js':'createMobileCardManagement',
      'file-resources.js':'createFileResourceStore',
      'resource-graph.js':'createResourceGraph',
      'chat-persistence.js':'createChatPersistence',
      'game-footprint.js':'createGameFootprint',
      'tavern-conversation-registry.js':'createTavernConversationRegistry'
    };
    const filename = url.split('/').pop(), factory = factories[filename];
    if (!factory) return result;
    const source = String(result.source).replace('export function '+factory+'(', 'function originalFactory(');
    assert.notEqual(source,String(result.source));
    return {...result,source:source + '\\nexport function '+factory+'(...args) {' +
      (filename === 'mobile-card-management.js' ? 'globalThis.managementAdapter=args[0];' : '') +
      'const real=originalFactory(...args);' + (filename === 'file-resources.js' ? 'globalThis.managementResources=real;' : '') +
      'return Object.fromEntries(Object.entries(real).map(([name,value])=>[name,typeof value!=="function"?value:(...input)=>{const hook=globalThis.managementHooks['+JSON.stringify(filename)+']?.[name];return hook?hook(value,input):value(...input)}]));}'};
  }});
`;

test('card management host forwards organization identity and orders receipt recovery', () => profile(`
  const deps = globalThis.managementAdapter;
  const identity = {requestId:'adapter-organize',hash:'a'.repeat(64),kind:'resource.cardOrganize'};
  const current = await host.rpc('getMobileCardManagement');
  await deps.updateOrganization({action:'create',name:'Adapter group'},[],{...identity,expectedOrganizationDigest:current.organizationDigest});
  const stored = JSON.parse(await readFile(join(data,'card-organization.json'),'utf8'));
  assert.equal(stored.operationReceipts[identity.requestId].hash,identity.hash);
  const events = [];
  managementHooks['resource-graph.js'] = {readOperationReceipt:async (real,args) => {events.push('graph');return real(...args);}};
  managementHooks['file-resources.js'] = {readOperationReceipt:async () => {events.push('physical');return {schema:1,requestId:'physical-request',hash:'f'.repeat(64),kind:'resource.cardRename',path:'cards/physical.json'};}};
  const proof = await deps.readOperationReceipt(identity.requestId);
  assert.equal(proof.hash,identity.hash);
  assert.deepEqual(events,[],'organization proof takes precedence over physical proof');
  assert.equal((await deps.readOperationReceipt('physical-request')).path,'cards/physical.json');
  assert.deepEqual(events,['graph','physical']);
  events.length=0;
  managementHooks['resource-graph.js'].readOperationReceipt = async () => {throw new Error('projection repair failed');};
  await assert.rejects(deps.readOperationReceipt('broken-projection'),/projection repair failed/);
  assert.deepEqual(events,[],'physical proof cannot bypass failed graph recovery');
`, undefined, {}, null, null, cardManagementSeams));

test('card deletion host preserves read and unbind failures and checks confirmed Chat ownership', () => profile(`
  const deps = globalThis.managementAdapter;
  const readError = new Error('card read failed');
  managementHooks['file-resources.js'] = {readCard:async () => {throw readError;}};
  await assert.rejects(deps.deleteCard('cards/confirmed.json'),error=>error===readError);
  managementHooks['file-resources.js'] = {unbindMaterial:async () => {throw new Error('unbind failed');}};
  await assert.rejects(deps.finalizeCardDeletion('cards/confirmed.json'),/unbind failed/);
  managementHooks['file-resources.js'] = {};
  assert.deepEqual(await deps.deleteChat('missing-chat','cards/confirmed.json'),{removed:false});
  const readChatError = new Error('chat read failed');
  managementHooks['chat-persistence.js'] = {read:async () => {throw readChatError;}};
  await assert.rejects(deps.deleteChat('broken-chat','cards/confirmed.json'),error=>error===readChatError);
  const reassigned = {id:'reassigned',sessionId:'other',cardPath:'cards/unrelated.json',mode:'story',messages:[]};
  managementHooks['chat-persistence.js'].read = async () => reassigned;
  await assert.rejects(deps.deleteChat('reassigned','cards/confirmed.json'),/改绑/);
  await assert.rejects(deps.deleteChat('reassigned'),/确认的人物卡路径/);
  managementHooks['chat-persistence.js'].read = async () => ({...reassigned,cardPath:'cards/confirmed.json',regenInProgress:true});
  await assert.rejects(deps.deleteChat('reassigned','cards/confirmed.json'),/正在处理/);
  managementHooks['chat-persistence.js'] = {};
`, undefined, {}, null, null, cardManagementSeams));

test('reviewed card mutations exclude concurrent starts and native foreground admission in both directions', () => profile(`
  const card = (await host.rpc('importCard',{payload:payload('admission',{name:'Admission',first_mes:'Hi'})})).card;
  const initial = await host.rpc('getMobileCardManagement');
  let release, entered;
  const held = new Promise(resolve=>{release=resolve;});
  const ready = new Promise(resolve=>{entered=resolve;});
  managementHooks['mobile-card-management.js'] = {execute:async (real,args) => {entered();await held;return real(...args);}};
  const request = {requestId:'held-organize',kind:'resource.cardOrganize',target:{version:initial.version},
    payload:{operation:{action:'create',name:'Reserved'},expectedOrganizationDigest:initial.organizationDigest,expectedLibraryDigest:initial.libraryDigest}};
  const mutation = host.rpc('submitMobileResourceEdit',{request});
  await ready;
  try {
    await assert.rejects(host.rpc('startChat',{path:card.path,mode:'story'}),/进行中/);
    await assert.rejects(host.services.get('sessionController').prompt({sessionId:'not-created'}),/进行中/);
  } finally {release();}
  assert.equal((await mutation).status,'completed');
  let releaseRead, enteredRead;
  const heldRead = new Promise(resolve=>{releaseRead=resolve;});
  const readyRead = new Promise(resolve=>{enteredRead=resolve;});
  managementHooks['file-resources.js'] = {readCard:async (real,args)=>{enteredRead();await heldRead;return real(...args);}};
  const opening = host.rpc('startChat',{path:card.path,mode:'story'});
  await readyRead;
  try {assert.equal((await host.rpc('queryMobileResourceEdit',{requestId:request.requestId})).status,'completed');}
  finally {releaseRead();}
  await opening;
`, undefined, {}, null, `{hostServices:{sessionController:{prompt:async()=>{throw new Error('unexpected native prompt');}}}}`, cardManagementSeams));

test('busy associated Chats block reviewed rename and history deletion before physical effects', () => profile(`
  const card = (await host.rpc('importCard',{payload:payload('busy-card',{name:'Busy card',first_mes:'Hi'})})).card;
  await host.rpc('startChat',{path:card.path,sessionId:'busy-card-game',mode:'story'});
  const preview = await host.rpc('previewMobileCardDelete',{paths:[card.path]});
  const chatId = preview.cards[0].chatIds[0];
  assert.ok(chatId);
  managementHooks['chat-persistence.js'] = {read:async (real,args) => {
    const chat = await real(...args);
    return chat?.id===chatId ? {...chat,regenInProgress:true} : chat;
  }};
  const renameRequest = {requestId:'busy-rename',kind:'resource.cardRename',target:{version:preview.version},
    payload:{path:card.path,expectedDigest:preview.cards[0].digest,name:'Must not rename'}};
  await assert.rejects(host.rpc('submitMobileResourceEdit',{request:renameRequest}),/正在处理|MOBILE_RESOURCE_BUSY/);
  const deleteRequest = {requestId:'busy-delete',kind:'resource.cardDelete',target:{version:preview.version},
    payload:{path:card.path,expectedDigest:preview.cards[0].digest,deleteChats:true,chatIds:[chatId]}};
  await assert.rejects(host.rpc('submitMobileResourceEdit',{request:deleteRequest}),/正在处理|MOBILE_RESOURCE_BUSY/);
  managementHooks['chat-persistence.js'] = {};
  assert.equal((await host.rpc('getCard',{path:card.path})).card.path,card.path);
  const after = await host.rpc('previewMobileCardDelete',{paths:[card.path]});
  assert.deepEqual(after.cards[0].chatIds,[chatId]);
  assert.equal(after.version,preview.version);
  const rows = (await host.rpc('listCards')).cards;
  assert.equal(rows.some(row=>row.name==='Must not rename'),false);
  // A native generation admitted before this RPC is also busy, not only regen.
  host.services.get('agents').set('busy-card-game',{phase:{kind:'running'}});
  try {
    await assert.rejects(host.rpc('submitMobileResourceEdit',{request:{...renameRequest,requestId:'native-busy-rename'}}),/正在处理|MOBILE_RESOURCE_BUSY/);
  } finally {host.services.get('agents').delete('busy-card-game');}
`, undefined, {}, `{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true}`,
  `{hostServices:{sessions:{get:id=>id==='busy-card-game'?(()=>{const events=[];return {id,header:{},snapshotEvents:()=>events.slice(),append:(type,data)=>{const event={seq:events.length,type,data};events.push(event);return event}}})():undefined,flush:async()=>{}}}}`, cardManagementSeams));

test('mobile Chat cleanup queues native deletion only after registry removal and resumes interrupted cleanup', () => profile(`
  const {createHash} = await import('node:crypto');
  const card = (await host.rpc('importCard',{payload:payload('cleanup',{name:'Cleanup',first_mes:'Hi'})})).card;
  await host.rpc('startChat',{path:card.path,sessionId:'cleanup-game',mode:'story'});
  const preview = await host.rpc('previewMobileCardDelete',{paths:[card.path]});
  const chatId = preview.cards[0].chatIds[0];
  const checkpoint = join(data,'mobile-card-chat-deletions',createHash('sha256').update(chatId).digest('hex')+'.json');
  const nativePath = join(data,'..','sessions','project','cleanup-game');
  await mkdir(nativePath,{recursive:true});
  await writeFile(join(nativePath,'owned.json'),'owned session');
  let failCleanup = true, sawPrepared = false;
  managementHooks['tavern-conversation-registry.js'] = {remove:async () => {throw new Error('registry removal failed');}};
  managementHooks['game-footprint.js'] = {
    deferSessionDeletion:async (real,args) => {
      if(args[0].some(item=>item.sessionId==='cleanup-game')) {
        const saved = JSON.parse(await readFile(checkpoint,'utf8'));
        assert.equal(saved.expectedPath,card.path);
        sawPrepared=true;
      }
      return real(...args);
    },
    removeLeftovers:async (real,args) => failCleanup ? {failures:[{path:nativePath,error:'injected failure'}]} : real(...args)
  };
  await assert.rejects(managementAdapter.deleteChat(chatId,card.path),/registry removal failed/);
  assert.equal(sawPrepared,false,'checkpoint alone must not publish destructive native cleanup');
  assert.equal(JSON.parse(await readFile(checkpoint,'utf8')).chatId,chatId);
  await assert.rejects(readFile(join(data,'pending-session-deletions.json')),{code:'ENOENT'});
  assert.equal((await host.rpc('listSessions')).sessions.some(row=>row.chatId===chatId),true);
  assert.equal(await readFile(join(nativePath,'owned.json'),'utf8'),'owned session');
  managementHooks['tavern-conversation-registry.js'] = {};
  await assert.rejects(managementAdapter.deleteChat(chatId,card.path),/清理未完成/);
  assert.equal(sawPrepared,true);
  assert.equal((await host.rpc('listSessions')).sessions.some(row=>row.chatId===chatId),false);
  assert.equal(await readFile(join(nativePath,'owned.json'),'utf8'),'owned session');
  const deferred = JSON.parse(await readFile(join(data,'pending-session-deletions.json'),'utf8'));
  assert.ok(deferred.includes(nativePath));
  await assert.rejects(managementAdapter.deleteChat(chatId,'cards/unrelated.json'),/身份不匹配/);
  failCleanup=false;
  assert.deepEqual(await managementAdapter.deleteChat(chatId,card.path),{removed:true});
  await assert.rejects(readFile(checkpoint),{code:'ENOENT'});
  await assert.rejects(readFile(join(nativePath,'owned.json')),{code:'ENOENT'});
`, undefined, {}, `{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true}`,
  `{hostServices:{sessions:{get:id=>id==='cleanup-game'?(()=>{const events=[];return {id,header:{},snapshotEvents:()=>events.slice(),append:(type,data)=>{const event={seq:events.length,type,data};events.push(event);return event}}})():undefined,flush:async()=>{}}}}`, cardManagementSeams));

test('reviewed deletion persists identity while a polling read drains and remains queryable', () => profile(`
  const card = (await host.rpc('importCard',{payload:payload('poll-delete',{name:'Polling delete',first_mes:'Hi'})})).card;
  const preview = await host.rpc('previewMobileCardDelete',{paths:[card.path]});
  const request = {requestId:'polling-delete',kind:'resource.cardDelete',target:{version:preview.version},
    payload:{path:card.path,expectedDigest:preview.cards[0].digest,deleteChats:false,chatIds:[]}};
  let releaseRead, enteredRead, holdFirstRead=true, executeCalls=0;
  const heldRead = new Promise(resolve=>{releaseRead=resolve;});
  const readyRead = new Promise(resolve=>{enteredRead=resolve;});
  managementHooks['file-resources.js'] = {readCard:async (real,args)=>{
    if(holdFirstRead){holdFirstRead=false;enteredRead();await heldRead;}
    return real(...args);
  }};
  managementHooks['mobile-card-management.js'] = {execute:(real,args)=>{executeCalls++;return real(...args);}};
  const polling = host.rpc('getCard',{path:card.path});
  await readyRead;
  const submission = host.rpc('submitMobileResourceEdit',{request}).then(result=>({result}),error=>({error}));
  try {
    let planned;
    for(let attempt=0;attempt<100;attempt++) {
      try {planned=JSON.parse(await readFile(join(data,'mobile-resource-commands/resources.json'),'utf8')).plans[request.requestId];}
      catch(error){if(error.code!=='ENOENT')throw error;}
      if(planned)break;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(planned?.request.requestId,request.requestId,'request identity must persist before waiting for the read');
    assert.equal(executeCalls,0,'resource effects wait for the active reader');
    const pending=await host.rpc('queryMobileResourceEdit',{requestId:request.requestId});
    assert.equal(pending.requestId,request.requestId);
    assert.equal(pending.status,'running','persisted in-flight identity must not become query-null');
    await assert.rejects(host.rpc('getMobileCapabilities'),/进行中/,'new polling readers must not starve the queued writer');
  } finally {releaseRead();await polling;}
  const completed = await submission;
  assert.ifError(completed.error);
  assert.equal(completed.result.status,'completed');
  assert.equal(completed.result.result.deleted,true);
  assert.equal(executeCalls,1);
  assert.equal((await host.rpc('queryMobileResourceEdit',{requestId:request.requestId})).status,'completed');
  assert.deepEqual(await host.rpc('submitMobileResourceEdit',{request}),completed.result);
  assert.equal((await host.rpc('listCards')).cards.some(row=>row.path===card.path),false);
`, undefined, {}, null, null, cardManagementSeams));

test('phone path reuse, new starts and native input wait for the owned graph projection', () => profile(`
  globalThis.nativeGraphPromptCalls=0;
  const card=(await host.rpc('importCard',{payload:payload('guarded-old',{name:'Original',first_mes:'Hi'})})).card;
  await host.rpc('startChat',{path:card.path,sessionId:'graph-old',mode:'story'});
  const originalChat=(await host.rpc('previewMobileCardDelete',{paths:[card.path]})).cards[0].chatIds[0];
  const identity={requestId:'guarded-rename',hash:'d'.repeat(64),kind:'resource.cardRename'};
  managementHooks['file-resources.js']={rename:async(real,args)=>{await real(...args);throw new Error('cut after physical rename');}};
  await assert.rejects(managementResources.withOperationReceipt(identity,()=>managementAdapter.renameCard(card.path,'guarded-new')),/cut after physical/);
  managementHooks['file-resources.js']={};
  let recoveries=0;
  managementHooks['resource-graph.js']={recover:async()=>{recoveries++;throw new Error('projection temporarily blocked');}};
  await assert.rejects(host.rpc('importCard',{payload:payload('guarded-old',{name:'Replacement',first_mes:'New'})}),/projection temporarily blocked/);
  assert.equal(await managementResources.readCard(card.path),undefined);
  await assert.rejects(host.rpc('startChat',{path:'cards/guarded-new.json',sessionId:'graph-new',mode:'story'}),/projection temporarily blocked/);
  await assert.rejects(host.services.get('sessionController').prompt({sessionId:'graph-old'}),/projection temporarily blocked/);
  assert.equal(globalThis.nativeGraphPromptCalls,0);
  const view=await host.rpc('getMobileCardManagement');
  const request={requestId:'blocked-graph-resource',kind:'resource.cardOrganize',target:{version:view.version},payload:{operation:{action:'create',name:'Must wait'},expectedOrganizationDigest:view.organizationDigest,expectedLibraryDigest:view.libraryDigest}};
  await assert.rejects(host.rpc('submitMobileResourceEdit',{request}),/MOBILE_RESOURCE_FAILED/);
  const failed=await host.rpc('queryMobileResourceEdit',{requestId:request.requestId});
  assert.equal(failed.status,'failed','recovery rejection must retain the new durable request identity');
  assert.ok(recoveries>=4);
  managementHooks['resource-graph.js']={};
  const replacement=(await host.rpc('importCard',{payload:payload('guarded-old',{name:'Replacement',first_mes:'New'})})).card;
  assert.equal(replacement.path,card.path);
  await host.rpc('startChat',{path:replacement.path,sessionId:'graph-new',mode:'story'});
  const before=(await host.rpc('previewMobileCardDelete',{paths:[card.path,'cards/guarded-new.json']})).cards;
  assert.deepEqual(before.find(c=>c.path==='cards/guarded-new.json').chatIds,[originalChat]);
  const replacementChat=before.find(c=>c.path===card.path).chatIds[0];
  assert.ok(replacementChat&&replacementChat!==originalChat);
  assert.equal((await managementAdapter.readOperationReceipt(identity.requestId)).path,'cards/guarded-new.json');
  const after=(await host.rpc('previewMobileCardDelete',{paths:[card.path,'cards/guarded-new.json']})).cards;
  assert.deepEqual(after.find(c=>c.path===card.path).chatIds,[replacementChat]);
  assert.deepEqual(after.find(c=>c.path==='cards/guarded-new.json').chatIds,[originalChat]);
`, undefined, {}, `{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true}`,
  `{hostServices:{sessionController:{prompt:async()=>{globalThis.nativeGraphPromptCalls++;return {accepted:true};}},sessions:(()=>{const map=new Map();return {get:id=>{if(!['graph-old','graph-new'].includes(id))return undefined;if(!map.has(id)){const events=[];map.set(id,{id,header:{},snapshotEvents:()=>events.slice(),append:(type,data)=>{const event={seq:events.length,type,data};events.push(event);return event}});}return map.get(id);},flush:async()=>{}};})()}}`, cardManagementSeams));

test('real phone blank-card publish is queryable, non-overwriting and immediately playable', () => profile(`
  const { version } = await host.rpc('getMobileCardManagement',{});
  const request = { requestId:'phone-card-create-real', kind:'resource.cardCreate', target:{version},
    payload:{fields:{name:'Gatekeeper',description:'A synthetic draft',first_mes:'The gate opens.'}} };
  const first = await host.rpc('submitMobileResourceEdit',{request});
  assert.equal(first.status,'completed');
  assert.equal(first.result.path,'cards/Gatekeeper.json');
  assert.deepEqual(await host.rpc('queryMobileResourceEdit',{requestId:request.requestId}),first);
  assert.deepEqual(await host.rpc('submitMobileResourceEdit',{request}),first);
  const duplicate = { ...request, requestId:'phone-card-create-duplicate', target:{version:first.targetVersion} };
  await assert.rejects(host.rpc('submitMobileResourceEdit',{request:duplicate}),/MOBILE_RESOURCE_NAME_TAKEN|同名/);
  assert.equal((await host.rpc('queryMobileResourceEdit',{requestId:duplicate.requestId})).status,'failed');
  const current = (await host.rpc('getCard',{path:first.result.path})).card;
  assert.equal(current.description,'A synthetic draft');
  const game = await host.rpc('startChat',{path:first.result.path,mode:'story'});
  assert.equal(game.view.mobileCapabilities.javascript,false);
  assert.equal(game.view.tavernMvuRuntime,null);
`));

test('real phone text crafting generates an inert draft and writes no card before confirmation', () => profile(`
  const before = await host.rpc('listCards',{});
  await assert.rejects(host.rpc('generateMobileCardDraft',{source:'x'.repeat(12001),instruction:''}),/12,000/);
  await assert.rejects(host.rpc('generateMobileCardDraft',{source:'x',instruction:'',path:'/tmp/file'}),/12,000/);
  const preview = await host.rpc('generateMobileCardDraft',{source:'The gatekeeper opens the gate.',instruction:'Draft one character'});
  assert.deepEqual(preview.draft,{name:'Gatekeeper',description:'A synthetic draft',first_mes:'The gate opens.'});
  assert.deepEqual(await host.rpc('listCards',{}),before);
  await assert.rejects(host.rpc('generateMobileCardDraft',{source:'x',instruction:'return invalid'}),/MOBILE_RESOURCE_INVALID/);
  assert.equal(calls,2);
`, undefined, {}, `{
  mobileCapabilities:'harmonyos-basic',
  agentDefaultModel:{currentSelection:()=>({provider:'synthetic',model:'craft'})},
  llm:{prepareCall:async config=>({config,stream:async function* (options){
    calls++; assert.equal(options.tools,undefined);
    const prompt=JSON.stringify(options.messages);
    yield {type:'text-delta',text:JSON.stringify({name:'Gatekeeper',description:'A synthetic draft',first_mes:prompt.includes('return invalid')?'{{<% unsupported %>}}':'The gate opens.'})};
    yield {type:'finish',reason:{kind:'stop'}};
  }})}
}`, null, 'let calls=0;'));

test('phone compatibility preview locates the first blocking source field without changing cards or opening a game', () => profile(`
  const plain = (await host.rpc('importCard',{payload:payload('plain-preview',{name:'Plain',first_mes:'Hello'})})).card;
  assert.equal((await host.rpc('getMobileCardCompatibility',{path:plain.path})).status,'playable');
  const source = payload('complex-preview',{name:'Complex',first_mes:'Hello',extensions:{opening_setup:{version:2}}});
  const complex = (await host.rpc('importCard',{payload:source})).card;
  const checked = await host.rpc('getMobileCardCompatibility',{path:complex.path});
  assert.equal(checked.status,'blocked');
  assert.equal(checked.fieldPath,'$.extensions.opening_setup');
  assert.equal(await readFile(join(data,'originals',complex.path),'utf8'),source.text);
  assert.equal((await host.rpc('getMobileCardCompatibility',{path:'cards/missing.json'})).status,'invalid');
  await assert.rejects(host.rpc('getMobileCardCompatibility',{path:'cards/../missing.json'}),/路径不合法/);
  assert.equal((await readdir(join(data,'chats')).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e))).length,0);
`));

test('real mobile declarative opening previews without writing and rechecks changed worldbooks before starting', () => profile(`
  const raw = {spec:'chara_card_v3',spec_version:'3.0',data:{name:'守灯人',first_mes:'{{user}}，灯已点亮。',
    extensions:{dsh_tavern:{openingSetup:{version:2,fields:[
      {key:'who',type:'name',label:'玩家'},
      {key:'route',type:'choice',label:'分支',options:[{value:'river',label:'河路',variables:{points:2},worldbook:{'河':false}},'陆路']}
    ],message:'{{user}}沿{route.label}走来。'}}}}};
  const card = (await host.rpc('importCard',{payload:payload('form-play',raw)})).card;
  assert.equal(card.compatibility.playable,true);
  const book = (await host.rpc('importWorldBook',{payload:payload('river-book',{entries:{0:{uid:0,comment:'河口',content:'河口记录'}}})})).worldBook;
  await host.rpc('bindWorldBook',{cardPath:card.path,source:{kind:'standalone',path:book.path}});
  const open = await host.rpc('getCardOpenings',{path:card.path});
  const input = {digest:open.mobileOpening.digest,values:{who:'阿禾',route:'river'}};
  const args = {path:card.path,openingId:'primary',mode:'story',sessionId:'reviewed-opening'};
  const previewArgs = {path:card.path,openingId:'primary',...input};
  const preview = await host.rpc('previewMobileOpening',previewArgs);
  assert.equal(preview.result.message,'阿禾沿河路走来。');
  assert.deepEqual(preview.result.variables,{points:2});
  assert.equal((await readdir(join(data,'chats')).catch(e => e.code === 'ENOENT' ? [] : Promise.reject(e))).length,0);
  await assert.rejects(host.rpc('startChat',args),/先预览/);
  await writeFile(join(data,'resources',book.path),JSON.stringify({entries:{0:{uid:0,comment:'河口',content:'河口更新'}}}));
  await assert.rejects(host.rpc('startChat',{...args,mobileOpening:{...input,review:preview.review}}),/变化/);
  const fresh = await host.rpc('previewMobileOpening',previewArgs);
  const result = await host.rpc('startChat',{...args,mobileOpening:{...input,review:fresh.review}});
  assert.equal(result.view.playerName,'阿禾');
  assert.equal(result.view.tavernMvuRuntime,null);
  const { createChatJournalStore } = await import('./tavern-plugin/lib/domain/chat-journal-store.js');
  const persisted = await createChatJournalStore({dataRoot:data}).read(result.view.chatId);
  assert.equal(persisted.variables.stat_data.points,2);
  assert.equal(persisted.messages[0].variables[0].stat_data.points,2);
  assert.equal(persisted.openingWorldbookSnapshot.document.entries[0].disable,true);
  assert.equal(result.view.mobileOpeningState,true);
  const openingState=(await host.rpc('getMobileOpeningState',{sessionId:persisted.sessionId})).openingState;
  assert.deepEqual(openingState,{rows:[{path:['points'],value:'2',truncated:false}],truncated:false});
  const workFile=join(data,'resources',card.path);
  const originalWorking=await readFile(workFile);
  await writeFile(workFile,'{"name":"更新候选","first_mes":"<% inert_fixture %>"}');
  assert.deepEqual((await host.rpc('getMobileOpeningState',{sessionId:persisted.sessionId})).openingState,openingState);
  assert.equal(await readFile(workFile,'utf8'),'{"name":"更新候选","first_mes":"<% inert_fixture %>"}');
  await writeFile(workFile,originalWorking);
  await assert.rejects(host.rpc('getMobileOpeningState',{sessionId:persisted.sessionId,path:card.path}),/MOBILE_OPENING_STATE_INVALID/);
  await assert.rejects(host.rpc('getMobileOpeningState',{sessionId:'constructor'}),/MOBILE_OPENING_STATE_SESSION/);
  assert.deepEqual(await createChatJournalStore({dataRoot:data}).read(result.view.chatId),persisted);
  const { buildMobileGameSave, readMobileGameSave } = await import('./tavern-plugin/lib/domain/mobile-game-save.js');
  const { createMobileCapabilities } = await import('./tavern-plugin/lib/domain/mobile-capabilities.js');
  const saveOptions = {capabilities:createMobileCapabilities('harmonyos-basic')};
  const portable = readMobileGameSave(buildMobileGameSave({
    chat:{...persisted,sessionId:'fixture-native'},revisions:[],
    session:{header:{id:'fixture-native',version:2},events:[]},
    card:{path:card.path,payload:payload('form-play',raw)},tavernVersion:'2.7.0'
  },saveOptions),saveOptions);
  assert.equal(portable.chat.variables.stat_data.points,2);
  assert.equal(portable.chat.messages[0].variables[0].stat_data.points,2);
  assert.equal(portable.chat.macroState.userName,'阿禾');

  assert.deepEqual(result.view.tavernHelperScripts,[]);
  const source = JSON.parse(await readFile(join(data,'resources',book.path),'utf8'));
  assert.equal(source.entries[0].disable,undefined);

  const blankRaw = structuredClone(raw);
  blankRaw.data.first_mes = '';
  const blank = (await host.rpc('importCard',{payload:payload('blank-form',blankRaw)})).card;
  const blankOpen = await host.rpc('getCardOpenings',{path:blank.path});
  assert.deepEqual(blankOpen.openings,[]);
  const blankInput = {digest:blankOpen.mobileOpening.digest,values:{who:'阿禾',route:'river'}};
  const blankPreview = await host.rpc('previewMobileOpening',{path:blank.path,openingId:'',...blankInput});
  const blankStarted = await host.rpc('startChat',{path:blank.path,openingId:'',mode:'story',mobileOpening:{...blankInput,review:blankPreview.review}});
  const blankSaved = await createChatJournalStore({dataRoot:data}).read(blankStarted.view.chatId);
  assert.equal(blankSaved.variables.stat_data.points,2);
  assert.equal(blankSaved.messages.length,0);
`, undefined, {}, `{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true}`,
    `{hostServices:{sessions:{get:id=>id==='reviewed-opening'?openingSession:undefined,flush:async()=>{}}}}`,
    `const openingSession=(()=>{const events=[];return {id:'reviewed-opening',header:{},snapshotEvents:()=>events.slice(),append:(type,data)=>{const event={seq:events.length,type,data};events.push(event);return event}}})();`));

test('phone text script import and binding are durable, versioned and never overwrite source files', () => profile(`
  const card = (await host.rpc('importCard',{payload:payload('café-script-owner',{name:'Act I',first_mes:'开幕。'})})).card;
  const state = await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  assert.equal(state.binding,null);
  const request = {requestId:'script-import-one',kind:'resource.scriptChange',target:{version:state.version},
    payload:{action:'importAndBind',cardPath:card.path,expectedPath:null,name:'第一幕.md',text:'第一幕\\n\\n庭院。'}};
  const saved = await host.rpc('submitMobileResourceEdit',{request:{...request,payload:{...request.payload,cardPath:card.path.normalize('NFD')}}});
  assert.equal(saved.result.scriptPath,'materials/第一幕.md');
  assert.deepEqual(await host.rpc('queryMobileResourceEdit',{requestId:request.requestId}),saved);
  assert.deepEqual(await host.rpc('submitMobileResourceEdit',{request}),saved);
  const bound = await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  assert.equal(bound.binding.path,saved.result.scriptPath);
  const unbind = {requestId:'script-unbind-one',kind:request.kind,target:{version:bound.version},
    payload:{action:'unbind',cardPath:card.path,expectedPath:bound.binding.path}};
  await host.rpc('submitMobileResourceEdit',{request:unbind});
  const after = await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  assert.equal(after.binding,null);
  assert.equal(after.scripts[0].path,bound.binding.path);
  const duplicate = {...request,requestId:'script-import-two',target:{version:after.version}};
  await assert.rejects(host.rpc('submitMobileResourceEdit',{request:{...duplicate,payload:{...request.payload,text:'不要覆盖'}}}),/同名|NAME_TAKEN/);
  assert.equal(await readFile(join(data,'resources',bound.binding.path),'utf8'),'第一幕\\n\\n庭院。');
  await assert.rejects(host.rpc('importScript',{cardPath:card.path,payload:{name:'hidden.md',text:'test'}}),/harmonyos-basic/);
`));

test('phone catalog permits removing unsupported legacy bindings without touching the source', () => profile(`
  const card=(await host.rpc('importCard',{payload:payload('legacy-script-card',{name:'旧剧本',first_mes:'开幕。'})})).card;
  const stem=card.path.slice(6,-5);
  const dir=join(data,'resources','scripts',stem);
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,'legacy.md'),'旧素材仍保留。');
  const before=await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  assert.equal(before.binding.available,false);
  const request={requestId:'detach-legacy-script',kind:'resource.scriptChange',target:{version:before.version},
    payload:{action:'unbind',cardPath:card.path,expectedPath:before.binding.path}};
  await host.rpc('submitMobileResourceEdit',{request});
  assert.equal((await host.rpc('getMobileScriptLibrary',{cardPath:card.path})).binding,null);
  assert.equal(await readFile(join(dir,'legacy.md'),'utf8'),'旧素材仍保留。');
  assert.equal((await host.rpc('getMobileCardCompatibility',{path:card.path})).status,'playable');
  const started=await host.rpc('startChat',{path:card.path,mode:'story'});
  assert.equal(started.view.mode,'story');
`));

test('phone script opening pins text and cursor, and a later unbind leaves the game readable', () => profile(`
  const raw = {spec:'chara_card_v3',spec_version:'3.0',data:{name:'巡夜人',first_mes:'开幕。',
    extensions:{dsh_tavern:{openingSetup:{version:2,fields:[{key:'route',type:'choice',label:'路线',options:[
      {value:'early',label:'第一块',scriptStart:{chunk:1}},
      {value:'later',label:'第二块',scriptStart:{chunk:2},variables:{patrol:{stage:2}}},
      {value:'free',label:'自由故事',scriptStart:{mode:'story'}},
      {value:'invalid',label:'越界',scriptStart:{chunk:999}}
    ]}],message:'选择了{route.label}。'}}}}};
  const card=(await host.rpc('importCard',{payload:payload('script-start-card',raw)})).card;
  const library=await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  const text='上'.repeat(520)+'。'+ '下'.repeat(570)+'。';
  const imported=await host.rpc('submitMobileResourceEdit',{request:{requestId:'start-script-binding',kind:'resource.scriptChange',
    target:{version:library.version},payload:{action:'importAndBind',cardPath:card.path,expectedPath:null,name:'双幕.txt',text}}});
  const open=await host.rpc('getCardOpenings',{path:card.path});
  assert.ok(open.mobileScript.chunkCount>=2);
  const base={path:card.path,openingId:'primary',digest:open.mobileOpening.digest};
  const request={...base,values:{route:'later'}};
  await assert.rejects(host.rpc('previewMobileOpening',{...base,values:{route:'invalid'}}),/剧本起点超出范围/);
  const free=await host.rpc('previewMobileOpening',{...base,values:{route:'free'}});
  assert.equal(free.result.mode,'story');
  const preview=await host.rpc('previewMobileOpening',request);
  assert.equal(preview.result.chunk,2);
  const input={digest:base.digest,values:request.values,review:preview.review};
  const started=await host.rpc('startChat',{path:card.path,openingId:'primary',sessionId:'script-game',mode:'script',mobileOpening:input});
  assert.equal(started.view.mode,'script');
  assert.equal(started.view.scriptProgress.cursor,1);
  const { createChatJournalStore } = await import('./tavern-plugin/lib/domain/chat-journal-store.js');
  const guideSession={sessionId:'script-game'};
  const getGuidance=()=>host.rpc('getMobileGuidance',guideSession);
  const guideCommand=(requestId,kind,state,payload)=>({requestId,kind,payload,
    target:{scope:'conversation',...guideSession,chatId:state.chatId,version:state.version}});
  const submitGuide=request=>host.rpc('submitMobileGuidance',{request});
  const beforeGuide=await createChatJournalStore({dataRoot:data}).read(started.view.chatId);
  await assert.rejects(submitGuide(guideCommand('script-guide-dynamic','guide.add',(await getGuidance()).conversation,
    {text:'<% fixture %>'})),/MOBILE_GUIDANCE_STATIC_ONLY/);
  const added=await submitGuide(guideCommand('script-guide-add','guide.add',(await getGuidance()).conversation,{text:'放慢第一幕节奏'}));
  const id=added.result.guides[0].id;
  const updated=guideCommand('script-guide-update','guide.update',(await getGuidance()).conversation,
    {id,expectedText:'放慢第一幕节奏',text:'放慢节奏，保留雨声'});
  await submitGuide(updated);
  assert.deepEqual(await submitGuide(updated),await host.rpc('queryMobileGuidance',{requestId:updated.requestId}));
  await assert.rejects(submitGuide(guideCommand('script-guide-stale','guide.update',(await getGuidance()).conversation,
    {id,expectedText:'放慢第一幕节奏',text:'不能覆盖新文本'})),/MOBILE_GUIDANCE_STALE/);
  await assert.rejects(submitGuide(guideCommand('script-guide-stale-delete','guide.remove',(await getGuidance()).conversation,
    {id,expectedText:'放慢第一幕节奏'})),/MOBILE_GUIDANCE_STALE/);
  const guideLibraryState=(await getGuidance()).library;
  const item=(await submitGuide({requestId:'script-guide-library',kind:'library.save',
    target:{scope:'library',version:guideLibraryState.version},payload:{name:'剧本节奏',guides:['放慢节奏，保留雨声','保留悬念']}})).result.item;
  const guidance=await getGuidance();
  await assert.rejects(submitGuide(guideCommand('script-guide-load-stale','guide.load',guidance.conversation,
    {id:item.id,libraryVersion:guidance.library.version,expected:{name:item.name,guides:['过期列表']}})),/MOBILE_GUIDANCE_STALE/);
  const loaded=await submitGuide(guideCommand('script-guide-load','guide.load',guidance.conversation,
    {id:item.id,libraryVersion:guidance.library.version,expected:{name:item.name,guides:item.guides}}));
  assert.deepEqual(loaded.result.guides.map(guide=>guide.text),['放慢节奏，保留雨声','保留悬念']);
  await submitGuide(guideCommand('script-guide-remove','guide.remove',(await getGuidance()).conversation,{id:loaded.result.guides[1].id}));
  const saved=await createChatJournalStore({dataRoot:data}).read(started.view.chatId);
  assert.deepEqual(saved.scriptState,beforeGuide.scriptState);
  assert.deepEqual(saved.messages,beforeGuide.messages);
  assert.deepEqual(saved.timeline,beforeGuide.timeline);
  assert.deepEqual(saved.guides.map(guide=>guide.text),['放慢节奏，保留雨声']);
  assert.equal(saved.mobileScriptSnapshot.text,text);
  assert.equal(saved.scriptState.initialCursor,1);
  const { buildMobileGameSave, readMobileGameSave } = await import('./tavern-plugin/lib/domain/mobile-game-save.js');
  const { createMobileCapabilities } = await import('./tavern-plugin/lib/domain/mobile-capabilities.js');
  const options = {capabilities:createMobileCapabilities('harmonyos-basic')};
  const portable = readMobileGameSave(buildMobileGameSave({
    chat:saved,revisions:[],session:{header:{id:'script-game',version:2},events:[]},
    card:{path:card.path,payload:payload('script-start-card',raw)},tavernVersion:'2.7.0'
  },options),options);
  assert.equal(portable.manifest.mobileProjection.version,6);
  assert.equal(portable.chat.scriptState.initialCursor,1);
  assert.equal(portable.chat.mobileScriptSnapshot.text,text);
  assert.deepEqual(portable.chat.guides,saved.guides);

  const detached={requestId:'script-unbind-after-opening',kind:'resource.scriptChange',target:{version:imported.targetVersion},
    payload:{action:'unbind',cardPath:card.path,expectedPath:imported.result.scriptPath}};
  await host.rpc('submitMobileResourceEdit',{request:detached});
  await assert.rejects(host.rpc('startChat',{path:card.path,openingId:'primary',mode:'script',mobileOpening:input}),/绑定可用剧本/);
  const unbound=await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  const replacement=await host.rpc('submitMobileResourceEdit',{request:{requestId:'replacement-script',kind:'resource.scriptChange',
    target:{version:unbound.version},payload:{action:'importAndBind',cardPath:card.path,expectedPath:null,name:'后来.txt',text:'新素材不得进入旧局。'}}});
  const boundState=await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  await host.rpc('submitMobileResourceEdit',{request:{requestId:'rebind-original-script',kind:'resource.scriptChange',
    target:{version:boundState.version},payload:{action:'bind',cardPath:card.path,expectedPath:replacement.result.scriptPath,scriptPath:imported.result.scriptPath}}});
  const current=await host.rpc('getSession',{sessionId:'script-game'});
  assert.equal(current.view.mode,'script');
  assert.equal(current.view.scriptProgress.cursor,1);
  const originalAgain=await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
  await host.rpc('submitMobileResourceEdit',{request:{requestId:'rebind-replacement-script',kind:'resource.scriptChange',
    target:{version:originalAgain.version},payload:{action:'bind',cardPath:card.path,expectedPath:imported.result.scriptPath,scriptPath:replacement.result.scriptPath}}});
  await host.dispose();
  const reopened=await createPluginHost({withTools:true,config:{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true},
    hostServices:{sessions:{get:id=>id==='script-game'?phoneScriptSession:undefined,flush:async()=>{}}}});
  try {
    const restored=await reopened.rpc('getSession',{sessionId:'script-game'});
    assert.equal(restored.view.chatId,started.view.chatId);
    assert.equal(restored.view.mode,'script');
    assert.equal(restored.view.scriptProgress.cursor,1);
    assert.equal(restored.view.mobileOpeningState,true);
    assert.deepEqual((await reopened.rpc('getMobileOpeningState',{sessionId:'script-game'})).openingState,
      {rows:[{path:['patrol','stage'],value:'2',truncated:false}],truncated:false});
    const readTool=reopened.registeredTools.get('tavern_read_script');
    const read=await readTool.execute({offset:2,limit:1},{agent:{session:phoneScriptSession}});
    assert.equal(read.found,true);
    assert.match(read.chunks[0].text,/下{4}/);
    assert.doesNotMatch(read.chunks[0].text,/新素材/);
  } finally { await reopened.dispose(); }
`, undefined, {}, `{mobileCapabilities:'harmonyos-basic',fakeSessionPatch:true}`,
    `{hostServices:{sessions:{get:id=>id==='script-game'?phoneScriptSession:undefined,flush:async()=>{}}}}`,
    `const phoneScriptSession=(()=>{const events=[];return {id:'script-game',header:{},snapshotEvents:()=>events.slice(),append:(type,data)=>{const event={seq:events.length,type,data};events.push(event);return event}}})();`));

test('desktop import rejects phone-only pinned scripts before creating resources', () => profile(`
  const { buildGameSave } = await import('./tavern-plugin/lib/domain/game-save.js');
  const { readZipEntries, writeZipEntries } = await import('./tavern-plugin/lib/domain/zip-entries.js');
  const save=buildGameSave({
    chat:{id:'source-chat',sessionId:'source-session',cardPath:'cards/source.json',mode:'script',messages:[]},
    revisions:[],session:{header:{id:'source-session',version:3},events:[]},tavernVersion:'2.7.0'
  });
  const files=readZipEntries(save);
  const manifest=JSON.parse(files.get('manifest.json'));
  manifest.mobileProjection={version:6,warnings:[]};
  files.set('manifest.json',Buffer.from(JSON.stringify(manifest)));
  const bytes=writeZipEntries([...files].map(([path,content])=>({path,content})));
  await assert.rejects(host.rpc('importGameSave',{fileB64:Buffer.from(bytes).toString('base64')}),/支持手机投影 v6 的鸿蒙版/);
  assert.equal((await host.rpc('listCards')).cards.length,0);
`, {}));

test('phone previews and durably imports static dshcard as a new playable card without overwriting', () => profile(`
 const {writeZipEntries}=await import('./tavern-plugin/lib/domain/zip-entries.js');
 const original=(await host.rpc('importCard',{payload:payload('card-package',{name:'原卡',first_mes:'原局。'})})).card;
 const raw={spec:'chara_card_v3',spec_version:'3.0',data:{
  name:'档案角色',first_mes:'档案开场。',
  character_book:{entries:[{id:1,keys:['灯'],content:'静态 灯。',enabled:true}]}
 }};
 const archiveB64=Buffer.from(writeZipEntries([{path:'dsh.json',content:JSON.stringify({
  format:'dshcard',formatVersion:1,card:{version:'1.0'},plugins:[],packs:[]
 })},{path:'card.json',content:JSON.stringify(raw)}])).toString('base64');
 const body={name:'card-package.dshcard',archiveB64};
 const {preview}=await host.rpc('previewMobileCardArchive',body);
 assert.equal(preview.name,'档案角色');assert.equal(preview.hasWorldBook,true);
 assert.equal((await host.rpc('listCards')).cards.length,1);
 const request={requestId:'archive-import',kind:'resource.cardArchiveImport',target:{version:preview.version},
  payload:{ticket:preview.ticket,digest:preview.digest}};
 await assert.rejects(host.rpc('submitMobileResourceEdit',{request:{...request,requestId:'tampered-digest',
  payload:{...request.payload,digest:'0'.repeat(64)}}}),/归档预览已变化/);
 await assert.rejects(host.rpc('submitMobileResourceEdit',{request:{...request,requestId:'no-preview',
  payload:{...request.payload,ticket:'11111111-1111-4111-8111-111111111111'}}}),/归档预览已变化/);

 assert.equal((await host.rpc('listCards')).cards.length,1);
 const saved=await host.rpc('submitMobileResourceEdit',{request});
 assert.equal(saved.status,'completed');assert.notEqual(saved.result.path,original.path);
 assert.deepEqual(await host.rpc('submitMobileResourceEdit',{request}),saved);
 assert.deepEqual(await host.rpc('queryMobileResourceEdit',{requestId:'archive-import'}),saved);
 assert.equal((await host.rpc('listCards')).cards.length,2);
 assert.deepEqual(JSON.parse(await readFile(join(data,'originals',saved.result.path),'utf8')),raw);
 const journal=JSON.parse(await readFile(join(data,'mobile-resource-commands/resources.json'),'utf8'));
 assert.deepEqual(journal.plans['archive-import'].request.payload,{ticket:preview.ticket,digest:preview.digest});
 assert.ok(!JSON.stringify(journal).includes(archiveB64));

 const library=(await host.rpc('getCard',{path:original.path})).card;assert.equal(library.name,'原卡');
 const started=await host.rpc('startChat',{path:saved.result.path,mode:'story'});
 assert.equal(started.view.mode,'story');
 await assert.rejects(host.rpc('importCardUpload',{name:body.name,uploadId:'unexpected'}),/harmonyos-basic/);
 await host.dispose();
 const restarted=await createPluginHost({config:{mobileCapabilities:'harmonyos-basic'}});
 try {
  const {runtimeGeneration:oldGeneration,...expected}=saved;
  const {runtimeGeneration,...receipt}=await restarted.rpc('queryMobileResourceEdit',{requestId:'archive-import'});
  assert.notEqual(runtimeGeneration,oldGeneration);
  assert.deepEqual(receipt,expected);
  assert.deepEqual(await restarted.rpc('submitMobileResourceEdit',{request}),{...expected,runtimeGeneration});
  assert.equal((await restarted.rpc('listCards')).cards.length,2);
 } finally { await restarted.dispose(); }

`));

test('real static card export is download-only, authenticated and reimportable without the live external binding', () => profile(`
 const { Writable, Readable } = await import('node:stream');
 const raw={spec:'chara_card_v3',spec_version:'3.0',data:{
  name:'封装测试',first_mes:'档案开场。',
  extensions:{dsh_tavern:{openingSetup:{version:2,fields:[{key:'place',type:'text',label:'地点'}],message:'去{place}。'}}},
  character_book:{entries:[{id:1,keys:['灯'],content:'内嵌静态记录',enabled:true}]}
 }};
 const card=(await host.rpc('importCard',{payload:payload('archive-source',raw)})).card;
 const external=(await host.rpc('importWorldBook',{payload:payload('bound-external',{entries:{0:{uid:0,key:['灯'],content:'独立绑定不应进包'}}})})).worldBook;
 await host.rpc('bindWorldBook',{cardPath:card.path,source:{kind:'standalone',path:external.path}});
 const readWorking=()=>readFile(join(data,'resources',card.path),'utf8');
 const before=await readWorking();
 const {transfer}=await host.rpc('prepareMobileCardArchiveExport',{path:card.path});
 assert.equal(transfer.direction,'download');assert.equal(transfer.filename,'dsh-tavern-card.dshcard');
 assert.ok(transfer.bytes<128*1024);
 host.services.set('connection',{requestRejection:req=>req.headers.cookie==='synthetic-auth'?undefined:401});
 class Response extends Writable {
  _write(chunk,encoding,callback){this.chunks.push(Buffer.from(chunk));callback();}
  writeHead(status,headers){this.status=status;this.headers=headers;this.headersSent=true;}
 }
 async function download(cookie){
  const req=Readable.from([]);
  Object.assign(req,{method:'GET',url:'/api/dsh-tavern/mobile-save/download/'+transfer.ticket,headers:{cookie}});
  const res=new Response();res.chunks=[];
  await host.request(req,res);
  return {status:res.status,headers:res.headers,bytes:Buffer.concat(res.chunks)};
 }
 assert.equal((await download('')).status,401);
 const {status,headers,bytes}=await download('synthetic-auth');
 assert.equal(status,200);assert.equal(headers['X-DSH-SHA256'],transfer.sha256);assert.equal(bytes.length,transfer.bytes);
 const {readMobileCardArchive}=await import('./tavern-plugin/lib/domain/mobile-card-archive.js');
 const archiveB64=bytes.toString('base64'), name=transfer.filename;
 const restored=readMobileCardArchive({name,archiveB64}), out=JSON.parse(restored.payload.text);
 assert.equal(restored.hasOpening,true);assert.equal(out.data.name,raw.data.name);
 assert.deepEqual(out.data.character_book,raw.data.character_book);
 assert.doesNotMatch(restored.payload.text,/独立绑定不应进包/);
 const {preview}=await host.rpc('previewMobileCardArchive',{name,archiveB64});
 const copied=await host.rpc('submitMobileResourceEdit',{request:{requestId:'export-reimport',kind:'resource.cardArchiveImport',
  target:{version:preview.version},payload:{ticket:preview.ticket,digest:preview.digest}}});
 assert.notEqual(copied.result.path,card.path);assert.equal(await readWorking(),before);
 const open=await host.rpc('getCardOpenings',{path:copied.result.path});
 const choice={digest:open.mobileOpening.digest,values:{place:'河口'}};
 const reviewed=await host.rpc('previewMobileOpening',{path:copied.result.path,openingId:'primary',...choice});
 assert.equal(reviewed.result.message,'去河口。');
 const started=await host.rpc('startChat',{path:copied.result.path,openingId:'primary',mode:'story',
  mobileOpening:{...choice,review:reviewed.review}});
 assert.equal(started.view.mode,'story');
 // Refuse an oversized working file without trying to parse its JSON.
 await writeFile(join(data,'resources','cards','too-large.json'),'x'.repeat(2*1024*1024+1));
 await assert.rejects(host.rpc('prepareMobileCardArchiveExport',{path:'cards/too-large.json'}),/工作文件超过 2 MiB/);

 const dynamic=(await host.rpc('importCard',{payload:payload('active',{name:'活动',first_mes:'<% dynamic %>'})})).card;
 await assert.rejects(host.rpc('prepareMobileCardArchiveExport',{path:dynamic.path}),/MOBILE_RESOURCE_CARD_ARCHIVE/);
 await assert.rejects(host.rpc('prepareMobileCardArchiveExport',{path:card.path,destination:'/tmp/elsewhere'}),/MOBILE_CARD_ARCHIVE_ARGUMENTS/);
`));

test('phone crafting checks user-selected card, book and script excerpts before calling a tool-free model', () => profile(`
 const card=(await host.rpc('importCard',{payload:payload('creation-card',{
  name:'守灯人',description:'用作参考的描述',first_mes:'灯已点亮。',system_prompt:'不应送出的系统词'
 })})).card;
 const entries={0:{uid:0,comment:'渡口',content:'河口可通行'},1:{uid:1,content:'故意省略的禁用项',disable:true}};
 const book=(await host.rpc('importWorldBook',{payload:payload('creation-book',{name:'河口',entries})})).worldBook;
 const library=await host.rpc('getMobileScriptLibrary',{cardPath:card.path});
 const scriptText='渡口的灯亮了。'+'雨'.repeat(3050)+'超出摘录的尾部';
 const scriptPath=(await host.rpc('submitMobileResourceEdit',{request:{
  requestId:'creation-import-script',kind:'resource.scriptChange',target:{version:library.version},
  payload:{action:'importAndBind',cardPath:card.path,expectedPath:null,name:'夜巡.MD',text:scriptText}
 }})).result.scriptPath;
 const refs=[{kind:'card',path:card.path},{kind:'worldbook',path:book.path},{kind:'script',path:scriptPath}];
 const materials=join(data,'resources','materials');
 await writeFile(join(materials,'other.json'),'{}');
 await mkdir(join(materials,'nested'));
 await writeFile(join(materials,'nested','ignored.txt'),'不是顶层剧本');
 await symlink(join(data,'resources',scriptPath),join(materials,'link.md'));
 const list=await host.rpc('listMobileCreationReferences');
 assert.deepEqual(list.items.map(({kind,path})=>({kind,path})),refs);
 await assert.rejects(host.rpc('previewMobileCreationReferences',{references:[{kind:'card',path:'cards/../../secret.json'}]}),/库内人物卡/);
 await assert.rejects(host.rpc('previewMobileCreationReferences',{references:[{kind:'script',path:'materials/other.json'}]}),/纯文本剧本/);
 await assert.rejects(host.rpc('previewMobileCreationReferences',{references:[{kind:'script',path:'materials/link.md'}]}),/常规文件/);
 const reviewed=await host.rpc('previewMobileCreationReferences',{references:refs});
 assert.equal(sent.length,0);
 assert.equal(reviewed.items.length,3);
 assert.equal(reviewed.items[2].truncated,true);
 assert.equal(reviewed.items[2].text,scriptText.slice(0,3000));
 assert.doesNotMatch(JSON.stringify(reviewed.items),/不应送出|故意省略/);
 await writeFile(join(data,'resources',book.path),JSON.stringify({name:'河口',entries:{0:{...entries[0],content:'素材变更'}}}));
 await assert.rejects(host.rpc('generateMobileCardDraft',{source:'',instruction:'',referenceTicket:reviewed.ticket}),/摘录已变化/);
 assert.equal(sent.length,0);
 const oldScript=await host.rpc('previewMobileCreationReferences',{references:[refs[2]]});
 await writeFile(join(data,'resources',scriptPath),'改动'+scriptText);
 await assert.rejects(host.rpc('generateMobileCardDraft',{source:'',instruction:'',referenceTicket:oldScript.ticket}),/摘录已变化/);
 await writeFile(join(data,'resources',scriptPath),scriptText+'<% fixture %>');
 await assert.rejects(host.rpc('previewMobileCreationReferences',{references:[refs[2]]}),/静态|动态/);
 await writeFile(join(data,'resources',scriptPath),Buffer.alloc(102401,97));
 await assert.rejects(host.rpc('previewMobileCreationReferences',{references:[refs[2]]}),/100 KB/);
 await writeFile(join(data,'resources',scriptPath),Buffer.from([255]));
 await assert.rejects(host.rpc('previewMobileCreationReferences',{references:[refs[2]]}),/UTF-8/);
 await writeFile(join(data,'resources',scriptPath),scriptText);
 assert.equal(sent.length,0);
 const fresh=await host.rpc('previewMobileCreationReferences',{references:refs});
 const beforeCard=await readFile(join(data,'resources',card.path),'utf8');
 const beforeBook=await readFile(join(data,'resources',book.path),'utf8');
 const args={source:'我提供的片段',instruction:'写一张新卡',referenceTicket:fresh.ticket};
 const generated=await host.rpc('generateMobileCardDraft',args);
 assert.equal(generated.draft.name,'新卡草案');
 assert.equal(sent.length,1);
 assert.deepEqual(sent[0],{source:args.source,instruction:args.instruction,references:fresh.items.map(({kind,label,text})=>({kind,label,text}))});
 assert.doesNotMatch(JSON.stringify(sent[0]),/不应送出|故意省略|超出摘录的尾部|cards\\/|materials\\//);
 await assert.rejects(host.rpc('generateMobileCardDraft',args),/已过期或已使用/);
 assert.equal(sent.length,1);
 assert.equal((await host.rpc('listCards')).cards.length,1);
 assert.equal(await readFile(join(data,'resources',card.path),'utf8'),beforeCard);
 assert.equal(await readFile(join(data,'resources',book.path),'utf8'),beforeBook);
 assert.equal(await readFile(join(data,'resources',scriptPath),'utf8'),scriptText);
`, undefined, {}, `{
 mobileCapabilities:'harmonyos-basic',agentDefaultModel:{currentSelection:()=>({provider:'synthetic',model:'craft'})},
 llm:{prepareCall:async config=>({config,stream:async function* (options){
  assert.equal(options.tools,undefined);
  sent.push(JSON.parse(options.messages[0].content[0].text));
  yield {type:'text-delta',text:'{"name":"新卡草案","description":"参考后写成","first_mes":"开场。"}'};
  yield {type:'finish',reason:{kind:'stop'}};
 }})}
}`, null,'const sent=[];'));

test('real mobile RPC binds reviewed worldbooks to the working bytes and original receipt', () => profile(`
  const book = payload('review-book',{name:'审阅测试',entries:{0:{uid:0,key:['旧'],content:'原文',constant:true,disable:false}}});
  const imported = (await host.rpc('importWorldBook',{payload:book})).worldBook;
  const source = {kind:'standalone',path:imported.path};
  const before = await host.rpc('getMobileWorldbookVersion',{source,editor:true});
  const update = {operations:[{op:'update',ref:'entry:0',patch:{primaryKeys:['新']}}]};
  const preview = await host.rpc('previewMobileWorldbookEdit',{source,expectedDigest:before.digest,update});
  assert.equal(preview.changes.entries[0].fields.find(field=>field.field==='key').before.value[0],'旧');
  assert.equal(preview.changes.entries[0].fields.find(field=>field.field==='key').after.value[0],'新');
  const request = {requestId:'book-review-stale',sessionId:'resources',kind:'resource.worldbookSave',
    target:{version:preview.version},payload:{mode:'original',source,expectedDigest:preview.digest,update,reviewTicket:preview.reviewTicket}};
  const working = join(data,'resources',imported.path);
  const bytes = await readFile(working,'utf8');
  // Rewrite equal semantic JSON bytes, so only the final working-byte CAS detects the change.
  await writeFile(working,bytes+'\\n');
  await assert.rejects(host.rpc('submitMobileResourceEdit',{request}),/资源原件已变化|MOBILE_RESOURCE_STALE/);
  assert.equal(await readFile(working,'utf8'),bytes+'\\n');
  const fresh = await host.rpc('previewMobileWorldbookEdit',{source,expectedDigest:before.digest,update});
  const next = {...request,requestId:'book-review-ok',target:{version:fresh.version},
    payload:{...request.payload,reviewTicket:fresh.reviewTicket}};
  const receipt = await host.rpc('submitMobileResourceEdit',{request:next});
  assert.equal(receipt.status,'completed');
  assert.equal((await host.rpc('queryMobileResourceEdit',{sessionId:'resources',requestId:next.requestId})).status,'completed');
  assert.equal((await host.rpc('submitMobileResourceEdit',{request:next})).status,'completed');
  assert.deepEqual((await host.rpc('getWorldBook',{source})).view.entries[0].primaryKeys,['新']);
  assert.equal(await readFile(join(data,'originals',imported.path),'utf8'),book.text);
`))
