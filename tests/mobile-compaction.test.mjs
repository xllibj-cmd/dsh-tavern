import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDialogueCommands, dialogueTarget } from '../tavern-plugin/lib/domain/dialogue-commands.js'
import {
  MOBILE_COMPACTION_CHECKPOINT_LIMIT,
  createMobileCompaction,
  createMobileCompactionCheckpointStore,
} from '../tavern-plugin/lib/domain/mobile-compaction.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'

function nativeFixture(rounds = 3) {
  const session = { id: 's', seq: 0, events: [], surface: { nodes: [] } }
  session.eventAt = seq => Number.isInteger(seq) && seq >= 0 && seq < session.events.length ? session.events[seq] : undefined
  session.append = (type, data, intent) => {
    const event = { seq: session.events.length, type, data }
    if (intent?.surfaceOp !== undefined) event.surfaceOp = intent.surfaceOp
    if (intent?.sourceEventSeqs !== undefined) event.sourceEventSeqs = intent.sourceEventSeqs
    session.events.push(event)
    session.seq = session.events.length
    const op = intent?.surfaceOp?.op
    const messageLike = ['user/message', 'assistant/message', 'system/message', 'tool/result'].includes(type)
    if (op === 'replace') {
      const start = session.surface.nodes.indexOf(intent.surfaceOp.start ?? intent.surfaceOp.startSeq)
      const end = intent.surfaceOp.start === intent.surfaceOp.end ? start : session.surface.nodes.indexOf(intent.surfaceOp.end ?? intent.surfaceOp.endSeq)
      if (start < 0 || end < start) throw new Error('surface replace 目标无效')
      session.surface.nodes.splice(start, end - start + 1, event.seq)
    } else if (messageLike) session.surface.nodes.push(event.seq)
    return event
  }
  for (let turn = 1; turn <= rounds; turn++) {
    session.append('user/message', { id: 'u' + turn, turn, step: 1, role: 'user', content: [{ type: 'text', text: '输入' + turn }], source: { kind: 'user' } })
    session.append('assistant/message', { turn, step: 1, message: { id: 'a' + turn, role: 'assistant', content: [{ type: 'text', text: '正文' + turn }], source: { kind: 'model', provider: 'p', model: 'm' } } })
  }
  return session
}

function compactNative(native) {
  const shadowed = [...native.surface.nodes]
  const id = 'comp-' + native.events.length
  native.append('compaction/summary', { compactionId: id })
  native.append('compaction/end', { compactionId: id })
  native.append('user/message', { id: 'summary-' + id, role: 'user', content: [{ type: 'text', text: '摘要' }], source: { kind: 'plugin', plugin: 'dsh-compaction-basic', compactionId: id } },
    { surfaceOp: { op: 'replace', start: shadowed[0], end: shadowed.at(-1) }, sourceEventSeqs: shadowed })
}

