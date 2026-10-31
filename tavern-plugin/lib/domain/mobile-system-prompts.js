import { createHash } from 'node:crypto'
import { SYSTEM_PROMPT_DEFINITIONS, SYSTEM_PROMPT_NAMES, prompt } from '../prompt-catalog.js'
import { applyTavernSettingsPatch, presentTavernSettings } from './tavern-settings.js'
export const MOBILE_SYSTEM_PROMPTS_MAX_BYTES = 1024 * 1024
const fail=code=>{throw Object.assign(new Error(code),{code})}
function keys(value,names){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!names.includes(k)))fail('MOBILE_SYSTEM_PROMPTS_INVALID')}
function id(value){if(typeof value!=='string'||! /^[a-zA-Z0-9_-]{1,128}$/.test(value))fail('MOBILE_SYSTEM_PROMPTS_INVALID');return value}
const entry=(doc,id)=>Object.hasOwn(doc?.mobileSystemPromptOperations||{},id)?doc.mobileSystemPromptOperations[id]:undefined
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const runnable=new Set(['system-append','story','candidate-story','story-compaction','posture-settlement'])
/** Only this document's updater owns both the mutation and its durable receipt. */
export function createMobileSystemPrompts({read,update,onDocument=()=>{}}){
 const defaults=Object.fromEntries(SYSTEM_PROMPT_NAMES.map(n=>[n,prompt(n)]))
 function view(doc){
  const settings=presentTavernSettings(doc,defaults),byName=Object.fromEntries(settings.systemPrompts.map(p=>[p.name,p]))
  const prompts=SYSTEM_PROMPT_DEFINITIONS.map(d=>({...d,...byName[d.name],mobileEffective:runnable.has(d.name),mobileScope:runnable.has(d.name)?'后续普通游玩调用':'当前手机能力未启用，仅保存文本'}))
  return {spec:'dsh-tavern.system-prompts',version:hash({defaults,prompts:prompts.map(p=>[p.name,p.text]),enabled:settings.systemAppendEnabled}),systemAppendEnabled:settings.systemAppendEnabled===true,prompts}
 }
 function patch(request){
  keys(request,['requestId','expectedVersion','kind','payload']);id(request.requestId)
  if(typeof request.expectedVersion!=='string'||! /^[a-f0-9]{64}$/.test(request.expectedVersion))fail('MOBILE_SYSTEM_PROMPTS_INVALID')
  const p=request.payload
  switch(request.kind){
   case 'save':keys(p,['name','text']);if(!SYSTEM_PROMPT_NAMES.includes(p.name)||typeof p.text!=='string')fail('MOBILE_SYSTEM_PROMPTS_INVALID');return {systemPrompts:{[p.name]:p.text}}
   case 'resetOne':keys(p,['name']);if(!SYSTEM_PROMPT_NAMES.includes(p.name))fail('MOBILE_SYSTEM_PROMPTS_INVALID');return {resetSystemPrompts:[p.name]}
   case 'resetAll':keys(p,[]);return {resetSystemPrompts:SYSTEM_PROMPT_NAMES}
   case 'setAppendEnabled':keys(p,['enabled']);if(typeof p.enabled!=='boolean')fail('MOBILE_SYSTEM_PROMPTS_INVALID');return {systemAppendEnabled:p.enabled}
   case 'import':{
    keys(p,['payload']);keys(p.payload,['kind','name','type','text']);if(p.payload.kind!==undefined&&p.payload.kind!=='text')fail('MOBILE_SYSTEM_PROMPTS_INVALID');if(typeof p.payload.text!=='string')fail('MOBILE_SYSTEM_PROMPTS_INVALID')
    if(Buffer.byteLength(p.payload.text)>MOBILE_SYSTEM_PROMPTS_MAX_BYTES)fail('MOBILE_SYSTEM_PROMPTS_LIMIT')
    let document;try{document=JSON.parse(p.payload.text)}catch{fail('MOBILE_SYSTEM_PROMPTS_INVALID')}
    keys(document,['spec','version','prompts']);if(document.spec!=='dsh-tavern.system-prompts'||document.version!==1)fail('MOBILE_SYSTEM_PROMPTS_INVALID')
    keys(document.prompts,SYSTEM_PROMPT_NAMES)
    const values={};for(const n of SYSTEM_PROMPT_NAMES){if(n==='system-append'&&document.prompts[n]===undefined)continue;if(typeof document.prompts[n]!=='string')fail('MOBILE_SYSTEM_PROMPTS_INVALID');values[n]=document.prompts[n]}
    return {systemPrompts:values}
   }
   default:fail('MOBILE_SYSTEM_PROMPTS_INVALID')
  }
 }
 function result(doc,requestId){return {operation:entry(doc,requestId)?.operation||null,view:view(doc)}}
 return {
  async get(args){keys(args,[]);const doc=await read();onDocument(doc);return {view:view(doc)}},
  async query(args){keys(args,['requestId']);id(args.requestId);const doc=await read();onDocument(doc);return result(doc,args.requestId)},
  async submit(args){
   keys(args,['request']);const request=args.request
   keys(request,['requestId','expectedVersion','kind','payload']);id(request.requestId)
   if(typeof request.expectedVersion!=='string'||! /^[a-f0-9]{64}$/.test(request.expectedVersion))fail('MOBILE_SYSTEM_PROMPTS_INVALID')
   const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value
   const digest=hash(canonical(request))
   const prior=await read(),old=entry(prior,request.requestId)
   if(old){if(old.digest!==digest)fail('MOBILE_SYSTEM_PROMPTS_ID_REUSED');onDocument(prior);return result(prior,request.requestId)}
   const doc=await update(current=>{
    const previous=entry(current,request.requestId)
    if(previous){if(previous.digest!==digest)fail('MOBILE_SYSTEM_PROMPTS_ID_REUSED');return current}
    const conflict=view(current).version!==request.expectedVersion
    let next={...current},errorCode=conflict?'MOBILE_SYSTEM_PROMPTS_VERSION_CONFLICT':null
    if(!conflict){try{next=applyTavernSettingsPatch(current,patch(request))}catch(error){errorCode= /^MOBILE_SYSTEM_PROMPTS_[A-Z_]+$/.test(error.code||'')?error.code:'MOBILE_SYSTEM_PROMPTS_INVALID'}}
    next.mobileSystemPromptOperations={...current?.mobileSystemPromptOperations,[request.requestId]:{digest,operation:{requestId:request.requestId,status:errorCode?'failed':'completed',...(errorCode?{errorCode}:{})}}}
    return next
   });onDocument(doc);return result(doc,request.requestId)
  },
  async export(args){keys(args,[]);const current=view(await read());const bytes=Buffer.from(JSON.stringify({spec:current.spec,version:1,prompts:Object.fromEntries(current.prompts.map(p=>[p.name,p.text]))},null,2)+'\n');if(bytes.length>MOBILE_SYSTEM_PROMPTS_MAX_BYTES)fail('MOBILE_SYSTEM_PROMPTS_LIMIT');return {bytes,filename:'dsh-tavern-system-prompts.json'}}
 }
}

