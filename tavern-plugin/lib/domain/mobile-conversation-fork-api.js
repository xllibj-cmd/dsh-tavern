import {forkError,forkKeys,forkId,forkRequest} from './mobile-conversation-fork-record.js'
const fields=Object.freeze({listMobileForkTargets:['sessionId'],prepareMobileFork:['sessionId','turn'],commitMobileFork:['sessionId','request'],queryMobileFork:['sessionId','requestId'],recoverMobileFork:['sessionId','requestId']})
// The reply identity is optional and bounded; it is compared, never parsed.
const replyIdentity=value=>typeof value==='string'&&value.length>0&&value.length<=256&&!/[\u0000-\u001f\u007f]/.test(value)
export function validateMobileForkRpc(method,args){
 if(!Object.hasOwn(fields,method))return false
 // The message entry names the reply it tapped; the turn picker still sends only a turn.
 const withReply=method==='prepareMobileFork'&&args&&typeof args==='object'&&Object.hasOwn(args,'messageId')
 forkKeys(args,withReply?[...fields[method],'messageId']:fields[method]);if(!forkId(args.sessionId))throw forkError('INVALID')
 if(method==='prepareMobileFork'&&(!Number.isSafeInteger(args.turn)||args.turn<1))throw forkError('INVALID')
 if(withReply&&!replyIdentity(args.messageId))throw forkError('INVALID')
 if(method==='commitMobileFork'&&forkRequest(args.request).sessionId!==args.sessionId)throw forkError('SESSION')
 if(['queryMobileFork','recoverMobileFork'].includes(method)&&!forkId(args.requestId))throw forkError('INVALID')
 return true
}
const result=record=>record?{requestId:record.request.requestId,phase:record.phase,errorCode:record.errorCode||'',...(record.phase==='completed'?{chatId:record.targets.chatId,sessionId:record.targets.sessionId}:{})}:null
/** No target IDs, owner nonce, private paths, source prose or ticket journal in
 * public receipts. Query is side-effect free; publication retry is explicit. */
export function createMobileForkApi({preparation,transactions,withSource}){
 async function bound(sessionId,id){const record=await transactions.query(id);if(record&&record.request.sessionId!==sessionId)throw forkError('SESSION');return record}
 return Object.freeze({async call(method,args){
  if(!validateMobileForkRpc(method,args))throw forkError('INVALID')
  if(method==='listMobileForkTargets')return withSource(args.sessionId,()=>preparation.list(args.sessionId))
  if(method==='prepareMobileFork')return withSource(args.sessionId,()=>preparation.prepare(args.sessionId,args.turn,args.messageId))
  if(method==='queryMobileFork')return {fork:result(await bound(args.sessionId,args.requestId))}
  if(method==='recoverMobileFork'){if(!await bound(args.sessionId,args.requestId))return {fork:null};return {fork:result(await transactions.recover(args.requestId))}}
  try{return {fork:result(await transactions.commit(args.request))}}catch(error){
   const record=await bound(args.sessionId,args.request.requestId)
   if(!record||JSON.stringify(record.request)!==JSON.stringify(forkRequest(args.request))||!['failed','publishing'].includes(record.phase))throw error
   return {fork:{...result(record),errorCode:record.errorCode||error.code||'MOBILE_FORK_FAILED'}}
  }
 }})
}

/** Failure is scoped to its reserved target. Unproved artifacts remain hidden
 * and queryable; they must not poison unrelated phone libraries at startup. */
export async function recoverMobileForksIsolated({store,transactions,report=()=>{}}){
 let ids
 try{ids=await store.list()}catch{report('MOBILE_FORK_RECORD');return}
 for(const id of ids){try{await transactions.recover(id)}catch(error){report(/^MOBILE_FORK_[A-Z_]+$/.test(error?.code)?error.code:'MOBILE_FORK_FAILED')}}
}
