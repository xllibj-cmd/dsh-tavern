import { createHash, randomUUID } from 'node:crypto'
import { conversationStateAtTurn, conversationForkBoundary } from './conversation-fork-point.js'
import { assertConversationForkable, forkConversationChat } from './conversation-fork.js'
import { projectMobileForkChatState } from './mobile-game-save.js'
import { checkMobileNativeAnchors } from './mobile-native-anchors.js'
import { createMobileCapabilities } from './mobile-capabilities.js'
import { assistantResultForTurn } from './session-turn-result.js'
import { sessionEvents } from './session-events.js'

const fail = reason => { throw Object.assign(new Error('MOBILE_FORK_' + reason), { code: 'MOBILE_FORK_' + reason }) }
// Native event identity covers data without invoking accessors or toJSON hooks.
function digest(value) {
 const hash = createHash('sha256'), ancestors = new Set(); let nodes = 0, bytes = 0
 function emit(text) { bytes += Buffer.byteLength(text); if (bytes > 150*1024*1024) fail('JSON_LIMIT');hash.update(text) }
 function visit(item,depth) {
  if (++nodes > 1000000 || depth > 128) fail('JSON_LIMIT')
  if (item === null) {emit('null');return}
  if (typeof item === 'string' || typeof item === 'boolean') {emit(JSON.stringify(item));return}
  if (typeof item === 'number' && Number.isFinite(item)) {emit(Object.is(item,-0)?'-0':JSON.stringify(item));return}
  if (!item || typeof item !== 'object' || ancestors.has(item)) fail('JSON')
  const array = Array.isArray(item), proto = Object.getPrototypeOf(item)
  if ((!array && proto !== Object.prototype && proto !== null) || (array && proto !== Array.prototype) || Object.getOwnPropertySymbols(item).length) fail('JSON')
  const descriptors = Object.getOwnPropertyDescriptors(item), keys = Object.keys(item)
  if (Object.hasOwn(descriptors,'toJSON') && (!Object.hasOwn(descriptors.toJSON,'value') || typeof descriptors.toJSON.value==='function')) fail('JSON')
  if (array && (keys.length !== descriptors.length.value || keys.some((key,index)=>key!==String(index)))) fail('JSON')
  ancestors.add(item);emit(array?'[':'{')
  for (const [index,key] of (array?keys:keys.sort()).entries()) {
   const descriptor=descriptors[key]
   if (!Object.hasOwn(descriptor,'value')) fail('JSON')
   if (index) emit(',')
   if (!array) {emit(JSON.stringify(key));emit(':')}
   visit(descriptor.value,depth+1)
  }
  emit(array?']':'}');ancestors.delete(item)
 }
 visit(value,0);return hash.digest('hex')
}
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
function journalRows(value, field, statuses) {
 if (value === undefined) return []
 if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema !== 1 ||
     !value[field] || typeof value[field] !== 'object' || Array.isArray(value[field])) fail('JOURNAL')
 const rows = Object.values(value[field])
 if (rows.some(row=>!row || typeof row !== 'object' || !statuses.includes(row.status))) fail('JOURNAL')
 return rows
}
function idle(chat, busy) {
 if (busy || !['story','script'].includes(chat?.mode) || chat.scriptState?.prepared || chat.requestMode && chat.requestMode !== 'dsh' || chat.mobileArchived === true) fail('UNAVAILABLE')
 const dialogue = journalRows(chat.dialogueCommands,'entries',['received','running','committed','projecting','completed','failed','interrupted'])
 const management = journalRows(chat.mobileConversationManagement,'requests',['committed','completed','failed'])
 if (dialogue.some(row => !['completed','failed','interrupted'].includes(row.status)) ||
     management.some(row => row.status === 'committed') ||
     Object.values(chat.mobileResourceReceipts || {}).some(row => row.response?.status === 'projecting')) fail('PENDING')
 assertConversationForkable(chat)
}
function assertEmptyInbox(events) {
 const inbox = { 'next-turn': 0, 'next-step': 0 }
 for (const event of events) if (event.type === 'agent/inbox/spliced') {
  const { target, start, removedCount = 0, inserted } = event.data || {}
  if (!Object.hasOwn(inbox,target) || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(removedCount) || removedCount < 0 ||
      !Array.isArray(inserted) || start > inbox[target] || removedCount > inbox[target] - start) fail('INBOX')
  inbox[target] += inserted.length - removedCount
 }
 if (Object.values(inbox).some(Boolean)) fail('INBOX')
}
function prefix(events, atSeq) {
 const value = events.filter(event => event.seq <= atSeq)
 if (value.length !== atSeq + 1 || value.some((event,index) => event.seq !== index)) fail('NATIVE_BOUNDARY')
 assertEmptyInbox(value)
 return value
}
function head(chat) {
  return { chatId: chat.id, sessionId: chat.sessionId, storageRevision: chat._storageRevision,
    branchId: chat.timeline?.branchId || '', revision: chat.timeline?.revision || 0 }
}
// The reply the player tapped must still be the one standing for the turn: an
// append-origin model message of the turn's current native round, written by
// its latest attempt. Replaced copies stay model-only, the transcript never
// shows them; a restarted turn number abandons its earlier attempt.
function assertReply(events, messageId, nativeTurn, completed) {
  let lastStart = -1, standing = false
  for (const event of events) {
    const turn = Number(event.data?.turn)
    if (event.type === 'turn/start' && turn === nativeTurn) { lastStart = event.seq; standing = false }
    if (event.type !== 'assistant/message' || event.data?.message?.id !== messageId || event.data.message.source?.kind !== 'model') continue
    const op = event.surfaceOp
    if (turn !== nativeTurn || (op !== undefined && op !== 'append' && op?.op !== 'append')) continue
    if (event.seq > lastStart) standing = true
  }
  if (!standing || !completed.has(nativeTurn)) fail('REPLY')
}
/** Read-only preparation seam, NOT the persistent fork transaction or a public
 * RPC. Native access must observe without resuming an Agent; assertStatic MUST
 * validate both bound resources and snapshot execution surfaces. No write,
 * publish, model or task-resumption callback exists here. The future transaction
 * caller must hold authoritative same-session admission through materialization
 * and its durable staging boundary, persist/enforce the inherited-history
 * mutation floor, and validate backup restoration before exposing the new game.
 * This recipe does not itself install those guards. Tickets are bounded
 * metadata only; restart/expiry requires a fresh user preview. */
