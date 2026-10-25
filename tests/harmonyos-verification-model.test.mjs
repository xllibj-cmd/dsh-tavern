import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, cp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'

const sidecar=new URL('../harmonyos/host/payload/verification-model.mjs',import.meta.url)
async function probe(t,body,{homeSuffix='reliability-verification-v1/dsh-home-harmony-v2',cwd='home'}={}) {
 assert.ok(process.env.DSH_BOOT_MODULE,'Use the pinned DSH_BOOT_MODULE; these native model tests must not skip')
 const root=await realpath(await mkdtemp(join(tmpdir(),'verification-model-')))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const home=join(root,homeSuffix),profile=join(home,'profiles/harmony-tavern')
 await mkdir(profile,{recursive:true})
 await cp(sidecar,join(profile,'verification-model.mjs'))
 const script=`
 import assert from 'node:assert/strict';
 import {createRequire,registerHooks} from 'node:module';
 import {pathToFileURL} from 'node:url';
 const require=createRequire(pathToFileURL(process.env.DSH_BOOT_MODULE));
 assert.equal(require('@deepseek-ai/dsh-llm/package.json').version,'0.1.5-rc.2');
 const llmURL=pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href;
 registerHooks({resolve(specifier,context,next){
  if(specifier==='@deepseek-ai/dsh-llm')return {url:llmURL,shortCircuit:true};
  return next(specifier,context);
 }});
 const {Context}=await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href);
 const {LlmRuntime,LlmAdapter}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href);
 const plugin=await import(pathToFileURL(${JSON.stringify(join(profile,'verification-model.mjs'))}).href);
 const ctx=new Context(),llm=new LlmRuntime(ctx),logs=[];
 let registered;
 const register=llm.registerAdapter.bind(llm);
 const host={llm:{registerAdapter(providers,adapter){registered=adapter;return register(providers,adapter)}},
  logger:{info:line=>logs.push(line)},effect:(...args)=>ctx.effect(...args)};
 try { ${body} } finally {await ctx.fiber.dispose()}
 `
 let workDir=cwd==='home'?home:root
 if(cwd==='host'){workDir=join(dirname(home),'host-123');await mkdir(workDir)}
 const env={...process.env,DSH_HOME:home};delete env.DSH_HOST_ROOT
 const result=spawnSync(process.execPath,['--input-type=module','-e',script],{
  cwd:workDir,env,encoding:'utf8',timeout:15000
 })
 assert.ifError(result.error)
 assert.equal(result.status,0,result.stdout+result.stderr)
 return {root,home,profile}
}

test('pinned adapter emits only fixed text through the real LlmRuntime and logs numeric counters only',async t=>{
 await probe(t,`
  plugin.apply(host,{debug:true});
  assert.ok(registered instanceof LlmAdapter);
  const models=await registered.listModels('harmony-verification');
  assert.deepEqual(models.map(m=>m.id),['normal','fail-after-token','slow']);
  const chunks=[];
  for await(const chunk of llm.stream({provider:'harmony-verification',model:'normal',messages:[{role:'user',content:[{type:'text',text:'SECRET_INPUT_DO_NOT_LOG'}]}],signal:new AbortController().signal}))chunks.push(chunk);
  assert.equal(chunks.filter(c=>c.type==='text-delta').map(c=>c.text).join(''),'隔离验收。固定正文。流程完成。');
  assert.equal(chunks.at(-1).type,'finish');assert.equal(chunks.at(-1).reason.kind,'stop');
  assert.ok(logs.length>0);
  for(const line of logs){const row=JSON.parse(line);assert.deepEqual(Object.keys(row).sort(),['aborted','active','chunks','completed','failed','requests']);assert.ok(Object.values(row).every(Number.isSafeInteger));}
  assert.ok(!logs.join('').includes('SECRET_INPUT_DO_NOT_LOG'));
 `)
})

test('first-token failure is fixed, sanitized, and never emits successful completion',async t=>{
 await probe(t,`
  plugin.apply(host,{debug:true});
  const chunks=[];
  for await(const chunk of llm.stream({provider:'harmony-verification',model:'fail-after-token',messages:[],signal:new AbortController().signal}))chunks.push(chunk);
  assert.deepEqual(chunks.filter(c=>c.type==='text-delta').map(c=>c.text),['隔离验收。']);
  assert.equal(chunks.at(-1).type,'finish');assert.equal(chunks.at(-1).reason.kind,'error');
  const last=JSON.parse(logs.at(-1));assert.equal(last.failed,1);assert.equal(last.completed,0);assert.equal(last.active,0);
 `)
})