async function harness(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'mobile-compaction-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const native = options.native || nativeFixture()
  const state = { runs: [], order: [] }
  const store = {
    async save(sessionId, record) {
      state.order.push('checkpoint.save')
      if (options.failCheckpointSave) throw new Error('disk write failed')
      state.checkpoint = structuredClone(record)
      return { bytes: Buffer.byteLength(JSON.stringify(record)) }
    },
    async load() { return state.checkpoint ? structuredClone(state.checkpoint) : null },
    async remove() { state.order.push('checkpoint.remove'); state.checkpoint = null },
  }
  const writes = []
  let db, commands, mobile
  const update = async (chatId, mutation, metadata) => {
    const saved = await db.update(chatId, mutation, metadata)
    writes.push({ source: metadata?.source, chat: saved === undefined ? null : structuredClone(saved) })
    return saved
  }
  let behavior = options.behavior || 'ok'
  let operationCount = 0
  async function compactionRun(sessionId, runOptions) {
    state.runs.push(runOptions)
    operationCount++
    const before = native.events.length
    const operation = { id: 'op-' + operationCount, status: 'running', reason: 'manual', startedAt: Date.now(),
      foregroundSessionId: sessionId, backgroundSessionId: '', rounds: ['1', '2'], branch: 'b', revision: 1,
      foreground: { status: 'dispatching', before }, background: { status: 'skipped' } }
    const write = foreground => update('c', current => {
      current.contextCompaction = { ...(current.contextCompaction || {}), operation: structuredClone({ ...operation, foreground }) }
      return current
    }, { source: 'compaction.server' })
    await write(operation.foreground)
    if (behavior === 'throw-immediately') throw new Error('后台任务刚开始，请稍后重试压缩')
    if (behavior === 'hang-before-model') return new Promise(() => {})
    if (behavior === 'fail-foreground') {
      const failed = { status: 'failed', message: '模型返回错误' }
      await write(failed)
      return { ...operation, status: 'failed', foreground: failed, background: { status: 'skipped' } }
    }
    compactNative(native)
    if (behavior === 'hang-after-model') return new Promise(() => {})
    const foreground = { status: 'succeeded', after: native.seq, message: '压缩完成' }
    await write(foreground)
    return { ...operation, status: 'completed', completedAt: Date.now(), foreground, background: { status: 'skipped' } }
  }
  function start() {
    commands = createDialogueCommands({
      read: id => db.read(id), forSession: async id => (id === 's' ? await db.read('c') : null),
      update, session: () => native, isRunning: () => false,
      project: async () => {}, recover: async () => {},
      present: async chat => ({ chatId: chat.id, rounds: (chat.messages || []).length, contextCompaction: chat.contextCompaction || null }),
      resolve: (chat, record) => mobile.resolve(chat, record),
    })
    mobile = createMobileCompaction({
      readChat: id => db.read(id), chatForSession: async id => (id === 's' ? await db.read('c') : null),
      updateChat: update, session: id => (id === 's' ? native : null), flush: async () => {},
      compaction: { run: compactionRun }, checkpoint: store, lock: async (id, work) => work(),
      space: options.space, usage: options.usage,
      policy: async () => options.policy || { mode: 'manual', rounds: 20, percent: 80, retainRounds: 10, revision: 0 },
      ...(options.checkpointLimit ? { limit: options.checkpointLimit } : {}),
    })
  }
  db = createChatPersistence({ store: createChatJournalStore({ dataRoot: root }), decorateHeader: (...args) => commands?.decorateHeader(...args) })
  start()
  await db.write({ id: 'c', sessionId: 's', mode: 'story', cardPath: '/cards/main.png',
    timeline: { schemaVersion: 1, branchId: 'b', revision: 1, checkpoints: [], participants: {}, operations: {}, updatedAt: 1 },
    messages: [1, 1, 2, 2, 3, 3].flatMap((turn, index) => index % 2 === 0
      ? { role: 'user', turn, text: '输入' + turn }
      : { role: 'assistant', turn, text: '正文' + turn }),
    nativeCommits: { 1: { requestId: 'seed-1' }, 2: { requestId: 'seed-2' }, 3: { requestId: 'seed-3' } },
    suppressedDshTurns: [], worldBookReads: { '/books/lore.json': 7 } })
  const request = async (requestId, kind) => ({ requestId, kind, target: dialogueTarget(await db.read('c'), native), payload: {} })
  return {
    root, db, native, state, writes, get commands() { return commands }, get mobile() { return mobile },
    set behavior(value) { behavior = value },
    request, restart: start,
    compact: async (requestId, kind = 'compactContext') => commands.run('s', { requestId, kind, target: dialogueTarget(await db.read('c'), native), payload: {} },
      () => (kind === 'restoreContext'
        ? mobile.restore({ sessionId: 's', chatId: 'c', requestId })
        : mobile.compact({ sessionId: 's', chatId: 'c', requestId }))),
  }
}

test('successful compact persists the checkpoint before the model call and commits receipt with status in one transaction', async t => {
  const h = await harness(t)
  const response = await h.compact('r1')
  assert.equal(response.command.status, 'completed', response.command.error)
  assert.ok(h.state.order.includes('checkpoint.save'))
  assert.ok(h.state.order.indexOf('checkpoint.save') < h.state.runs.length, 'checkpoint must be saved before the compaction runner')
  assert.deepEqual(h.state.runs[0], { manual: true, phone: true, sides: ['foreground'], signal: undefined })
  const chat = await h.db.read('c')
  assert.equal(chat.dialogueCommands.entries.r1.status, 'completed')
  assert.equal(chat.mobileCompaction.lastCompact.requestId, 'r1')
  assert.equal(chat.mobileCompaction.lastCompact.operation.foreground.status, 'succeeded')
  assert.equal(chat.mobileCompaction.lastCompact.operation.background.status, 'skipped')
  assert.ok(Number.isInteger(chat.mobileCompaction.lastCompact.summaryNodeSeq))
  assert.deepEqual(chat.mobileCompaction.postCompactTarget, dialogueTarget(chat, h.native))
  assert.equal(response.operationResult.compacted, true)
  // The per-side receipt and the committed status share the compaction.mobile transaction.
  const commit = h.writes.find(write => write.source === 'compaction.mobile')
  assert.ok(commit, 'compaction.mobile commit write missing')
  assert.equal(commit.chat.dialogueCommands.entries.r1.status, 'committed')
  assert.equal(commit.chat.mobileCompaction.lastCompact.requestId, 'r1')
})