export function createMobileForkPreparation({ read, readRevision, native, assertStatic, capabilities = createMobileCapabilities('harmonyos-basic'), isBusy = () => false, now = Date.now }) {
 if ([read,readRevision,native,assertStatic,isBusy,now].some(value => typeof value !== 'function')) fail('ADAPTER')
 const tickets = new Map()
 async function sourceFor(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 160) fail('SESSION')
  const source = await read(sessionId)
  if (!source || source.sessionId !== sessionId || !Number.isSafeInteger(source._storageRevision) || source._storageRevision < 0) fail('SESSION')
  idle(source,await isBusy(sessionId));await assertStatic(source)
  return source
 }
 async function select(source, turn, messageId) {
  if (!Number.isSafeInteger(turn) || turn < 1) fail('TURN')
  const session = await native(source.sessionId), events = sessionEvents(session)
  digest(events) // Reject accessor/hook payloads before any native field inspection.
  assertEmptyInbox(events)
  const completed = new Set(events.filter(event => event.type === 'turn/end' && event.data?.reason?.kind === 'completed').map(event => Number(event.data.turn)))
  const visible = source.messages.filter(row => row.role === 'assistant' && !row.hidden && !row.incomplete && completed.has(Number(source.regeneratedDshTurns?.[row.turn] || row.turn)))
  const turns = visible.map(row => Number(row.turn))
  if (new Set(turns).size !== turns.length) fail('AMBIGUOUS')
  if (!turns.slice(-50).includes(turn)) fail('HISTORY_LIMIT')
  let selected
  try { selected = await conversationStateAtTurn(source,turn,readRevision) }
  catch (error) { if (error?.code === 'DSH_FORK_HISTORY_STATE') fail('HISTORY_STATE'); throw error }
  await assertStatic(selected.state)
  let state
  try { state = projectMobileForkChatState(selected.state, { source, capabilities }) }
  catch (error) {
   if (['TAVERN_MOBILE_SAVE_UNSUPPORTED','TAVERN_MOBILE_CAPABILITY_DENIED'].includes(error?.code)) fail('STATIC_STATE')
   throw error
  }
  await assertStatic(state)
  const endedAt = conversationForkBoundary(session,selected.state,turn)
  const nativeTurn = Number(selected.state.regeneratedDshTurns?.[turn]) || turn
  if (messageId !== undefined) assertReply(events, messageId, nativeTurn, completed)
  const results = [assistantResultForTurn(session,turn),assistantResultForTurn(session,nativeTurn)].filter(Boolean)
  const atSeq = Math.max(endedAt,...results.map(result=>result.event.seq))
  const following = events.find(event=>event.type==='turn/start' && event.seq>endedAt)
  if (following && atSeq>=following.seq) fail('NATIVE_BOUNDARY')
  const eventsPrefix = prefix(events,atSeq)
  if (!checkMobileNativeAnchors(state, eventsPrefix)) fail('STATIC_STATE')
  return { state, atSeq, stateDigest: digest(state), nativeDigest: digest(eventsPrefix), stateChatId: selected.state.id, stateRevision: selected.state._storageRevision,
   nativeTurn: Number(eventsPrefix.findLast(event => event.type === 'turn/end')?.data.turn) }
 }
 return Object.freeze({
  async list(sessionId) {
   const source=await sourceFor(sessionId),expected=head(source),session=await native(sessionId),events=sessionEvents(session)
   digest(events);assertEmptyInbox(events)
   const completed=new Set(events.filter(row=>row.type==='turn/end'&&row.data?.reason?.kind==='completed').map(row=>Number(row.data.turn)))
   const turns=source.messages.flatMap((row,index)=>row.role==='assistant'&&!row.hidden&&!row.incomplete&&completed.has(Number(source.regeneratedDshTurns?.[row.turn]||row.turn))?[{turn:Number(row.turn),messageCount:index+1}]:[]).slice(-50)
   if(new Set(turns.map(row=>row.turn)).size!==turns.length)fail('AMBIGUOUS')
   if(digest(head(await sourceFor(sessionId)))!==digest(expected))fail('STALE')
   return {turns,requiresInheritedHistoryReadOnly:true}
  },
  async prepare(sessionId,turn,messageId) {
   if(messageId!==undefined&&(typeof messageId!=='string'||!messageId.length||messageId.length>160))fail('INVALID')
   const source = await sourceFor(sessionId), expected = head(source), selected = await select(source,turn,messageId)
   // A preview may span async snapshot/static-resource reads. Never bless a
   // target that already changed while the user was waiting for the preview.
   const fresh = await sourceFor(sessionId)
   if (digest(head(fresh)) !== digest(expected)) fail('STALE')
   const time = now()
   for (const [key,value] of tickets) if (value.expiresAt <= time) tickets.delete(key)
   while (tickets.size >= 64) tickets.delete(tickets.keys().next().value)
   const ticket = randomUUID(), target = { ...expected, turn, atSeq: selected.atSeq,
    stateChatId: selected.stateChatId, stateRevision: selected.stateRevision, stateDigest: selected.stateDigest, nativeDigest: selected.nativeDigest }
   // The tapped reply is part of what the ticket commits to, re-proved at materialize.
   tickets.set(ticket,{target,messageId,createdAt:time,expiresAt:time+10*60*1000})
   return { ticket, target: structuredClone(target), summary: { turn, messageCount:selected.state.messages.length, title:selected.state.title || selected.state.cardName || '', requiresInheritedHistoryReadOnly:true,
    ...(selected.state.mode === 'script' ? { scriptCursor:selected.state.scriptState.cursor, scriptTotal:selected.state.scriptState.totalChunks } : {}) } }
  },
  async materialize(sessionId,ticket,targets) {
   const plan = tickets.get(ticket)
   if (!plan || plan.expiresAt <= now() || plan.target.sessionId !== sessionId) fail('TICKET')
   if (!targets || Object.keys(targets).sort().join() !== 'branchId,chatId,sessionId' ||
       !Object.entries(targets).every(([field,value]) => typeof value === 'string' && new RegExp('^'+({chatId:'chat',sessionId:'session',branchId:'branch'}[field])+'-mobile-fork-'+uuid+'$').test(value))) fail('TARGET')
   const ownedTargets = structuredClone(targets)
   if (plan.targets && digest(plan.targets) !== digest(ownedTargets)) fail('TARGET_CONFLICT')
   const source = await sourceFor(sessionId)
   if (digest(head(source)) !== digest({ chatId:plan.target.chatId,sessionId:plan.target.sessionId,storageRevision:plan.target.storageRevision,branchId:plan.target.branchId,revision:plan.target.revision })) fail('STALE')
   const expected = head(source), selected = await select(source,plan.target.turn,plan.messageId)
   if (selected.stateDigest !== plan.target.stateDigest || selected.nativeDigest !== plan.target.nativeDigest || selected.atSeq !== plan.target.atSeq) fail('STALE')
   const fresh = await sourceFor(sessionId)
   if (digest(head(fresh)) !== digest(expected)) fail('STALE')
   if (tickets.get(ticket)!==plan || plan.expiresAt<=now()) fail('TICKET')
   if (plan.targets && digest(plan.targets)!==digest(ownedTargets)) fail('TARGET_CONFLICT')
   plan.targets = ownedTargets
   const chat = forkConversationChat(selected.state,{...ownedTargets,id:()=>ownedTargets.branchId,now:()=>plan.createdAt,lastNativeTurn:selected.nativeTurn})
   chat.forkedFrom = { ...chat.forkedFrom,chatId:source.id,sessionId:source.sessionId,storageRevision:source._storageRevision,
    stateChatId:selected.stateChatId,stateRevision:selected.stateRevision,turn:plan.target.turn,atSeq:selected.atSeq }
   chat.mobileForkBoundary={schema:1,messageCount:chat.messages.length,turn:plan.target.turn,atSeq:selected.atSeq}
   chat.backgroundConfigVersion=1;chat.conversationFeaturesVersion=1;chat.requestMode='dsh';chat.settleStatus='done'
   return { chat, native: { sourceSessionId:sessionId,atSeq:selected.atSeq,targetSessionId:ownedTargets.sessionId },
    inheritedHistory: { messageCount:chat.messages.length,turn:plan.target.turn,atSeq:selected.atSeq,requiresMutationGuards:true } }
  }
 })
}
