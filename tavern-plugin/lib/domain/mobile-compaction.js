import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { compactionPolicy, storyRoundKeys } from './auto-compaction.js'
import { isCompactionCheckpoint } from './compaction-checkpoint.js'
import { dialogueTarget } from './dialogue-commands.js'
import { sessionEvents } from './session-events.js'
import { preflightSurfaceRestore, restoreSurface } from './surface-restoration.js'

/** One restore checkpoint per session; the payload is capped data, never code. */
export const MOBILE_COMPACTION_CHECKPOINT_LIMIT = 150 * 1024 * 1024
const SPACE_MARGIN = 16 * 1024 * 1024

function message(error) { return String(error?.message || error || '') }
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {} }
function jsonBytes(value) { return Buffer.byteLength(JSON.stringify(value), 'utf8') }

/** Durable single-slot checkpoint store: one file per session, atomic replace. */
export function createMobileCompactionCheckpointStore({ dataRoot, now = Date.now, limit = MOBILE_COMPACTION_CHECKPOINT_LIMIT }) {
  const directory = path.join(dataRoot, 'mobile-compaction')
  const fileOf = sessionId => path.join(directory, encodeURIComponent(String(sessionId || '')) + '.json')
  async function ensureDirectory() { await mkdir(directory, { recursive: true }) }
  return Object.freeze({
    async save(sessionId, record) {
      if (!object(record).requestId) throw new Error('恢复点缺少请求身份')
      const bytes = jsonBytes(record)
      if (bytes > limit) throw new Error(`恢复点 ${bytes} 字节超过 ${limit} 字节上限`)
      await ensureDirectory()
      const target = fileOf(sessionId), temporary = target + '.tmp-' + randomUUID()
      try {
        await writeFile(temporary, JSON.stringify({ ...record, bytes, savedAt: now() }))
        await rename(temporary, target)
      } finally { await rm(temporary, { force: true }).catch(() => {}) }
      return { bytes }
    },
    async load(sessionId) {
      try { return JSON.parse(await readFile(fileOf(sessionId), 'utf8')) }
      catch (cause) { if (cause.code === 'ENOENT') return null; throw new Error('压缩恢复点读取失败，已保留原文件', { cause }) }
    },
    async remove(sessionId) { await rm(fileOf(sessionId), { force: true }) },
    async usage() {
      try {
        const names = await readdir(directory)
        let total = 0
        for (const name of names) total += Number((await stat(path.join(directory, name))).size) || 0
        return total
      } catch { return 0 }
    }
  })
}

/** Manual phone compaction with a durable pre-compaction restore checkpoint.
 *  Wraps the existing compaction machinery (auto/agent compaction); it never
 *  summarizes anything itself and never re-sends a model call after a crash. */