test('checkpoint write failure aborts before the model call and keeps the previous checkpoint', async t => {
  const h = await harness(t)
  await h.compact('first')
  const previous = structuredClone(h.state.checkpoint)
  const failing = await harness(t, { failCheckpointSave: true })
  await assert.rejects(failing.mobile.compact({ sessionId: 's', chatId: 'c', requestId: 'r1' }), /恢复点写入失败.*未发起模型请求/)
  assert.equal(failing.state.runs.length, 0)
  const response = await failing.compact('r2')
  assert.equal(response.command.status, 'failed')
  assert.equal(failing.state.runs.length, 0)
  assert.equal(h.state.checkpoint.requestId, previous.requestId)
})

test('crash after the model call: query completes the receipt from native evidence without a second model call', async t => {
  const h = await harness(t, { behavior: 'hang-after-model' })
  const started = h.compact('r1')
  for (let n = 0; n < 200 && !h.native.events.some(event => event.type === 'compaction/summary'); n++) await new Promise(done => setTimeout(done, 5))
  for (let n = 0; n < 100 && !(await h.db.read('c')).dialogueCommands?.entries?.r1; n++) await new Promise(done => setTimeout(done, 5))
  h.restart()
  const done = await h.commands.query('s', 'r1')
  assert.equal(done.command.status, 'completed', done.command.error)
  assert.equal(done.operationResult.compacted, true)
  assert.equal(h.state.runs.length, 1, 'the model call must never be re-sent')
  const chat = await h.db.read('c')
  assert.equal(chat.dialogueCommands.entries.r1.status, 'completed')
  assert.equal(chat.mobileCompaction.lastCompact.requestId, 'r1')
  assert.ok(h.writes.some(write => write.source === 'compaction.mobile'))
  void started
})

test('unknown evidence stays interrupted with 待核对 and no auto re-run', async t => {
  const h = await harness(t, { behavior: 'hang-before-model' })
  const started = h.compact('r1')
  for (let n = 0; n < 100 && !(await h.db.read('c')).dialogueCommands?.entries?.r1; n++) await new Promise(done => setTimeout(done, 5))
  h.restart()
  const done = await h.commands.query('s', 'r1')
  assert.equal(done.command.status, 'interrupted')
  assert.match(done.command.error, /待核对/)
  assert.equal(h.state.runs.length, 1)
  void started
})

test('a compaction failure with only an old succeeded operation is never falsely completed', async t => {
  const h = await harness(t)
  await h.compact('r1')
  h.behavior = 'throw-immediately'
  const response = await h.compact('r2')
  assert.equal(response.command.status, 'failed')
  assert.equal(h.state.runs.length, 2)
  const chat = await h.db.read('c')
  assert.equal(chat.mobileCompaction.lastCompact.requestId, 'r1')
  assert.equal(chat.dialogueCommands.entries.r2.status, 'failed')
})

test('foreground compaction failure fails the command, keeps the checkpoint and never records a receipt', async t => {
  const h = await harness(t, { behavior: 'fail-foreground' })
  const response = await h.compact('r1')
  assert.equal(response.command.status, 'failed')
  assert.equal(h.state.runs.length, 1)
  assert.equal(h.state.checkpoint.requestId, 'r1', 'checkpoint stays for a retry')
  const chat = await h.db.read('c')
  assert.equal(chat.mobileCompaction, undefined)
  assert.equal(chat.contextCompaction.operation.foreground.status, 'failed')
  assert.equal(chat.dialogueCommands.entries.r1.status, 'failed')
})

test('restore rebuilds the pre-compaction context only while the target is unchanged', async t => {
  const h = await harness(t)
  const before = structuredClone(await h.db.read('c'))
  const checkpointNodes = [...h.native.surface.nodes]
  await h.compact('r1')
  assert.notDeepEqual(h.native.surface.nodes, checkpointNodes)
  const response = await h.compact('r2', 'restoreContext')
  assert.equal(response.command.status, 'completed', response.command.error)
  assert.equal(response.operationResult.restoredContext, true)
  assert.equal(response.operationResult.fromRequestId, 'r1')
  const chat = await h.db.read('c')
  assert.equal(chat.mobileCompaction.restoredAt > 0, true)
  assert.equal(chat.mobileCompaction.restoredBy, 'r2')
  assert.deepEqual(chat.messages, before.messages)
  assert.equal(chat.cardPath, before.cardPath)
  assert.deepEqual(chat.worldBookReads, before.worldBookReads)
  assert.deepEqual(chat.nativeCommits, before.nativeCommits)
  assert.deepEqual(chat.suppressedDshTurns, before.suppressedDshTurns)
  assert.equal(chat.timeline.revision, before.timeline.revision + 1)
  assert.ok((Number(chat.dialogueRevision) || 0) > (Number(before.dialogueRevision) || 0))
  assert.equal(h.native.surface.nodes.length, checkpointNodes.length)
  assert.ok(!h.native.surface.nodes.includes(chat.mobileCompaction.lastCompact.summaryNodeSeq))
  assert.equal(h.state.checkpoint, null, 'restore consumes the checkpoint')
  const restore = h.writes.find(write => write.source === 'compaction.restore')
  assert.equal(restore.chat.dialogueCommands.entries.r2.status, 'committed')
  assert.ok(restore.chat.mobileCompaction.restoredAt)
  // A second restore is refused: the checkpoint is gone and the state advanced.
  const again = await h.compact('r3', 'restoreContext')
  assert.equal(again.command.status, 'failed')
})

