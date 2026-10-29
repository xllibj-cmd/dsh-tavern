import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sessionEvents } from './session-events.js'

const KINDS = new Set(['saveBodyEdit','regenBody','rollbackTurn','undoRollbackTurn','replayTurn','compactContext','restoreContext','applyConversationPreset','setConversationGenerationSettings'])
const TERMINAL = new Set(['completed','failed','interrupted'])
function assertRequestId(requestId) {
  if(typeof requestId!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(requestId) ||
    ['constructor','__proto__','prototype'].includes(requestId)) throw new Error('手机对话写操作缺少有效requestId')
}
const COMMITS = {
  saveBodyEdit: ['foreground.body-edit'], regenBody: ['foreground.regen-commit'],
  rollbackTurn: ['rollback','rollback.interrupted'], undoRollbackTurn: ['rollback.undo'],
  compactContext: ['compaction.mobile'], restoreContext: ['compaction.restore'],
  applyConversationPreset: ['preset.apply-conversation'], setConversationGenerationSettings: ['generation-settings.mobile']
}
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',') + '}'
  return JSON.stringify(value)
}
const digest = value => createHash('sha256').update(canonical(value)).digest('hex')
const STATUSES = new Set(['received','running','committed','projecting',...TERMINAL])
const object = value => value!==null && typeof value==='object' && !Array.isArray(value) &&
  [Object.prototype,null].includes(Object.getPrototypeOf(value))
function entries(chat) {
  if(!chat || !Object.hasOwn(chat,'dialogueCommands')) return Object.create(null)
  const journal=chat.dialogueCommands
  function invalid() { throw Object.assign(new Error('持久对话 journal 损坏，拒绝操作'),{code:'DSH_TAVERN_DIALOGUE_JOURNAL_INVALID'}) }
  if(!object(journal) || journal.schema!==1 || !object(journal.entries)) invalid()
  for(const [key,record] of Object.entries(journal.entries)) {
    try { assertRequestId(key) } catch { invalid() }
    if(!object(record) || record.requestId!==key || !KINDS.has(record.kind) || !STATUSES.has(record.status) ||
      typeof record.sessionId!=='string' || !record.sessionId || record.sessionId!==chat.sessionId ||
      !object(record.target) || record.target.chatId!==chat.id || record.target.sessionId!==record.sessionId ||
      typeof record.hash!=='string' || !/^[a-f0-9]{64}$/.test(record.hash)) invalid()
    if(['committed','projecting','completed'].includes(record.status) && record.resultId!=='dialogue:'+key) invalid()
  }
  return journal.entries
}
function recordOf(chat,requestId) {
  const table=entries(chat)
  return Object.hasOwn(table,requestId) ? table[requestId] : undefined
}
const publicRecord = record => record && { requestId:record.requestId,kind:record.kind,status:record.status,resultId:record.resultId,error:record.error || '' }

export function dialogueBodyIdentity(last) {
  return digest(last ? [last.id||'',last.role,last.sourceText??last.text??'',last.swipeId||0] : [])
}

export function dialogueTarget(chat, session) {
  const last = chat.messages?.at(-1)
  return { chatId:chat.id,sessionId:chat.sessionId,branchId:chat.timeline?.branchId || '',revision:Number(chat.timeline?.revision)||0,
    commandRevision:Number(chat.dialogueRevision)||0,turn:Number(last?.turn)||0,messageCount:chat.messages?.length || 0,
    body:chat.mobileDialogueTargetBody || dialogueBodyIdentity(last),
    nativeSeq:session ? sessionEvents(session).length : 0 }
}

/** Domain journal: the persistence header decorator is part of the actual story
 * transaction, including bounded journal patches. It never reports RPC success. */
