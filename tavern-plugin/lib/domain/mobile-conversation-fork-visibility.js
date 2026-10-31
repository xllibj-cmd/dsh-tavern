import {validateMobileForkRecord,forkError} from './mobile-conversation-fork-record.js'
const reserved=id=>typeof id==='string'&&id.startsWith('session-mobile-fork-')
export function createMobileForkVisibility({base,store,hasReservation,awaitReady=async()=>{}}){
 async function mask(ids,signal){
  signal?.throwIfAborted();const wanted=new Set(ids.filter(reserved)),visible=new Set()
  if(wanted.size){
   await awaitReady();signal?.throwIfAborted()
   let ids=[]
   try{ids=await store.list()}catch{/* All reserved forks fail closed, ordinary games still work. */}
   for(const id of ids){
    signal?.throwIfAborted()
    try{
     const raw=await store.read(id);if(!raw)continue
     const record=validateMobileForkRecord(raw,id)
     if(wanted.has(record.targets.sessionId)&&record.phase==='completed'&&await hasReservation(record)===true)visible.add(record.targets.sessionId)
    }catch{/* A damaged receipt never grants access or hides unrelated games. */}
    signal?.throwIfAborted()
   }
  }
  return async id=>reserved(id)?visible.has(id):base.sessionVisible(id,signal)
 }
 return Object.freeze({
  async sessionVisible(id,signal){return (await mask([id],signal))(id)},
  resourceVisible:(...args)=>base.resourceVisible(...args),filterPaths:(...args)=>base.filterPaths(...args),
  async filterSessions(rows,signal){
   if(!Array.isArray(rows))throw forkError('INVALID')
   const ids=rows.map(row=>typeof row==='string'?[row]:typeof row?.sessionId==='string'?[row.sessionId,...(typeof row.parentSessionId==='string'?[row.parentSessionId]:[])]:null)
   if(ids.some(row=>!row))throw forkError('INVALID')
   const allowed=await mask(ids.flat(),signal),selected=[]
   for(let index=0;index<rows.length;index++){let ok=true;for(const id of ids[index])if(!await allowed(id))ok=false;if(ok)selected.push(rows[index])}
   return selected
  }
 })
}