test('restore is rejected after an edit or branch change and the checkpoint is kept', async t => {
  const h = await harness(t)
  await h.compact('r1')
  const saved = structuredClone(h.state.checkpoint)
  await h.db.update('c', current => { current.messages.at(-1).text = '编辑后的正文'; return current }, { source: 'foreground.body-edit' })
  const edited = await h.compact('r2', 'restoreContext')
  assert.equal(edited.command.status, 'failed')
  assert.equal(h.state.checkpoint.requestId, saved.requestId, 'checkpoint must be kept on rejection')
  const chat = await h.db.read('c')
  assert.equal(chat.mobileCompaction.restoredAt, null)
  assert.ok(h.native.surface.nodes.includes(chat.mobileCompaction.lastCompact.summaryNodeSeq))
})

test('a stale restore envelope after a second compaction is rejected; the fresh envelope restores only the latest checkpoint', async t => {
  const h = await harness(t)
  await h.compact('r1')
  const stale = { requestId: 'stale', kind: 'restoreContext', target: structuredClone((await h.db.read('c')).mobileCompaction.postCompactTarget), payload: {} }
  await h.compact('r2')
  assert.equal(h.state.checkpoint.requestId, 'r2', 'only the latest checkpoint is kept')
  const rejected = await h.commands.run('s', stale, () => assert.fail('must not execute'))
  assert.equal(rejected.command.status, 'failed')
  assert.match(rejected.command.error, /目标.*变化/)
  const restored = await h.compact('r3', 'restoreContext')
  assert.equal(restored.command.status, 'completed', restored.command.error)
  assert.equal(restored.operationResult.fromRequestId, 'r2')
})

test('checkpoint cap and disk-space precheck fail before the model call and keep the previous checkpoint', async t => {
  const limited = await harness(t, { checkpointLimit: 64 })
  await assert.rejects(limited.mobile.compact({ sessionId: 's', chatId: 'c', requestId: 'cap' }), /超过.*上限.*未发起模型请求/)
  assert.equal(limited.state.runs.length, 0)
  let freeSpace = 1 << 30
  const spaced = await harness(t, { space: async () => freeSpace })
  await spaced.compact('seed')
  freeSpace = 1024
  await assert.rejects(spaced.mobile.compact({ sessionId: 's', chatId: 'c', requestId: 'space' }), /磁盘剩余空间不足.*未发起模型请求/)
  assert.equal(spaced.state.runs.length, 1)
  assert.equal(spaced.state.checkpoint.requestId, 'seed')
  assert.equal(MOBILE_COMPACTION_CHECKPOINT_LIMIT, 150 * 1024 * 1024)
})

test('preview reports scope, model-call notice and restorable checkpoint', async t => {
  const h = await harness(t, { usage: async () => ({ percent: 87 }) })
  const before = await h.mobile.preview('s')
  assert.equal(before.preview.available, true)
  assert.equal(before.preview.totalRounds, 3)
  assert.equal(before.preview.retainedRounds, 2)
  assert.equal(before.preview.roundsToSummarize, 1)
  assert.equal(before.preview.estimatedUsagePercent, 87)
  assert.equal(before.preview.modelCall, true)
  assert.equal(before.restorable, null)
  assert.deepEqual(before.dialogueTarget, dialogueTarget(await h.db.read('c'), h.native))
  await h.compact('r1')
  const after = await h.mobile.preview('s')
  assert.equal(after.restorable.requestId, 'r1')
  assert.equal(after.restorable.targetUnchanged, true)
})

test('file checkpoint store keeps one durable record per session within the cap', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mobile-compaction-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createMobileCompactionCheckpointStore({ dataRoot: root, now: () => 42, limit: 128 })
  await store.save('s1', { version: 1, requestId: 'a', nodes: [1, 2] })
  await store.save('s1', { version: 1, requestId: 'b', nodes: [3] })
  await store.save('s2', { version: 1, requestId: 'c', nodes: [] })
  assert.equal((await store.load('s1')).requestId, 'b')
  assert.equal((await store.load('s2')).requestId, 'c')
  assert.equal((await store.load('missing')), null)
  await store.remove('s1')
  assert.equal(await store.load('s1'), null)
  await assert.rejects(store.save('s1', { version: 1, requestId: 'big', text: 'x'.repeat(256) }), /超过/)
})