test('slow stream waits with abortable delay and logs no sensitive abort reason',async t=>{
 await probe(t,`
  plugin.apply(host,{debug:true});
  const controller=new AbortController(),iterator=registered.stream({provider:'harmony-verification',model:'slow',signal:controller.signal});
  assert.equal((await iterator.next()).value.type,'block-start');
  const started=performance.now(),pending=iterator.next();
  setTimeout(()=>controller.abort(new Error('SECRET_ABORT_REASON')),20);
  await assert.rejects(pending,e=>e.name==='AbortError'&&e.message==='VERIFICATION_ABORTED');
  assert.ok(performance.now()-started<500,'abort must not wait for the fixed 5000ms delay');
  const last=JSON.parse(logs.at(-1));assert.equal(last.aborted,1);assert.equal(last.active,0);assert.equal(last.chunks,0);
  assert.ok(!logs.join('').includes('SECRET_ABORT_REASON'));
 `)
})

test('slow mode really delays tokens; disposal aborts active work and unregisters only its own provider',async t=>{
 await probe(t,`
  plugin.apply(host,{debug:true});
  const iterator=registered.stream({provider:'harmony-verification',model:'slow',signal:new AbortController().signal});
  await iterator.next();
  const started=performance.now(),token=await iterator.next();
  assert.equal(token.value.type,'text-delta');assert.ok(performance.now()-started>=4900,'slow fixture must wait about 5000ms before its first token');
  const stopped=performance.now(),pending=iterator.next();await ctx.fiber.dispose();
  await assert.rejects(pending,e=>e.name==='AbortError');
  assert.ok(performance.now()-stopped<500,'disposal must abort the next delay promptly');
  assert.equal(JSON.parse(logs.at(-1)).active,0);
  assert.equal(llm.listProviders().length,0);
 `)
})

for(const config of [{},{debug:false},{debug:true,url:'https://not-used.invalid'},{debug:true,path:'/not-used'},{debug:true,command:'not-used'}])test(`rejects non-fixed DEBUG configuration ${JSON.stringify(Object.keys(config))} before registration`,async t=>{
 await probe(t,`
  assert.throws(()=>plugin.apply(host,${JSON.stringify(config)}),e=>e.code==='VERIFICATION_DEBUG_REQUIRED');
  assert.equal(registered,undefined);assert.deepEqual(logs,[]);
 `)
})

for(const homeSuffix of ['dsh-home-harmony-v2','reliability-verification-v1-other/dsh-home-harmony-v2','reliability-verification-v1/normal-home'])test(`rejects non-fixed isolated home ${homeSuffix}`,async t=>{
 await probe(t,`
  assert.throws(()=>plugin.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  assert.equal(registered,undefined);assert.deepEqual(logs,[]);
 `,{homeSuffix})
})

test('rejects cwd outside the fixed namespace without changing cwd or writing a home',async t=>{
 await probe(t,`
  const before=process.cwd();
  assert.throws(()=>plugin.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  assert.equal(process.cwd(),before);assert.equal(registered,undefined);assert.deepEqual(logs,[]);
 `,{cwd:'outside'})
})

test('realpath checks reject a symlink home even if its lexical basename looks correct',async t=>{
 await probe(t,`
  const {mkdir,symlink}=await import('node:fs/promises');const {dirname,join}=await import('node:path');
  const realHome=process.env.DSH_HOME,aliasRoot=join(dirname(dirname(realHome)),'alias');
  await mkdir(aliasRoot);const aliasNamespace=join(aliasRoot,'reliability-verification-v1');
  await symlink(dirname(realHome),aliasNamespace);
  process.env.DSH_HOME=join(aliasNamespace,'dsh-home-harmony-v2');
  assert.throws(()=>plugin.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  assert.equal(registered,undefined);assert.deepEqual(logs,[]);
 `)
})

test('only the three fixed models exist and the adapter does not inspect message content',async t=>{
 await probe(t,`
  plugin.apply(host,{debug:true});
  await assert.rejects(registered.resolveModel('harmony-verification','arbitrary-url'),e=>e.code==='VERIFICATION_MODEL_NOT_ALLOWED');
  await assert.rejects(registered.resolveModel('another-provider','normal'),e=>e.code==='VERIFICATION_MODEL_NOT_ALLOWED');
  const chunks=[];
  for await(const chunk of registered.stream({provider:'harmony-verification',model:'normal',get messages(){throw Error('must not inspect input')},signal:new AbortController().signal}))chunks.push(chunk);
  assert.equal(chunks.at(-1).reason.kind,'stop');
  assert.deepEqual(Object.keys(plugin).sort(),['apply','inject']);
 `)
})

