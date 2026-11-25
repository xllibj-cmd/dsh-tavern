import {createHash} from 'node:crypto'
export const forkError=code=>Object.assign(new Error('MOBILE_FORK_'+code),{code:'MOBILE_FORK_'+code})
export const forkHash=value=>createHash('sha256').update(value).digest('hex')
export const forkUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const forkId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(value)&&!['constructor','prototype','__proto__'].includes(value)
export function forkKeys(value,keys){
 if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value))||Object.getOwnPropertySymbols(value).length||Object.keys(value).sort().join()!==[...keys].sort().join()||Object.values(Object.getOwnPropertyDescriptors(value)).some(d=>!Object.hasOwn(d,'value')))throw forkError('INVALID')
}
export function forkRequest(value){
 forkKeys(value,['requestId','sessionId','ticket'])
 if(!forkId(value.requestId)||!forkId(value.sessionId)||typeof value.ticket!=='string'||!forkUuid.test(value.ticket))throw forkError('INVALID')
 return {requestId:value.requestId,sessionId:value.sessionId,ticket:value.ticket}
}
export function forkTargets(value){
 forkKeys(value,['chatId','sessionId','branchId'])
 for(const key of ['chatId','sessionId','branchId'])if(typeof value[key]!=='string'||!value[key].startsWith(key.slice(0,-2)+'-mobile-fork-')||!forkUuid.test(value[key].slice((key.slice(0,-2)+'-mobile-fork-').length)))throw forkError('INVALID')
 return {...value}
}
export function validateMobileForkRecord(value,id){
 try{
  forkKeys(value,['format','version','request','targets','nonce','phase','proof','errorCode'])
  const request=forkRequest(value.request),targets=forkTargets(value.targets)
  if(value.format!=='dsh.mobile-conversation-fork'||value.version!==1||request.requestId!==id||typeof value.nonce!=='string'||!forkUuid.test(value.nonce)||!['received','staged','publishing','completed','failed'].includes(value.phase))throw 0
  if(value.proof!==null){forkKeys(value.proof,['sha256','bytes']);if(typeof value.proof.sha256!=='string'||!/^[a-f0-9]{64}$/.test(value.proof.sha256)||!Number.isSafeInteger(value.proof.bytes)||value.proof.bytes<1||value.proof.bytes>150*1024*1024)throw 0}
  if(['staged','publishing','completed'].includes(value.phase)&&value.proof===null||value.phase==='received'&&value.proof!==null)throw 0
  if(value.phase==='failed'?!['MOBILE_FORK_INTERRUPTED','MOBILE_FORK_REJECTED','MOBILE_FORK_STATIC_STATE','MOBILE_FORK_HISTORY_STATE','MOBILE_FORK_OWNERSHIP','MOBILE_FORK_FAILED'].includes(value.errorCode):value.errorCode!==null)throw 0
  return {...value,request,targets,proof:value.proof&&{...value.proof}}
 }catch{throw forkError('RECORD')}
}
