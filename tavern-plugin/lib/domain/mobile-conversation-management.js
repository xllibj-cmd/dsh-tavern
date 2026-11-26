import { createHash } from 'node:crypto'

const error = code => Object.assign(new Error(code), { code })
const fail = code => { throw error(code) }
const publicRecord = record => ({requestId:record.requestId,kind:record.kind,status:record.status,resultId:record.resultId,...(record.status==='failed'?{error:'MOBILE_CONVERSATION_ABANDONED'}:{})})
const kinds = new Set(['rename','archive','restore'])
const isManagedPlay = chat => (!chat.mode || chat.mode === 'story' || chat.mode === 'script') &&
 (!chat.requestMode || chat.requestMode === 'dsh')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype,null].includes(Object.getPrototypeOf(value))
const canonical = value => Array.isArray(value) ? '['+value.map(canonical).join(',')+']' : object(value) ? '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}' : JSON.stringify(value)
const hash = value => createHash('sha256').update(canonical(value)).digest('hex')
function keys(value, allowed) {if(!object(value)||Object.keys(value).some(key=>!allowed.includes(key)))fail('MOBILE_CONVERSATION_INVALID')}
const RPC_FIELDS = Object.freeze({
 getMobileConversationManagement: ['sessionId'],
 submitMobileConversationManagement: ['sessionId','request'],
 queryMobileConversationManagement: ['sessionId','requestId'],
 cancelMobileConversationManagement: ['sessionId','request']
})
export function validateMobileConversationManagementRequest(method, args) {
 if (!Object.hasOwn(RPC_FIELDS,method)) return false
 keys(args,RPC_FIELDS[method])
 return true
}
function requestId(value) {if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(value)||['constructor','prototype','__proto__'].includes(value))fail('MOBILE_CONVERSATION_INVALID')}
function journal(chat) {
 const value=chat.mobileConversationManagement
 if(value===undefined)return {schema:1,version:0,requests:{}}
 if(!object(value)||value.schema!==1||!Number.isSafeInteger(value.version)||value.version<0||!object(value.requests))fail('MOBILE_CONVERSATION_JOURNAL_INVALID')
 for(const [key,record] of Object.entries(value.requests)){
  requestId(key)
  if(!object(record)||record.requestId!==key||!kinds.has(record.kind)||!['committed','completed','failed'].includes(record.status)||typeof record.hash!=='string'||!/^[a-f0-9]{64}$/.test(record.hash)||record.resultId!=='conversation:'+key||record.status==='failed'&&record.error!=='MOBILE_CONVERSATION_ABANDONED')fail('MOBILE_CONVERSATION_JOURNAL_INVALID')
 }
 return value
}
export function mobileConversationTarget(chat) {
 const state=journal(chat)
 return {chatId:chat.id,sessionId:chat.sessionId,version:state.version,title:typeof chat.title==='string'?chat.title:'',archived:chat.mobileArchived===true}
}
/** Metadata and durable operation identity commit together in the authoritative
 * Chat header. The index is a projection; failures never replay metadata effects.
 * No delete, file paths, model calls or native task resumption are adapters. */