test('pinned profile loader accepts the local managed insert and boots the sidecar without a new RPC',async t=>{
 await probe(t,`
  const {mkdir,writeFile}=await import('node:fs/promises');const {join}=await import('node:path');
  const appBoot=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
  const profile=join(process.env.DSH_HOME,'profiles','harmony-tavern');
  appBoot.initProfile(profile,[],'startup');
  const rootConfig=join(profile,'cordis.yml');await writeFile(rootConfig,'[]\\n');
  await writeFile(join(profile,'cordis.patch.yml'),'- insert:\\n    - id: llm\\n      name: '+pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href+'\\n    - id: verification-model\\n      name: ./verification-model.mjs\\n      config:\\n        debug: true\\n');
  const loaded=appBoot.loadProfileDirectory('dsh',profile,require.resolve('@deepseek-ai/dsh/package.json'));
  assert.equal(loaded.patchReload,'startup');assert.equal(loaded.patches.length,1);
  const booted=await appBoot.boot('verification-profile',rootConfig,structuredClone(loaded.patches));
  try {
   assert.ok(booted.llm.listProviders().some(p=>p.id==='harmony-verification'));
   const chunks=[];
   for await(const chunk of booted.llm.stream({provider:'harmony-verification',model:'normal',messages:[],signal:new AbortController().signal}))chunks.push(chunk);
   assert.equal(chunks.at(-1).reason.kind,'stop');
  } finally {await booted.fiber.dispose()}
 `)
})

test('missing home and module copies outside the managed profile are rejected',async t=>{
 await probe(t,`
  const home=process.env.DSH_HOME;delete process.env.DSH_HOME;
  assert.throws(()=>plugin.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  process.env.DSH_HOME=home;
  const {copyFile}=await import('node:fs/promises');const {join}=await import('node:path');
  const outside=join(home,'verification-model.mjs');
  await copyFile(join(home,'profiles','harmony-tavern','verification-model.mjs'),outside);
  const wrongLocation=await import(pathToFileURL(outside).href);
  assert.throws(()=>wrongLocation.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  assert.equal(registered,undefined);assert.deepEqual(logs,[]);
 `)
})

test('namespace is revalidated after registration rather than trusting stale initialization',async t=>{
 await probe(t,`
  plugin.apply(host,{debug:true});
  const {dirname,join}=await import('node:path');
  process.env.DSH_HOST_ROOT=join(dirname(process.env.DSH_HOME),'host-invalid');
  await assert.rejects(registered.resolveModel('harmony-verification','normal'),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  assert.ok(logs.every(line=>Object.values(JSON.parse(line)).every(Number.isSafeInteger)));
 `)
})

test('approved host-N cwd is accepted but sibling normal cwd is not',async t=>{
 await probe(t,`
  assert.ok(process.cwd().endsWith('/host-123'));
  plugin.apply(host,{debug:true});
  assert.ok(registered instanceof LlmAdapter);
  const controller=new AbortController();controller.abort(new Error('PRIVATE_REASON'));
  await assert.rejects(registered.resolveModel('harmony-verification','normal',controller.signal),e=>e.name==='AbortError'&&e.message==='VERIFICATION_ABORTED');
  assert.ok(!logs.join('').includes('PRIVATE_REASON'));
 `,{cwd:'host'})
})

test('native-style canonical HOST_ROOT permits unrelated OS cwd without changing it',async t=>{
 await probe(t,`
  const {mkdir}=await import('node:fs/promises');const {dirname,join}=await import('node:path');
  const nativeRoot=join(dirname(process.env.DSH_HOME),'host-987');await mkdir(nativeRoot);
  process.env.DSH_HOST_ROOT=nativeRoot;
  const before=process.cwd();
  plugin.apply(host,{debug:true});
  const chunks=[];
  for await(const chunk of llm.stream({provider:'harmony-verification',model:'normal',messages:[],signal:new AbortController().signal}))chunks.push(chunk);
  assert.equal(chunks.at(-1).reason.kind,'stop');
  assert.equal(process.cwd(),before);
 `,{cwd:'outside'})
})

for(const scenario of ['empty','relative','noncanonical','trailing-slash','wrong-parent','lookalike-namespace','wrong-name','symlink','file','missing','home'])test(`invalid native HOST_ROOT ${scenario} rejects rather than falling back to approved cwd`,async t=>{
 await probe(t,`
  const {mkdir,writeFile,symlink}=await import('node:fs/promises');const {dirname,join,relative}=await import('node:path');
  const namespace=dirname(process.env.DSH_HOME),good=join(namespace,'host-987');await mkdir(good);
  let bad;
  switch(${JSON.stringify(scenario)}){
   case 'empty':bad='';break;
   case 'relative':bad=relative(process.cwd(),good);break;
   case 'noncanonical':bad=good+'/../host-987';break;
   case 'trailing-slash':bad=good+'/';break;
   case 'wrong-parent':bad=join(dirname(namespace),'host-987');await mkdir(bad);break;
   case 'lookalike-namespace':bad=join(dirname(namespace),'other','reliability-verification-v1','host-987');await mkdir(bad,{recursive:true});break;
   case 'wrong-name':bad=join(namespace,'host-arbitrary');await mkdir(bad);break;
   case 'symlink':bad=join(namespace,'host-988');await symlink(good,bad);break;
   case 'file':bad=join(namespace,'host-989');await writeFile(bad,'');break;
   case 'missing':bad=join(namespace,'host-990');break;
   case 'home':bad=process.env.DSH_HOME;break;
  }
  process.env.DSH_HOST_ROOT=bad;
  const cwd=process.cwd();
  assert.throws(()=>plugin.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  assert.equal(process.cwd(),cwd);assert.equal(registered,undefined);assert.deepEqual(logs,[]);
 `)
})

