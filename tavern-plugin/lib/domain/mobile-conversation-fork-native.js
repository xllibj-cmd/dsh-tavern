import {isAbsolute} from 'node:path'
import {sessionEvents} from './session-events.js'
import {forkError,forkKeys} from './mobile-conversation-fork-record.js'
/** The native fork seed semantics, but detached: unlike SessionStore.fork this
 * never enters/announces a child in the host. Only a private snapshot leaves
 * this function. read must observe without constructing/resuming an Agent. */
export function createDetachedMobileFork({Session,version,read,cwd,now=Date.now}){
 if(typeof Session?.create!=='function'||typeof Session?.fromRestore!=='function'||!Number.isSafeInteger(version)||typeof read!=='function'||!isAbsolute(cwd)||typeof now!=='function')throw forkError('ADAPTER')
 return async recipe=>{
  forkKeys(recipe,['sourceSessionId','targetSessionId','atSeq'])
  if(typeof recipe.sourceSessionId!=='string'||typeof recipe.targetSessionId!=='string'||!Number.isSafeInteger(recipe.atSeq)||recipe.atSeq<0)throw forkError('NATIVE_BOUNDARY')
  const source=await read(recipe.sourceSessionId)
  if(source?.id!==recipe.sourceSessionId)throw forkError('SESSION')
  const events=sessionEvents(source).slice(0,recipe.atSeq+1)
  if(events.length!==recipe.atSeq+1||events.some((row,index)=>row.seq!==index))throw forkError('NATIVE_BOUNDARY')
  const last=events.findLast(row=>row.type==='turn/start'||row.type==='turn/end')
  if(last?.type!=='turn/end'||last.data.reason?.kind!=='completed')throw forkError('NATIVE_BOUNDARY')
  const child=Session.create(recipe.targetSessionId,events,{version,id:recipe.targetSessionId,createdAt:now(),cwd,parentSession:source.id,isSeeded:true,agentPreset:'tavern'},events.length)
  const snapshot={header:structuredClone(child.header),events:child.snapshotEvents(),inheritedEventCount:child.inheritedEventCount}
  Session.fromRestore(child.id,structuredClone(snapshot.events),structuredClone(snapshot.header),snapshot.inheritedEventCount,'detached')
  return snapshot
 }
}
