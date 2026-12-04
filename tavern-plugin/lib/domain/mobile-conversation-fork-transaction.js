import {randomUUID} from 'node:crypto'
import {mobileForkBoundary} from './mobile-fork-boundary.js'
import {forkError,forkRequest,forkTargets,validateMobileForkRecord,forkId} from './mobile-conversation-fork-record.js'
const clone=value=>structuredClone(value)
/** Durable transaction seam, not a public RPC. ONE live service per store.
 * withSource must share authoritative admission with ordinary foreground sends
 * and every story writer, from materialize through the durable staged receipt.
 * forkNative must return a detached validated SDK snapshot, NEVER .fork() into
 * the live host store (which announces a Session before publication).
 * publish is an idempotent, ownership-proved adapter: persist native+Chat and
 * reconcile registry LAST; it may resume publication after a crash, NEVER a
 * source fork, model, task, or Agent. isPublished must prove durable ownership,
 * not merely existence. Both callbacks are required; no fake success fallback.
 * No pruning: an executed request identity survives rollback/restart forever. */
export function createMobileForkTransaction({store,preparation,withSource,forkNative,publish,isPublished}){
 if(!store||['read','write','list','stage','load','discard'].some(key=>typeof store[key]!=='function')||!preparation||typeof preparation.materialize!=='function'||[withSource,forkNative,publish,isPublished].some(fn=>typeof fn!=='function'))throw forkError('ADAPTER')
 let tail=Promise.resolve()
 async function exclusive(work){const pending=tail.catch(()=>{}).then(work);tail=pending;return pending}
 async function read(id){if(!forkId(id))throw forkError('INVALID');const value=await store.read(id);return value==null?null:validateMobileForkRecord(value,id)}
 async function save(record){record=validateMobileForkRecord(record,record.request.requestId);await store.write(record.request.requestId,clone(record));return record}
 async function published(record){const result=await isPublished(clone(record));if(typeof result!=='boolean')throw forkError('PUBLICATION_PENDING');return result}
 function bundleOf(record,bundle){
  const boundary=mobileForkBoundary(bundle?.chat)
  if(!boundary||bundle.chat.id!==record.targets.chatId||bundle.chat.sessionId!==record.targets.sessionId||bundle.chat.timeline?.branchId!==record.targets.branchId||bundle.session?.header?.id!==record.targets.sessionId||bundle.session.header.parentSession!==record.request.sessionId||bundle.session.inheritedEventCount!==boundary.atSeq+1||bundle.session.events?.length!==boundary.atSeq+2||bundle.session.events.at(-1)?.type!=='session/end-seed'||bundle.session.events.at(-1)?.data?.inherited!==true)throw forkError('RECORD')
  return bundle
 }
 async function complete(record){
  if(!await published(record))await publish(clone(record),bundleOf(record,await store.load(record)))
  if(!await published(record))throw forkError('PUBLICATION_PENDING')
  return save({...record,phase:'completed'})
 }
 async function recoverRecord(record){
  if(record.phase==='completed'||record.phase==='failed')return record
  if(record.phase==='publishing')return complete(record)
  // No effect outside private staging can precede publishing. Never redo a
  // lost/expired preview or native fork on restart; user must preview anew.
  try{await store.discard(record)}catch{throw forkError('OWNERSHIP')}
  return save({...record,phase:'failed',errorCode:'MOBILE_FORK_INTERRUPTED'})
 }
 const api={
  async commit(input){
   const request=forkRequest(input)
   return exclusive(async()=>{
    let record=await read(request.requestId)
    if(record){
     if(JSON.stringify(record.request)!==JSON.stringify(request))throw forkError('CONFLICT')
     record=await recoverRecord(record)
     if(record.phase==='failed')throw Object.assign(new Error(record.errorCode),{code:record.errorCode})
     return clone(record)
    }
    const targets=forkTargets({chatId:'chat-mobile-fork-'+randomUUID(),sessionId:'session-mobile-fork-'+randomUUID(),branchId:'branch-mobile-fork-'+randomUUID()})
    record=await save({format:'dsh.mobile-conversation-fork',version:1,request,targets,nonce:randomUUID(),phase:'received',proof:null,errorCode:null})
    let preparing=true
    try{
     await withSource(request.sessionId,async()=>{
      const plan=await preparation.materialize(request.sessionId,request.ticket,clone(targets))
      if(plan.native?.sourceSessionId!==request.sessionId||plan.native?.targetSessionId!==targets.sessionId||plan.native?.atSeq!==plan.chat?.mobileForkBoundary?.atSeq)throw forkError('RECORD')
      const bundle=bundleOf(record,{chat:plan.chat,session:await forkNative(clone(plan.native))})
      const proof=await store.stage(record,bundle)
      record=await save({...record,phase:'staged',proof})
     })
     preparing=false
     record=await save({...record,phase:'publishing'})
     return clone(await complete(record))
    }catch(cause){
     // Always reload: a durable write may have happened before an I/O rejection.
     const durable=await read(request.requestId)
     if(!durable)throw forkError('STORE')
     if(durable.phase==='publishing'||durable.phase==='completed')throw forkError('PUBLICATION_PENDING')
     await store.discard(durable)
     const rejectedState=['MOBILE_FORK_STATIC_STATE','MOBILE_FORK_HISTORY_STATE'].includes(cause?.code)
     await save({...durable,phase:'failed',errorCode:preparing?(rejectedState?cause.code:'MOBILE_FORK_REJECTED'):'MOBILE_FORK_FAILED'})
     throw cause
    }
   })
  },
  async query(id){return exclusive(async()=>clone(await read(id)))},
  async recover(id){return exclusive(async()=>{const record=await read(id);return record?clone(await recoverRecord(record)):null})},
  async recoverAll(){const ids=await store.list();for(const id of ids)await api.recover(id);return ids}
 }
 const codes=new Set(['ADAPTER','INVALID','RECORD','CONFLICT','SESSION','TICKET','STALE','TARGET','TARGET_CONFLICT','UNAVAILABLE','PENDING','STORE','OWNERSHIP','LIMIT','PUBLICATION_PENDING','REJECTED','FAILED','INTERRUPTED','NATIVE_BOUNDARY','HISTORY_LIMIT','REPLY','INBOX','JSON','JSON_LIMIT','JOURNAL','AMBIGUOUS','STATIC_STATE','HISTORY_STATE'].map(code=>'MOBILE_FORK_'+code))
 return Object.freeze(Object.fromEntries(Object.entries(api).map(([name,method])=>[name,async(...args)=>{
  try{return await method(...args)}catch(cause){throw Object.assign(new Error(codes.has(cause?.code)?cause.code:'MOBILE_FORK_FAILED'),{code:codes.has(cause?.code)?cause.code:'MOBILE_FORK_FAILED'})}
 }])))
}