test('native HOST_ROOT never bypasses DEBUG, fixed home, or managed module checks',async t=>{
 await probe(t,`
  const {mkdir,copyFile}=await import('node:fs/promises');const {dirname,join}=await import('node:path');
  const home=process.env.DSH_HOME,root=join(dirname(home),'host-789');await mkdir(root);process.env.DSH_HOST_ROOT=root;
  assert.throws(()=>plugin.apply(host,{debug:false}),e=>e.code==='VERIFICATION_DEBUG_REQUIRED');
  const wrongHome=join(dirname(home),'normal-home');await mkdir(wrongHome);process.env.DSH_HOME=wrongHome;
  assert.throws(()=>plugin.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  process.env.DSH_HOME=home;
  const wrongModule=join(home,'verification-model.mjs');await copyFile(join(home,'profiles','harmony-tavern','verification-model.mjs'),wrongModule);
  const relocated=await import(pathToFileURL(wrongModule).href);
  assert.throws(()=>relocated.apply(host,{debug:true}),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  assert.equal(registered,undefined);assert.deepEqual(logs,[]);
 `,{cwd:'outside'})
})

test('native HOST_ROOT is revalidated after registration and disappears only into the strict local fallback',async t=>{
 await probe(t,`
  const {mkdir}=await import('node:fs/promises');const {dirname,join}=await import('node:path');
  const root=join(dirname(process.env.DSH_HOME),'host-654');await mkdir(root);process.env.DSH_HOST_ROOT=root;
  plugin.apply(host,{debug:true});
  process.env.DSH_HOST_ROOT='';
  await assert.rejects(registered.resolveModel('harmony-verification','normal'),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
  delete process.env.DSH_HOST_ROOT;
  await assert.rejects(registered.resolveModel('harmony-verification','normal'),e=>e.code==='VERIFICATION_ISOLATION_REQUIRED');
 `,{cwd:'outside'})
})

test('native-style boot loads the fixed sidecar from iso home cordis.patch.yml with unrelated OS cwd',async t=>{
 await probe(t,`
  const {mkdir,writeFile}=await import('node:fs/promises');const {dirname,join}=await import('node:path');
  const home=process.env.DSH_HOME,nativeRoot=join(dirname(home),'host-432');await mkdir(nativeRoot);process.env.DSH_HOST_ROOT=nativeRoot;
  const appBoot=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')).href);
  const profile=join(home,'profiles','harmony-tavern');appBoot.initProfile(profile,[],'startup');
  const rootConfig=join(profile,'cordis.yml');await writeFile(rootConfig,'[]\\n');
  await writeFile(join(profile,'cordis.patch.yml'),'- insert:\\n    - id: llm\\n      name: '+pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href+'\\n');
  const homePatch=join(home,'cordis.patch.yml');
  await writeFile(homePatch,'- insert:\\n    - id: verification-model\\n      name: ./profiles/harmony-tavern/verification-model.mjs\\n      config:\\n        debug: true\\n');
  const loaded=appBoot.loadProfileDirectory('dsh',profile,require.resolve('@deepseek-ai/dsh/package.json'));
  const patches=appBoot.loadOptionalPatches('dsh',homePatch);
  assert.equal(patches[0].insert[0].name,pathToFileURL(join(profile,'verification-model.mjs')).href);
  const cwd=process.cwd();
  const booted=await appBoot.boot('verification-home-patch',rootConfig,structuredClone([...loaded.patches,...patches]));
  try {
   assert.ok(booted.llm.listProviders().some(p=>p.id==='harmony-verification'));
   for(const model of ['normal','fail-after-token','slow']){
    const selection=await booted.llm.resolveCallConfig({provider:'harmony-verification',model});
    assert.equal(selection.provider,'harmony-verification');assert.equal(selection.model,model);
   }
   const chunks=[];
   for await(const chunk of booted.llm.stream({provider:'harmony-verification',model:'normal',messages:[],signal:new AbortController().signal}))chunks.push(chunk);
   assert.equal(chunks.at(-1).reason.kind,'stop');assert.equal(process.cwd(),cwd);
  } finally {await booted.fiber.dispose()}
 `,{cwd:'outside'})
})
