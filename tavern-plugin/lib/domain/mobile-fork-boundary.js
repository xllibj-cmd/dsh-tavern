import { isDeepStrictEqual } from 'node:util'
const fail = code => { throw Object.assign(new Error(code==='MOBILE_FORK_HISTORY_READ_ONLY'?'分支继承历史只读，请先发送新的消息':code),{code}) }
const locked = () => fail('MOBILE_FORK_HISTORY_READ_ONLY')
export function mobileForkBoundary(chat, count=chat?.messages?.length, headerOnly=false) {
 if (!chat || !Object.hasOwn(chat,'mobileForkBoundary')) return null
 const value=chat.mobileForkBoundary
 if (!value || Object.keys(value).sort().join()!=='atSeq,messageCount,schema,turn' || value.schema!==1 ||
     !Number.isSafeInteger(value.messageCount)||value.messageCount<1||!Number.isSafeInteger(value.turn)||value.turn<1||
     !Number.isSafeInteger(value.atSeq)||value.atSeq<0||Number.isSafeInteger(count)&&value.messageCount>count) fail('MOBILE_FORK_BOUNDARY_INVALID')
 if (!headerOnly) {
  const terminal=chat.messages?.[value.messageCount-1]
  if (!terminal || terminal.role!=='assistant' || Number(terminal.turn||(terminal.greeting?1:0))!==value.turn || terminal.hidden===true || terminal.incomplete===true) fail('MOBILE_FORK_BOUNDARY_INVALID')
 }
 return value
}
const prose = row => { if (!row || typeof row!=='object') locked();const {displayRuntime:_runtime,tavernPluginData:_cache,...value}=row;return value }
export function captureMobileForkGuard(chat) {
 const boundary=mobileForkBoundary(chat)
 if (!boundary) return null
 return {boundary:structuredClone(boundary),prefix:structuredClone(chat.messages.slice(0,boundary.messageCount).map(prose))}
}
export function assertMobileForkTransition(guard,next) {
 if (!guard) {mobileForkBoundary(next);return}
 const boundary=mobileForkBoundary(next)
 if (!isDeepStrictEqual(boundary,guard.boundary) || !Array.isArray(next.messages) ||
     !isDeepStrictEqual(next.messages.slice(0,boundary.messageCount).map(prose),guard.prefix)) locked()
}
export function assertMobileForkPatch(chat,changes,count,rows=new Map()) {
 const boundary=mobileForkBoundary(chat,count,true)
 if (!boundary) {
  if(changes.some(change=>change.path?.[0]==='mobileForkBoundary')) fail('MOBILE_FORK_BOUNDARY_INVALID')
  return
 }
 const terminal=rows.get(boundary.messageCount-1)
 mobileForkBoundary({...chat,messages:{[boundary.messageCount-1]:terminal}},count)
 for (const change of changes) {
  const path=change.path
  if (!path?.length) locked()
  if (path[0]==='mobileForkBoundary') {
   if (path.length!==1 || change.op!=='set' || !isDeepStrictEqual(change.value,boundary)) locked()
  }
  if (path[0]!=='messages') continue
  if (path.length===1) {
   if (change.op!=='splice' || !Number.isSafeInteger(change.index) || change.index<boundary.messageCount) locked()
  } else {
   const index=Number(path[1])
   if (!Number.isSafeInteger(index)||index<0||String(index)!==String(path[1])) locked()
   if (index<boundary.messageCount) {
    if (path.length===2 && change.op==='set' && rows.has(index) && isDeepStrictEqual(prose(rows.get(index)),prose(change.value))) continue
    if (path.length<3 || !['displayRuntime','tavernPluginData'].includes(path[2])) locked()
   }
  }
 }
}
export function mobileForkLatestInherited(chat) {
 const boundary=mobileForkBoundary(chat)
 if (!boundary) return false
 const index=chat.messages.findLastIndex(row=>row?.role==='assistant')
 return index<boundary.messageCount
}
export function assertMobileForkLatestEditable(chat) { if (mobileForkLatestInherited(chat)) locked() }
export function mobileForkNativeTurnAllowed(chat,events,turn) {
 const boundary=mobileForkBoundary(chat)
 if (!boundary) return true
 const start=events.findLast(event=>event.type==='turn/start'&&Number(event.data?.turn)===Number(turn))
 return Boolean(start && start.seq>boundary.atSeq)
}