/** One immutable prompt document from native assembly through the whole step/retry loop.
 * The adapter owns only per-agent methods; it never changes installed SDK files. */
export function installMobilePromptStepScope(ctx, storage, snapshot) {
 const records=new WeakMap(), wrapped=new Map(), original=ctx.systemPrompt.assemble
 const run=(record,work)=>storage.run(record.scope,work)
 function release(agent){const record=records.get(agent);if(record){record.scope.active=false;delete record.scope.promptDocument;record.signal?.removeEventListener('abort',record.abort);records.delete(agent)};const saved=wrapped.get(agent);if(saved){if(agent.step===saved.step)agent.step=saved.before;wrapped.delete(agent)}}
 function wrap(agent){
  if(wrapped.has(agent)||typeof agent.step!=='function')return
  const before=agent.step
  const step=async function(...args){const record=records.get(this);if(!record)return before.apply(this,args)
   try{return await run(record,()=>before.apply(this,args))}finally{release(this)}}
  agent.step=step;wrapped.set(agent,{before,step})
 }
 const assemble=async function(context={}){
  const agent=context.agent
  if(!agent||agent.phase?.kind!=='running')return original.call(this,context)
  const prior=records.get(agent)
  if(prior&&(storage.getStore()===prior.scope||prior.turn===agent.phase.turn&&prior.step===agent.phase.step))return run(prior,()=>original.call(this,context))
  release(agent)
  const record={turn:agent.phase.turn,step:agent.phase.step+1,scope:{active:true,promptDocument:snapshot()},signal:context.signal}
  record.abort=()=>release(agent);records.set(agent,record);wrap(agent)
  record.signal?.addEventListener('abort',record.abort,{once:true})
  try{return await run(record,()=>original.call(this,context))}catch(error){release(agent);throw error}
 }
 ctx.systemPrompt.assemble=assemble
 const stop=ctx.on('agent/pre-step',async(payload,next)=>{
  const record=records.get(payload.agent)
  if(!record||record.turn!==payload.turn||record.step!==payload.step)return next()
  try{const result=await run(record,next);if(result.kind==='reject')release(payload.agent);return result}catch(error){release(payload.agent);throw error}
 },{prepend:true})
 const status=ctx.on('agent/status',payload=>{if(payload.status!=='running')release(payload.agent)})
 return ()=>{stop();status();if(ctx.systemPrompt.assemble===assemble)ctx.systemPrompt.assemble=original
  for(const [agent,{before,step}]of wrapped){release(agent);if(agent.step===step)agent.step=before}wrapped.clear()}
}