export function createMobileCompaction(deps) {
  const {
    readChat, chatForSession, updateChat, session, flush,
    compaction, checkpoint, lock, space, policy, usage, now = Date.now,
    limit = MOBILE_COMPACTION_CHECKPOINT_LIMIT,
  } = deps
  if (typeof readChat !== 'function' || typeof chatForSession !== 'function' || typeof updateChat !== 'function' ||
    typeof session !== 'function' || typeof compaction?.run !== 'function' ||
    typeof checkpoint?.save !== 'function' || typeof checkpoint?.load !== 'function') {
    throw new Error('手机上下文压缩缺少必需依赖')
  }
  const cap = Number(limit) > 0 ? Number(limit) : MOBILE_COMPACTION_CHECKPOINT_LIMIT

  function eventsOf(nativeSession) { return sessionEvents(nativeSession) }
  function eventAt(nativeSession, events, seq) {
    if (typeof nativeSession.eventAt === 'function') return nativeSession.eventAt(seq)
    return Number.isSafeInteger(seq) && seq >= 0 && seq < events.length ? events[seq] : undefined
  }
  /** Same completion markers index.js trusts for autoCompaction recovery. */
  function compactionEvidence(events, before) {
    if (!Number.isSafeInteger(before)) return false
    const tail = events.filter(event => event?.seq >= before)
    const summary = tail.find(event => event.type === 'compaction/summary')
    if (!summary?.data?.compactionId) return false
    const completed = tail.some(event => event.type === 'compaction/end' &&
      event.data?.compactionId === summary.data.compactionId && !event.data?.error)
    const replaced = tail.some(event => event.type === 'user/message' && event.surfaceOp?.op === 'replace' &&
      event.data?.source?.compactionId === summary.data.compactionId)
    return completed && replaced
  }
  function summaryNodeOf(nativeSession) {
    const events = eventsOf(nativeSession)
    for (const seq of [...(nativeSession.surface?.nodes || [])].reverse()) {
      if (isCompactionCheckpoint(eventAt(nativeSession, events, seq))) return seq
    }
    return null
  }
  function receiptOf(operation) {
    if (!object(operation).id) return { status: 'completed', foreground: { status: 'skipped', message: '没有可压缩的历史' }, background: { status: 'skipped' } }
    return {
      id: operation.id, status: operation.status, reason: operation.reason,
      startedAt: operation.startedAt, completedAt: operation.completedAt,
      foregroundSessionId: operation.foregroundSessionId, backgroundSessionId: operation.backgroundSessionId || '',
      rounds: Array.isArray(operation.rounds) ? [...operation.rounds] : [],
      foreground: { status: operation.foreground?.status, message: operation.foreground?.message || '' },
      background: { status: operation.background?.status || 'skipped', message: operation.background?.message || '' },
      ...(operation.afterPercent !== undefined ? { afterPercent: operation.afterPercent } : {}),
    }
  }
  function buildCheckpoint(chat, nativeSession, requestId) {
    const events = eventsOf(nativeSession)
    const nodes = Array.isArray(nativeSession.surface?.nodes) ? [...nativeSession.surface.nodes] : []
    const nodeEvents = nodes.map(seq => {
      const event = eventAt(nativeSession, events, seq)
      if (!event) throw new Error('原生上下文缺少恢复点所需记录，已取消压缩')
      return {
        seq: event.seq, type: event.type, data: structuredClone(event.data),
        ...(event.surfaceOp !== undefined ? { surfaceOp: structuredClone(event.surfaceOp) } : {}),
        ...(event.sourceEventSeqs !== undefined ? { sourceEventSeqs: [...event.sourceEventSeqs] } : {}),
      }
    })
    return {
      version: 1, requestId, sessionId: chat.sessionId, chatId: chat.id, createdAt: now(),
      branch: chat.timeline?.branchId || '', chatRevision: Number(chat.timeline?.revision) || 0,
      commandRevision: Number(chat.dialogueRevision) || 0,
      nativeSeq: events.length, ...(Number.isFinite(Number(nativeSession.seq)) ? { sessionSeq: Number(nativeSession.seq) } : {}),
      nodes, events: nodeEvents, contextCompactionBefore: structuredClone(chat.contextCompaction || {}),
      operationBefore: object(chat.contextCompaction).operation
        ? { id: chat.contextCompaction.operation.id, status: chat.contextCompaction.operation.status } : null,
    }
  }
  function checkpointBytes(record) {
    try { return jsonBytes(record) } catch { throw new Error('压缩前上下文快照包含无法保存的数据，已取消压缩') }
  }
  async function writeCompactReceipt({ chatId, requestId, operation, checkpointInfo }) {
    const afterChat = await readChat(chatId), nativeSession = session(afterChat.sessionId)
    const receipt = { requestId, at: now(), operation: receiptOf(operation),
      checkpoint: { requestId, nativeSeq: checkpointInfo?.nativeSeq ?? null, bytes: checkpointInfo?.bytes ?? null },
      summaryNodeSeq: nativeSession ? summaryNodeOf(nativeSession) : null }
    await updateChat(chatId, current => {
      current.mobileCompaction = { version: 1, lastCompact: receipt, postCompactTarget: dialogueTarget(current, nativeSession), restoredAt: null }
      return current
    }, { source: 'compaction.mobile', dialogueResult: { compacted: true, compaction: receipt } })
    // The commit transaction above bumps dialogueRevision; the restore gate
    // compares the post-commit story target, so capture it once it is final.
    await updateChat(chatId, current => {
      if (object(current.mobileCompaction).lastCompact?.requestId !== requestId) return undefined
      current.mobileCompaction = { ...current.mobileCompaction, postCompactTarget: dialogueTarget(current, session(current.sessionId) || nativeSession) }
      return current
    }, { source: 'compaction.mobile.target' })
    return receipt
  }
  function assertCompactableChat(chat, sessionId) {
    if (!chat || chat.sessionId !== sessionId) throw new Error('找不到当前对话')
    if (!['story', 'script'].includes(chat.mode)) throw new Error('仅剧情会话支持上下文压缩')
  }

  async function compact({ sessionId, chatId, requestId, signal }) {
    {
      const chat = await readChat(chatId)
      assertCompactableChat(chat, sessionId)
      const nativeSession = session(sessionId)
      if (!nativeSession) throw new Error('无法访问原生会话，请先打开本局再压缩')
      // 1) Restore checkpoint first: any failure here must happen before the model call.
      const record = buildCheckpoint(chat, nativeSession, requestId)
      const bytes = checkpointBytes(record)
      if (bytes > cap) throw new Error(`压缩前上下文快照约 ${Math.round(bytes / 1048576)} MiB，超过 ${Math.round(cap / 1048576)} MiB 上限；已取消，未发起模型请求，原恢复点保持不变`)
      if (typeof space === 'function') {
        const free = await space()
        if (Number.isFinite(free) && free < bytes + Math.min(SPACE_MARGIN, cap)) {
          throw new Error(`磁盘剩余空间不足（约 ${Math.max(0, Math.round(free / 1048576))} MiB 可用），已取消压缩，未发起模型请求；原恢复点保持不变`)
        }
      }
      let saved
      try { saved = await checkpoint.save(sessionId, record) } catch (error) {
        throw new Error('压缩前恢复点写入失败，已取消，未发起模型请求；原恢复点保持不变：' + message(error))
      }
      record.bytes = saved?.bytes ?? bytes
      // 2) Manual compaction through the existing machinery; phone runs foreground-only.
      const operation = await compaction.run(sessionId, { manual: true, phone: true, sides: ['foreground'], signal })
      if (object(operation).foreground?.status === 'failed') {
        throw new Error('上下文压缩失败：' + (operation.foreground.message || '前台压缩未完成') + '；恢复点已保留')
      }
      // 3) One transaction carries the per-side receipt and the committed status.
      await writeCompactReceipt({ chatId, requestId, operation, checkpointInfo: { requestId, nativeSeq: record.nativeSeq, bytes: record.bytes } })
      return { view: { compacted: true } }
    }
  }

  function restorableState(chat, saved) {
    const state = object(chat.mobileCompaction)
    const last = object(state.lastCompact)
    if (!last.requestId || state.restoredAt || last.summaryNodeSeq === null || last.summaryNodeSeq === undefined) return null
    if (chat.dialogueCommands?.entries?.[last.requestId]?.status !== 'completed') return null
    if (!saved || saved.requestId !== last.requestId) return null
    return { requestId: last.requestId, compactedAt: last.at, summaryNodeSeq: last.summaryNodeSeq }
  }
  async function commitRestore({ chatId, requestId, saved, fromRequestId }) {
    const current = await readChat(chatId), nativeSession = session(current.sessionId)
    await updateChat(chatId, chat => {
      chat.timeline = { ...chat.timeline, revision: (Number(chat.timeline?.revision) || 0) + 1, updatedAt: now() }
      chat.mobileCompaction = { ...object(chat.mobileCompaction), restoredAt: now(), restoredBy: requestId,
        restoredNodes: nativeSession ? [...(nativeSession.surface?.nodes || [])] : [] }
      if (object(saved.contextCompactionBefore).sessionId !== undefined || Object.keys(object(saved.contextCompactionBefore)).length) {
        chat.contextCompaction = structuredClone(saved.contextCompactionBefore)
      } else delete chat.contextCompaction
      return chat
    }, { source: 'compaction.restore', dialogueResult: { restoredContext: true, fromRequestId } })
  }

  async function restore({ sessionId, chatId, requestId }) {
    const work = async () => {
      const chat = await readChat(chatId)
      if (!chat || chat.sessionId !== sessionId) throw new Error('找不到当前对话')
      const state = object(chat.mobileCompaction)
      const last = object(state.lastCompact)
      if (!last.requestId || !state.postCompactTarget) throw new Error('没有可恢复的压缩前上下文')
      if (state.restoredAt) throw new Error('压缩前上下文已恢复过，请先完成新的压缩')
      if (chat.dialogueCommands?.entries?.[last.requestId]?.status !== 'completed') throw new Error('最近一次压缩尚未确认完成，不能恢复')
      const saved = await checkpoint.load(sessionId)
      const restorable = restorableState(chat, saved)
      if (!restorable) throw new Error('找不到这次压缩的恢复点，不能恢复')
      const nativeSession = session(sessionId)
      if (!nativeSession) throw new Error('无法访问原生会话，请先打开本局再恢复')
      // Any send/edit/rollback/second compaction moves the story target; keep the checkpoint then.
      if (!isDeepStrictEqual(dialogueTarget(chat, nativeSession), state.postCompactTarget)) {
        throw new Error('压缩后剧情或上下文已有变化（发送、编辑、回退或再次压缩），不能恢复压缩前上下文；恢复点已保留')
      }
      const events = eventsOf(nativeSession)
      if (!saved.nodes.every(seq => eventAt(nativeSession, events, seq))) {
        throw new Error('压缩前上下文的原生记录已被清理，无法安全恢复；恢复点已保留')
      }
      try { preflightSurfaceRestore(nativeSession, saved.nodes) } catch (error) {
        throw new Error('压缩前上下文无法安全恢复：' + message(error) + '；恢复点已保留')
      }
      restoreSurface(nativeSession, saved.nodes)
      if (typeof flush === 'function') await flush(nativeSession)
      await commitRestore({ chatId, requestId, saved, fromRequestId: last.requestId })
      await checkpoint.remove(sessionId).catch(() => {})
      return { view: { restoredContext: true } }
    }
    // No compaction machinery runs inside, so the exclusive lock is safe here:
    // it closes the narrow window against a queued automatic compaction.
    return typeof lock === 'function' ? lock(chatId, work) : work()
  }

  /** Crash recovery for query(): verdicts only; never schedules a model call. */
  async function resolve(chat, record) {
    if (!chat || !record || !['compactContext', 'restoreContext'].includes(record.kind)) return null
    if (record.kind === 'restoreContext') return resolveRestore(chat, record)
    const state = object(chat.mobileCompaction)
    // Idempotent re-entry: the receipt may already be durable from an earlier resolve.
    if (state.lastCompact?.requestId === record.requestId) {
      return { status: 'succeeded', result: { compacted: true, compaction: state.lastCompact } }
    }
    const operation = object(object(chat.contextCompaction).operation)
    const succeeded = async () => {
      const saved = await checkpoint.load(chat.sessionId).catch(() => null)
      const info = saved?.requestId === record.requestId ? saved : { requestId: record.requestId, nativeSeq: null, bytes: saved?.bytes ?? null }
      const receipt = await writeCompactReceipt({ chatId: chat.id, requestId: record.requestId, operation, checkpointInfo: info })
      return { status: 'succeeded', result: { compacted: true, compaction: receipt } }
    }
    if (operation.foregroundSessionId !== chat.sessionId) {
      return { status: 'unknown', error: '找不到这次压缩的执行记录，结果待核对；不会自动重发模型请求' }
    }
    const saved = await checkpoint.load(chat.sessionId).catch(() => null)
    const before = object(saved).operationBefore
    const freshOperation = !before?.id || operation.id !== before.id
    const timely = Number.isFinite(operation.startedAt) && Number.isFinite(record.createdAt)
      ? operation.startedAt >= record.createdAt - 1000 : false
    if (!freshOperation && !timely) {
      return { status: 'unknown', error: '找不到这次压缩的执行记录，结果待核对；不会自动重发模型请求' }
    }
    if (operation.foreground?.status === 'succeeded') return await succeeded().catch(() => ({ status: 'unknown', error: '压缩结果记录写入失败，待核对；不会自动重发模型请求' }))
    if (operation.foreground?.status === 'dispatching' && Number.isSafeInteger(operation.foreground.before)) {
      const nativeSession = session(chat.sessionId)
      if (nativeSession && compactionEvidence(eventsOf(nativeSession), operation.foreground.before)) {
        return await succeeded().catch(() => ({ status: 'unknown', error: '压缩结果记录写入失败，待核对；不会自动重发模型请求' }))
      }
      return { status: 'unknown', error: '上次压缩的模型结果未确认，待核对；不会自动重发模型请求' }
    }
    return { status: 'unknown', error: '上次压缩尚未开始生成摘要，结果待核对；不会自动重发模型请求' }
  }
  async function resolveRestore(chat, record) {
    const state = object(chat.mobileCompaction)
    if (state.restoredAt && state.restoredBy === record.requestId) {
      return { status: 'succeeded', result: { restoredContext: true, fromRequestId: state.lastCompact?.requestId } }
    }
    const last = object(state.lastCompact)
    if (!last.requestId || state.restoredAt) return { status: 'unknown', error: '找不到这次恢复的执行记录，待核对；不会自动重发模型请求' }
    if (!Number.isSafeInteger(last.summaryNodeSeq)) return { status: 'unknown', error: '这次压缩没有可核对的摘要节点，待核对；不会自动重发模型请求' }
    const saved = await checkpoint.load(chat.sessionId).catch(() => null)
    if (!saved || saved.requestId !== last.requestId || !Array.isArray(saved.nodes)) {
      return { status: 'unknown', error: '找不到这次恢复使用的恢复点，待核对；不会自动重发模型请求' }
    }
    const nativeSession = session(chat.sessionId)
    if (!nativeSession) return { status: 'unknown', error: '无法访问原生会话，恢复结果待核对' }
    const nodes = [...(nativeSession.surface?.nodes || [])]
    const summaryGone = !nodes.includes(last.summaryNodeSeq)
    if (summaryGone && nodes.length === saved.nodes.length) {
      try {
        await commitRestore({ chatId: chat.id, requestId: record.requestId, saved, fromRequestId: last.requestId })
        await checkpoint.remove(chat.sessionId).catch(() => {})
        return { status: 'succeeded', result: { restoredContext: true, fromRequestId: last.requestId } }
      } catch { return { status: 'unknown', error: '恢复结果记录写入失败，待核对；不会自动重发模型请求' } }
    }
    return { status: 'unknown', error: '上次恢复的原生上下文未确认完成，待核对；不会自动重发模型请求' }
  }

  /** Read-only preview for the phone confirm dialog. */
  async function preview(sessionId) {
    const chat = await chatForSession(sessionId)
    if (!chat) throw new Error('会话不存在')
    const nativeSession = session(sessionId) || null
    const saved = await checkpoint.load(sessionId).catch(() => null)
    const restorable = restorableState(chat, saved)
    const restorableWithTarget = restorable ? {
      ...restorable,
      targetUnchanged: Boolean(nativeSession && isDeepStrictEqual(dialogueTarget(chat, nativeSession), chat.mobileCompaction?.postCompactTarget)),
    } : null
    let value = null
    try { value = compactionPolicy(typeof policy === 'function' ? await policy() : {}) } catch (error) {
      return { preview: { available: false, reason: message(error) }, restorable: restorableWithTarget,
        dialogueTarget: dialogueTarget(chat, nativeSession) }
    }
    const rounds = storyRoundKeys(chat)
    const retained = Math.min(value.retainRounds, Math.max(0, rounds.length - 1))
    const summarize = Math.max(0, rounds.length - retained)
    let percent = null
    if (typeof usage === 'function') {
      try { const measured = await usage(sessionId); if (Number.isFinite(measured?.percent)) percent = measured.percent } catch { /* advisory */ }
    }
    return {
      preview: { available: true, mode: value.mode, totalRounds: rounds.length, roundsToSummarize: summarize,
        retainedRounds: retained, estimatedUsagePercent: percent, modelCall: summarize > 0 },
      restorable: restorableWithTarget,
      dialogueTarget: dialogueTarget(chat, nativeSession),
    }
  }

  return Object.freeze({ compact, restore, resolve, preview })
}
