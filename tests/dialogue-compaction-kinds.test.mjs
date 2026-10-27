import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDialogueCommands, dialogueTarget } from '../tavern-plugin/lib/domain/dialogue-commands.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'

async function harness(t, { resolve } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dialogue-compaction-kinds-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const session = { id: 's', events: [], surface: { nodes: [] } }
  let db, commands
  const start = () => {
    commands = createDialogueCommands({
      read: id => db.read(id), forSession: async id => (id === 's' ? await db.read('c') : null),
      update: (...args) => db.update(...args), session: () => session, isRunning: () => false,
      project: async () => {}, recover: async () => {}, present: async chat => ({ chatId: chat.id }),
      ...(resolve ? { resolve } : {}),
    })
    return commands
  }
  db = createChatPersistence({ store: createChatJournalStore({ dataRoot: root }), decorateHeader: (...args) => commands?.decorateHeader(...args) })
  start()
  await db.write({ id: 'c', sessionId: 's', mode: 'story',
    timeline: { schemaVersion: 1, branchId: 'b', revision: 3, checkpoints: [], participants: {}, operations: {}, updatedAt: 1 },
    messages: [{ role: 'user', turn: 1, text: '输入' }, { role: 'assistant', turn: 1, text: '正文' }] })
  return { db, session, get commands() { return commands }, restart: start,
    request: async (requestId, kind, payload = {}) => ({ requestId, kind, target: dialogueTarget(await db.read('c'), session), payload }) }
}

test('journal accepts compactContext and restoreContext with their own commit sources', async t => {
  const h = await harness(t)
  const compact = await h.commands.run('s', await h.request('compact-1', 'compactContext'), async () => {
    await h.db.update('c', current => { current.mobileCompaction = { version: 1 }; return current }, { source: 'compaction.mobile', dialogueResult: { compacted: true } })
  })
  assert.equal(compact.command.status, 'completed', compact.command.error)
  assert.equal(compact.operationResult.compacted, true)
  const restore = await h.commands.run('s', await h.request('restore-1', 'restoreContext'), async () => {
    await h.db.update('c', current => { current.timeline = { ...current.timeline, revision: current.timeline.revision + 1 }; return current }, { source: 'compaction.restore', dialogueResult: { restoredContext: true } })
  })
  assert.equal(restore.command.status, 'completed', restore.command.error)
  assert.equal(restore.operationResult.restoredContext, true)
  const chat = await h.db.read('c')
  assert.equal(chat.dialogueCommands.entries['compact-1'].status, 'completed')
  assert.equal(chat.dialogueCommands.entries['compact-1'].resultId, 'dialogue:compact-1')
  assert.equal(chat.dialogueCommands.entries['restore-1'].status, 'completed')
  assert.ok(chat.dialogueRevision >= 2)
})

test('commit sources stay bound per kind: a desktop source cannot commit compaction kinds', async t => {
  const h = await harness(t)
  const response = await h.commands.run('s', await h.request('mixed-1', 'compactContext'), async () => {
    await h.db.update('c', current => current, { source: 'foreground.body-edit' })
  })
  assert.equal(response.command.status, 'interrupted')
  assert.match(response.command.error, /未提交新剧情/)
})

test('same identity rejects changed arguments', async t => {
  const h = await harness(t)
  const request = await h.request('same-1', 'compactContext')
  await h.commands.run('s', request, async () => {
    await h.db.update('c', current => current, { source: 'compaction.mobile' })
  })
  await assert.rejects(h.commands.run('s', { ...request, payload: { extra: 1 } }, () => assert.fail()), /身份.*参数/)
})

test('journal rejects corrupted statuses and hashes', async t => {
  const h = await harness(t)
  await h.commands.run('s', await h.request('bad-1', 'compactContext'), async () => {
    await h.db.update('c', current => current, { source: 'compaction.mobile' })
  })
  await assert.rejects(h.db.update('c', current => {
    current.dialogueCommands.entries['bad-1'].status = 'bogus'
    return current
  }, { source: 'foreground.body-edit' }), /journal 损坏/)
  await assert.rejects(h.db.update('c', current => {
    current.dialogueCommands.entries['bad-1'].status = 'completed'
    current.dialogueCommands.entries['bad-1'].hash = 'not-a-hash'
    return current
  }, { source: 'foreground.body-edit' }), /journal 损坏/)
})

test('target binding is enforced for the new kinds', async t => {
  const h = await harness(t)
  const foreign = await h.request('foreign-1', 'compactContext')
  foreign.target = { ...foreign.target, chatId: 'other' }
  await assert.rejects(h.commands.run('s', foreign, () => assert.fail()), /目标会话不匹配/)
  const stale = await h.request('stale-1', 'restoreContext')
  await h.db.update('c', current => { current.messages.push({ role: 'user', turn: 2, text: '新输入' }); return current }, { source: 'user.turn' })
  const rejected = await h.commands.run('s', stale, () => assert.fail('must not execute'))
  assert.equal(rejected.command.status, 'failed')
  assert.match(rejected.command.error, /目标.*变化/)
  assert.equal((await h.db.read('c')).dialogueCommands.entries['stale-1'].kind, 'restoreContext')
})

test('desktop kinds keep their original commit behavior', async t => {
  const h = await harness(t)
  const response = await h.commands.run('s', await h.request('edit-1', 'saveBodyEdit', { texts: ['改后'] }), async () => {
    await h.db.update('c', current => { current.messages.at(-1).text = '改后'; return current }, { source: 'foreground.body-edit' })
    return { view: { text: '改后' } }
  })
  assert.equal(response.command.status, 'completed')
  assert.equal((await h.db.read('c')).messages.at(-1).text, '改后')
  const replay = await h.commands.run('s', await h.request('replay-1', 'replayTurn'), async () => {
    await h.db.update('c', current => { current.nativeCommits = { r1: { requestId: 'replay-1' } }; return current }, { source: 'foreground.commit' })
  })
  assert.equal(replay.command.status, 'completed')
  assert.equal(replay.operationResult.replayed, true)
})