export function createMobileConversationManagement({forSession,read,update,project,exclusive,isBusy=()=>false}) {
 const active=new Map()
 async function chatFor(sessionId){
  if(typeof sessionId!=='string'||!sessionId||sessionId.length>160)fail('MOBILE_CONVERSATION_INVALID')
  const chat=await forSession(sessionId)
  if(!chat||chat.sessionId!==sessionId||!isManagedPlay(chat))fail('MOBILE_CONVERSATION_SESSION')
  journal(chat)
  return chat
 }
 async function finish(chatId,id){
  let chat=await read(chatId)
  if(!chat||!Object.hasOwn(journal(chat).requests,id))fail('MOBILE_CONVERSATION_JOURNAL_INVALID')
  let record=journal(chat).requests[id]
  if(record.status==='committed'){
   try {await project(chat)}catch {return {command:{...publicRecord(record),error:'MOBILE_CONVERSATION_PROJECTION_PENDING'},target:mobileConversationTarget(chat)}}
   await update(chatId,current=>{
    const state=journal(current),existing=Object.hasOwn(state.requests,id)?state.requests[id]:undefined
    if(!existing||existing.hash!==record.hash)fail('MOBILE_CONVERSATION_JOURNAL_INVALID')
    current.mobileConversationManagement={...state,requests:{...state.requests,[id]:{...existing,status:'completed'}}}
    return current
   })
   chat=await read(chatId);record=journal(chat).requests[id]
  }
  return {command:publicRecord(record),target:mobileConversationTarget(chat)}
 }
 async function query(sessionId,id){
  requestId(id)
  const running=active.get(sessionId)
  if(running){if(running.id===id)return running.promise;fail('MOBILE_CONVERSATION_BUSY')}
  // Recovery publishes the same index as new operations: it must own the same
  // admission gate, otherwise an older recovery can overwrite a newer projection.
  const promise=Promise.resolve().then(()=>exclusive(sessionId,async()=>{
   const chat=await chatFor(sessionId)
   if(!Object.hasOwn(journal(chat).requests,id))return {command:null,target:mobileConversationTarget(chat)}
   return finish(chat.id,id)
  })).finally(()=>{if(active.get(sessionId)?.promise===promise)active.delete(sessionId)})
  active.set(sessionId,{id,promise});return promise
 }
 async function execute(sessionId,request,digest,abandon){
  const chat=await chatFor(sessionId), state=journal(chat), old=Object.hasOwn(state.requests,request.requestId)?state.requests[request.requestId]:undefined
  if(old){if(old.hash!==digest)fail('MOBILE_CONVERSATION_CONFLICT');return finish(chat.id,request.requestId)}
  if(await isBusy(sessionId))fail('MOBILE_CONVERSATION_BUSY')
  if(Object.values(state.requests).some(record=>record.status==='committed'))fail('MOBILE_CONVERSATION_PROJECTION_PENDING')
  await update(chat.id,async current=>{
   if(await isBusy(sessionId))fail('MOBILE_CONVERSATION_BUSY')
   if(current.sessionId!==sessionId||!isManagedPlay(current)||request.target.chatId!==current.id||!abandon&&canonical(mobileConversationTarget(current))!==canonical(request.target))fail('MOBILE_CONVERSATION_STALE')
   const latest=journal(current)
   if(!abandon){
    if(request.kind==='rename')current.title=request.title.trim()
    else current.mobileArchived=request.kind==='archive'
   }
   current.mobileConversationManagement={schema:1,version:latest.version+1,requests:{...latest.requests,[request.requestId]:{
    requestId:request.requestId,kind:request.kind,hash:digest,status:abandon?'failed':'committed',resultId:'conversation:'+request.requestId,...(abandon?{error:'MOBILE_CONVERSATION_ABANDONED'}:{})
   }}}
   return current
  })
  return finish(chat.id,request.requestId)
 }
 async function start(sessionId,request,abandon=false){
   keys(request,['requestId','kind','target','title']);requestId(request.requestId)
   if(!kinds.has(request.kind))fail('MOBILE_CONVERSATION_INVALID')
   keys(request.target,['chatId','sessionId','version','title','archived'])
   if(request.target.sessionId!==sessionId||typeof request.target.chatId!=='string'||!Number.isSafeInteger(request.target.version)||request.target.version<0||typeof request.target.title!=='string'||typeof request.target.archived!=='boolean')fail('MOBILE_CONVERSATION_INVALID')
   if(request.kind==='rename'){
    if(typeof request.title!=='string'||!request.title.trim()||[...request.title.trim()].length>80)fail('MOBILE_CONVERSATION_TITLE')
   }else if(request.title!==undefined)fail('MOBILE_CONVERSATION_INVALID')
   const owned=structuredClone(request),digest=hash(owned),inflight=active.get(sessionId)
   if(inflight){if(inflight.id===owned.requestId){if(inflight.hash===undefined)return inflight.promise.then(()=>start(sessionId,owned,abandon));if(inflight.hash===digest)return inflight.promise;fail('MOBILE_CONVERSATION_CONFLICT')}fail('MOBILE_CONVERSATION_BUSY')}
   const promise=Promise.resolve().then(()=>exclusive(sessionId,()=>execute(sessionId,owned,digest,abandon))).finally(()=>{if(active.get(sessionId)?.promise===promise)active.delete(sessionId)})
   active.set(sessionId,{id:owned.requestId,hash:digest,promise});return promise
 }
 return Object.freeze({view:async sessionId=>mobileConversationTarget(await chatFor(sessionId)),query,run:(id,request)=>start(id,request),cancel:(id,request)=>start(id,request,true)})
}
