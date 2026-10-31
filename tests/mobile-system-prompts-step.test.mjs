import test from 'node:test'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire,registerHooks } from 'node:module'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { installMobilePromptStepScope } from '../tavern-plugin/lib/domain/mobile-system-prompts.js'

test('pinned原生preStep的真实assemble在先，规划/请求/重试共享旧快照，下步新快照并释放',async()=>{
 const require=createRequire(process.env.DSH_BOOT_MODULE)
 assert.equal(require('@deepseek-ai/dsh-agent-loop/package.json').version,'0.1.5-rc.2')
 const hook=registerHooks({resolve(specifier,context,next){try{return next(specifier,context)}catch(e){if(specifier.startsWith('@deepseek-ai/')||specifier==='zod')return {url:pathToFileURL(require.resolve(specifier)).href,shortCircuit:true};throw e}}})
 try{
  // Expose the pinned private class in memory, without changing any SDK file or method.
  const code=await readFile(require.resolve('@deepseek-ai/dsh-agent-loop'),'utf8')
  const {ReactLoopAgent}=await import('data:text/javascript;base64,'+Buffer.from(code+'\nexport {ReactLoopAgent};').toString('base64'))
  const {Context}=await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')).href)
  const {SystemPrompt}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-system-prompt')).href)
  const ctx=new Context();new SystemPrompt(ctx,{})
  const storage=new AsyncLocalStorage(),seen=[];let document={version:'old'}
  ctx.systemPrompt.variable('probe',()=>{seen.push(['assemble',storage.getStore()?.promptDocument?.version]);document={version:'new'};return 'test'})
  const a=Object.create(ReactLoopAgent.prototype)
  a.phase={kind:'running',turn:1,step:0,abort:new AbortController()};a.inbox={claim:()=>[]};a.loopCtx=ctx
  a.runtimeContext={project:()=>undefined};a.dispatch={waterfall:async(_name,payload,next)=>{
   return ctx.waterfall('agent/pre-step',{...payload,agent:a},async()=>{seen.push(['planning',storage.getStore()?.promptDocument?.version]);return {kind:'enter',messages:[]}})
  }}
  a.step=async()=>{for(const name of ['request','retry'])seen.push([name,storage.getStore()?.promptDocument?.version]);return 'ok'}
  const before=a.step,dispose=installMobilePromptStepScope(ctx,storage,()=>structuredClone(document))
  try{
   await a.preStep('next-turn',{turn:1,step:1});a.phase.step=1;assert.equal(await a.step({}),'ok')
   assert.deepEqual(seen,[['assemble','old'],['planning','old'],['request','old'],['retry','old']])
   seen.length=0;await a.preStep('next-step',{turn:1,step:2});a.phase.step=2;await a.step({})
   assert.ok(seen.every(row=>row[1]==='new'));assert.equal(storage.getStore(),undefined);assert.equal(a.step,before)
   await a.preStep('next-step',{turn:1,step:3});a.phase.abort.abort();assert.equal(a.step,before)
   a.phase.abort=new AbortController();ctx.systemPrompt.variable('throw_probe',()=>{throw Error('assembly interrupted')})
   await assert.rejects(a.preStep('next-step',{turn:1,step:3}),/assembly interrupted/);assert.equal(a.step,before)
  }finally{dispose();assert.equal(a.step,before);await ctx.fiber.dispose()}
 }finally{hook.deregister()}
})