export function createDialogueCommands({read,forSession,update,session,project,recover,present,isRunning=()=>false,now=Date.now,resolve}) {
  const scope = new AsyncLocalStorage(), active = new Map(), recovering = new Map(), inputReservations = new Map()
  /** Wrap native prompt admission, not the entire generation. invoke must resolve
   * only once the host exposes admission/running state to isRunning(). */
  function assertConversationWritable(chat) {
    if(chat.mobileArchived === true) throw new Error('会话已归档，请先恢复')
    if(Object.values(chat.mobileConversationManagement?.requests || {}).some(r=>r.status==='committed')) throw new Error('会话管理待同步，请先查询原操作')
  }
  async function admitInput(sessionId,invoke, resourceRecovery = false) {
    if(typeof sessionId!=='string' || !sessionId || typeof invoke!=='function') throw new Error('无效的会话输入入口')
    const owner=scope.getStore()
    if(inputReservations.has(sessionId)) throw new Error('前台输入正在进入队列，请等待完成')
    const reservation={}
    inputReservations.set(sessionId,reservation) // Must happen before the first await.
    try {
      const chat=await forSession(sessionId)
      if(!chat || chat.sessionId!==sessionId) throw new Error('会话不存在或不匹配')
      if(!resourceRecovery) assertConversationWritable(chat)
      if (!resourceRecovery && Object.values(chat.mobileResourceReceipts || {}).some(r => r.response?.status === 'projecting')) throw new Error('资源更新待同步，请先查询原资源操作')
      if (resourceRecovery && isRunning(sessionId)) throw new Error('前台正在生成，请先停止')
      const table=entries(chat),live=active.get(chat.id)
      // Only a still-running regeneration/replay may admit its own prompt.
      // It still reserves the session, so two internal admissions cannot race.
      const own=owner?.sessionId===sessionId && owner.chatId===chat.id && live?.requestId===owner.requestId &&
        ['regenBody','replayTurn'].includes(owner.kind) && table[owner.requestId]?.status==='running'
      const pending=Object.values(table).some(record=>!TERMINAL.has(record.status) && !(own && record.requestId===owner.requestId))
      if(pending || live && !own || recovering.has(chat.id)) throw new Error('对话操作尚未确认或未完成，拒绝输入入队')
      return await invoke()
    } finally {
      if(inputReservations.get(sessionId)===reservation) inputReservations.delete(sessionId)
    }
  }
  function decorateHeader(previous, next, metadata={}) {
    entries(next)
    if (!previous) return next
    const old = entries(previous)
    const ownWrite = metadata.source === 'dialogue.command.state'
    // Receipts and conversation metadata do not alter the rollback story point.
    if ((ownWrite || metadata.source === 'conversation.mobile-metadata') && next.rollbackUndo?.ready && previous.rollbackUndo?.storageRevision === previous._storageRevision) {
      next.rollbackUndo={...next.rollbackUndo,storageRevision:previous._storageRevision+1}
    }
    const table = ownWrite ? structuredClone(entries(next)) : structuredClone(old)
    next.dialogueRevision = Math.max(Number(previous.dialogueRevision)||0,Number(next.dialogueRevision)||0)
    if (!Object.keys(table).length && !previous.dialogueCommands && !next.dialogueCommands) return next
    next.dialogueCommands = {schema:1,entries:table}
    const owner = scope.getStore()
    for (const record of Object.values(table)) {
      const local = owner?.chatId === previous.id && owner.requestId === record.requestId
      // Compensation is itself authoritative: restored story and failed receipt
      // must share a transaction, including the bounded rollback path.
      if (local && record.kind === 'rollbackTurn' && metadata.source === 'rollback.abort') {
        if (!['committed','projecting'].includes(record.status)) throw new Error('对话操作已失效，拒绝迟到写入')
        record.status='failed';record.error='回退未完成，原剧情已恢复';record.updatedAt=now()
        delete record.resultId;delete record.result
        next.dialogueRevision++
      }
      const direct = local && COMMITS[record.kind]?.includes(metadata.source)
      const replayCommit = record.kind === 'replayTurn' && metadata.source === 'foreground.commit' &&
        Object.entries(next.nativeCommits || {}).some(([key,commit])=>commit?.requestId === record.requestId &&
          !isDeepStrictEqual(commit,previous.nativeCommits?.[key]))
      if (direct || replayCommit) {
        if (record.status !== 'running') throw new Error('对话操作已失效，拒绝迟到写入')
        record.status='committed';record.committedAt=now();record.resultId='dialogue:'+record.requestId
        if (metadata.dialogueResult) record.result=structuredClone(metadata.dialogueResult)
        if (record.kind === 'replayTurn') record.result={...record.result,replayed:true}
        if (record.kind === 'undoRollbackTurn') record.result={...record.result,undoneRollback:true}
        next.dialogueRevision++
      }
    }
    return next
  }
  async function state(chatId, requestId, mutate) {
    return update(chatId,current=>{
      const record=recordOf(current,requestId)
      if (!record) throw new Error('找不到持久对话操作')
      mutate(record,current);record.updatedAt=now()
      return current
    },{source:'dialogue.command.state',touchUpdatedAt:false})
  }
  async function response(chatId, requestId) {
    const chat=await read(chatId),record=recordOf(chat,requestId)
    return record ? {command:publicRecord(record),view:await present(chat),...(record.result?{operationResult:structuredClone(record.result)}:{})} : null
  }
  async function rejectBeforeAcceptance(chat,envelope,hash,error) {
    await update(chat.id,current=>{
      const existing=recordOf(current,envelope.requestId)
      if(existing && existing.hash!==hash) throw new Error('同一请求身份对应了不同参数')
      if(!recordOf(current,envelope.requestId)) current.dialogueCommands={schema:1,entries:{...entries(current),[envelope.requestId]:{
        requestId:envelope.requestId,sessionId:chat.sessionId,kind:envelope.kind,target:envelope.target,hash,
        status:'failed',error:String(error.message || '操作未接受'),createdAt:now(),updatedAt:now()
      }}}
      return current
    },{source:'dialogue.command.state',touchUpdatedAt:false})
    return response(chat.id,envelope.requestId)
  }
  async function finish(chatId,requestId) {
    const chat=await read(chatId),record=recordOf(chat,requestId)
    if (!record || TERMINAL.has(record.status)) return response(chatId,requestId)
    if (['committed','projecting'].includes(record.status)) {
      try {
        if(recover) await recover(chatId)
        await project(chat.sessionId,chatId,record)
        await state(chatId,requestId,r=>{if(['committed','projecting'].includes(r.status)){r.status='completed';r.error='';r.completedAt=now()}})
      } catch {
        await state(chatId,requestId,r=>{if(!TERMINAL.has(r.status)){r.status='projecting';r.error='剧情已保存，原生上下文同步待恢复'}})
      }
    } else {
      // Phone-only kinds may carry durable evidence that the model call finished
      // (native compaction markers). Complete the receipt from that evidence, or
      // park it as 待核对; either way the model call is never re-sent.
      const verdict = await resolveUnknown(chatId, record)
      if (verdict?.status === 'succeeded') {
        await state(chatId,requestId,r=>{if(!TERMINAL.has(r.status)){
          r.status='completed';r.resultId='dialogue:'+requestId;r.error='';r.completedAt=now()
          if(verdict.result)r.result=structuredClone(verdict.result)
        }})
        return response(chatId,requestId)
      }
      if (verdict?.status === 'unknown') {
        await state(chatId,requestId,r=>{if(!TERMINAL.has(r.status)){
          r.status='interrupted';r.error=String(verdict.error || '上次操作结果未确认，待核对；不会自动重发模型请求')
        }})
        return response(chatId,requestId)
      }
      if(recover) await recover(chatId)
      await state(chatId,requestId,r=>{if(!TERMINAL.has(r.status)){r.status='interrupted';r.error='上次操作中断，未自动重发模型请求；请核对后手动重试'}})
    }
    return response(chatId,requestId)
  }
  async function resolveUnknown(chatId, record) {
    if (typeof resolve!=='function' || !record || TERMINAL.has(record.status)) return null
    try { return await resolve(await read(chatId), record) } catch { return null }
  }
  async function query(sessionId,requestId) {
    assertRequestId(requestId)
    const chat=await forSession(sessionId)
    if(!chat) throw new Error('会话不存在')
    const record=recordOf(chat,requestId)
    if(!record) return null
    if(record.sessionId!==sessionId) throw new Error('对话操作会话不匹配')
    const live=active.get(chat.id)
    if(live?.requestId===requestId) return response(chat.id,requestId)
    if(recovering.has(chat.id)) { await recovering.get(chat.id); return response(chat.id,requestId) }
    const job=finish(chat.id,requestId)
    recovering.set(chat.id,job)
    try { return await job } finally { if(recovering.get(chat.id)===job)recovering.delete(chat.id) }
  }
  async function run(sessionId,envelope,execute) {
    assertRequestId(envelope?.requestId)
    if(!KINDS.has(envelope.kind)) throw new Error('不支持的对话操作')
    const chat=await forSession(sessionId)
    if(!chat) throw new Error('会话不存在')
    if(envelope.target?.chatId!==chat.id || envelope.target?.sessionId!==sessionId) throw new Error('对话操作目标会话不匹配')
    const hash=digest([envelope.kind,envelope.target,envelope.payload??{}]),requestId=envelope.requestId
    const old=recordOf(chat,requestId)
    if(old && old.hash!==hash) throw new Error('同一请求身份对应了不同参数')
    const inflight=active.get(chat.id)
    if(inflight) {
      if(inflight.requestId!==requestId) return old ? query(sessionId,requestId) : rejectBeforeAcceptance(chat,envelope,hash,new Error('当前对话有未完成操作，请等待或查询结果'))
      if(inflight.hash!==hash) throw new Error('同一请求身份对应了不同参数')
      return inflight.promise
    }
    if(old) {
      if(old.hash!==hash) throw new Error('同一请求身份对应了不同参数')
      const live=active.get(chat.id)
      return live?.requestId===requestId ? live.promise : query(sessionId,requestId)
    }
    try { assertConversationWritable(chat) } catch(error) { return rejectBeforeAcceptance(chat,envelope,hash,error) }
    if(Object.values(chat.mobileResourceReceipts || {}).some(r => r.response?.status === 'projecting')) return rejectBeforeAcceptance(chat,envelope,hash,new Error('资源更新待同步，请先查询原资源操作'))
    if(inputReservations.has(sessionId)) return rejectBeforeAcceptance(chat,envelope,hash,new Error('前台输入正在进入队列，请等待完成'))
    let resolve,reject
    const promise=new Promise((done,fail)=>{resolve=done;reject=fail})
    // Attach a rejection observer immediately; the creator awaits this same promise.
    promise.catch(()=>{})
    active.set(chat.id,{requestId,hash,promise})
    void scope.run({chatId:chat.id,sessionId,requestId,kind:envelope.kind},async()=>{
      try {
        await update(chat.id,current=>{
          assertConversationWritable(current)
          if(Object.values(entries(current)).some(r=>!TERMINAL.has(r.status))) throw new Error('当前对话有待恢复操作，请先查询结果')
          if(isRunning(sessionId)) throw new Error('前台正在生成，请先停止')
          if(!isDeepStrictEqual(envelope.target,dialogueTarget(current,session(sessionId)))) throw new Error('操作目标已变化，请刷新核对后重试')
          current.dialogueCommands={schema:1,entries:{...entries(current),[requestId]:{requestId,sessionId,kind:envelope.kind,target:structuredClone(envelope.target),hash,status:'running',createdAt:now(),updatedAt:now()}}}
          return current
        },{source:'dialogue.command.state',touchUpdatedAt:false})
        const result=await execute()
        let after=await read(chat.id),record=recordOf(after,requestId)
        if(record?.status==='running') {
          // A body save can legitimately be a no-op. A failed/aborted model
          // replay without a foreground commit is not a successful new round.
          await state(chat.id,requestId,r=>{r.status=envelope.kind==='saveBodyEdit'?'completed':'interrupted';r.resultId='dialogue:'+requestId;r.error=r.status==='completed'?'':'操作未提交新剧情，请核对后手动重试'})
        }
        record=recordOf(await read(chat.id),requestId)
        if(result?.view) await state(chat.id,requestId,r=>{
          r.result={...(r.result||{}),...Object.fromEntries(['clearedInput','clearedIncompleteTurns','replayed','undoneRollback'].filter(k=>result.view[k]!==undefined).map(k=>[k,result.view[k]]))}
        })
        resolve(await finish(chat.id,requestId))
      } catch(error) {
        const record=recordOf(await read(chat.id),requestId)
        if(record && ['committed','projecting'].includes(record.status)) resolve(await finish(chat.id,requestId))
        else {
          const verdict=await resolveUnknown(chat.id,record)
          if(verdict?.status==='succeeded') { resolve(await finish(chat.id,requestId)); return }
          if(record && !TERMINAL.has(record.status)) {
            let recovered = true
            try { if(recover)await recover(chat.id) } catch { recovered = false }
            await state(chat.id,requestId,r=>{if(!TERMINAL.has(r.status)){
              r.status=recovered?'failed':'running'
              r.error=recovered?'操作失败，未自动重发；请核对后手动重试':'未提交操作的原正文恢复未完成，请查询原操作；暂不接收新输入'
            }})
          }
          if(record) resolve(await response(chat.id,requestId)); else resolve(await rejectBeforeAcceptance(chat,envelope,hash,error))
        }
      } finally { if(active.get(chat.id)?.requestId===requestId)active.delete(chat.id) }
    }).catch(reject)
    return promise
  }
  function assertInput(chat,message) {
    if(chat) assertConversationWritable(chat)
    if (Object.values(chat?.mobileResourceReceipts || {}).some(r => r.response?.status === 'projecting')) throw new Error('资源更新待同步，不自动恢复模型请求')
    const records=entries(chat)
    const pending=Object.values(records).find(r=>!TERMINAL.has(r.status))
    if(!pending) {
      // Terminal receipts end ownership, not the identity of queued commands.
      // Recovery must never turn an old inbox item into a fresh model request.
      const source=message?.source
      if (source?.kind==='user' && typeof source.rpcId==='string' && Object.hasOwn(records,source.rpcId) ||
          source?.kind==='plugin' && ['dsh-tavern-regen','dsh-tavern-replay'].includes(source.plugin)) {
        throw new Error('旧对话操作已失去执行归属，不自动恢复模型请求')
      }
      return
    }
    // A persisted inbox item is not authorization to restart a billable action.
    // Only this process's still-executing command may admit its own prompt;
    // restart recovery has no active owner and must restore/query instead.
    if (pending.status !== 'running' || active.get(chat.id)?.requestId !== pending.requestId) {
      throw new Error('上次对话操作仍待恢复或确认，不自动恢复模型请求')
    }
    if(pending.kind==='replayTurn' && message?.source?.kind==='user' && message.source.rpcId===pending.requestId) return
    if(pending.kind==='regenBody' && message?.source?.plugin==='dsh-tavern-regen' &&
      message.source.regenerationId===chat.regenRecovery?.id) return
    throw new Error('对话操作尚未确认，请先恢复或查询结果，再发送新消息')
  }
  return Object.freeze({run,query,admitInput,admitResource:(id,work)=>admitInput(id,work,true),decorateHeader,assertInput,target:dialogueTarget,context:()=>scope.getStore()})
}
