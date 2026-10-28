import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileContextOverview } from '../tavern-plugin/lib/domain/mobile-context-overview.js'

// Surface events follow the plugin's own provenance contract: stable prefix
// sections, per-turn foreground frames, plain conversation rounds and one
// compaction summary replacement.
function stablePrefixEvent(seq) {
  return {
    seq, type: 'user/message', surfaceOp: 'append',
    data: {
      id: 'tavern-session-prefix:game:revision-2', role: 'user', content: [],
      source: {
        kind: 'plugin', plugin: 'dsh-tavern', form: 'snapshot',
        sections: [
          { name: 'tavern:user-preference', text: '【用户已确认的长期偏好】\n偏好慢热推进' },
          { name: 'tavern:character-card', text: '【故事设定 · 人物卡】\n名字: 阿漓' },
          { name: 'tavern:constant-worldbook', text: '【常驻世界书】\n城邦设定' }
        ]
      }
    }
  }
}

function frameEvent(seq, sections, extra = {}) {
  const text = sections.map(section => section.text).join('\n\n')
  return {
    seq, type: 'user/message', surfaceOp: 'append',
    data: {
      id: 'frame-' + seq, role: 'user', content: [{ type: 'text', text }],
      source: {
        kind: 'plugin', plugin: 'dsh-tavern', form: 'foreground-frame',
        sections, trace: { frameId: 'foreground:chat-1:branch-1:op-' + seq, turn: 1, basedOnRevision: 7 },
        ...extra
      }
    }
  }
}

function conversationEvent(seq, role, text, turn) {
  return {
    seq, type: role === 'user' ? 'user/message' : 'assistant/message', surfaceOp: 'append',
    data: role === 'user'
      ? { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
      : { turn, step: 1, message: { id: 'a' + seq, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'deepseek', model: 'chat' } } }
  }
}

function summaryEvent(seq, replaced) {
  return {
    seq, type: 'user/message', surfaceOp: { op: 'replace', startSeq: replaced[0], endSeq: replaced[1] },
    data: {
      id: 'compaction-' + seq, role: 'user', content: [{ type: 'text', text: '【历史摘要】前情已归纳。' }],
      source: { kind: 'plugin', plugin: 'dsh-compaction', compactionId: 'c-1' }
    }
  }
}

function foldNodes(events) {
  const nodes = []
  for (const event of events) {
    if (event.surfaceOp === 'append') nodes.push(event.seq)
    else {
      const from = nodes.indexOf(event.surfaceOp.startSeq), to = nodes.indexOf(event.surfaceOp.endSeq)
      if (from >= 0 && to >= from) nodes.splice(from, to - from + 1, event.seq)
    }
  }
  return nodes
}

function fakeSession(events, header) {
  return {
    id: 'session-1',
    seq: events.length,
    snapshotEvents: () => events,
    surface: { nodes: foldNodes(events) },
    requestHeader: () => header
  }
}

const CHAT = () => ({
  id: 'chat-1', sessionId: 'game', mode: 'story', _storageRevision: 7,
  timeline: { branchId: 'branch-1' },
  cardContextSnapshot: '【故事设定 · 人物卡】\n名字: 阿漓', cardContextRevision: 2, cardContextSnapshotVersion: 7,
  guides: [{ id: 'g1', text: '保持慢热节奏', createdAt: 12345 }],
  userProfileEnabled: true, userProfileId: 'p1', userProfileRevision: 4,
  userProfileContextSnapshot: '【用户已确认的长期偏好】\n偏好慢热推进',
  openingWorldbookSnapshot: { version: 1, libraryDigest: 'wb-lib-digest', document: { entries: [] } },
  contextCompaction: { operation: { status: 'completed' }, warning: '' }
})

function events() {
  return [
    { seq: 0, type: 'system/message', surfaceOp: 'append', data: { message: { id: 'head', role: 'system', content: [], source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' } } } },
    stablePrefixEvent(1),
    frameEvent(2, [
      { name: 'tavern:foreground:guide:1', text: '【用户指导 Guide · 优先遵循】\n1. 保持慢热节奏' },
      { name: 'tavern:foreground:writingRules:1', text: '【正文任务】以第二人称推进剧情' }
    ]),
    conversationEvent(3, 'user', '我推开了酒馆的门。', 1),
    conversationEvent(4, 'assistant', '酒馆里炉火正旺。', 1),
    conversationEvent(5, 'user', '我环顾四周。', 2),
    conversationEvent(6, 'assistant', '角落有人朝你举杯。', 2),
    summaryEvent(7, [3, 6]),
    {
      seq: 8, type: 'user/message', surfaceOp: 'append',
      data: {
        id: 'wb-snapshot', role: 'user', content: [{ type: 'text', text: '【本轮世界书上下文】\n触发条目' }],
        source: { kind: 'plugin', plugin: 'dsh-tavern', form: 'worldbook-snapshot', worldbookSnapshot: { schemaVersion: 1, version: 'abc123' } }
      }
    },
    conversationEvent(9, 'user', '我在炉边坐下。', 3),
    conversationEvent(10, 'assistant', '火光映出对方的脸。', 3)
  ]
}

function service(overrides = {}) {
  const chat = overrides.chat || CHAT()
  const session = overrides.session || fakeSession(events(), { config: { provider: 'deepseek', model: 'chat' }, tools: [] })
  const llm = overrides.llm || {
    resolveModelInfo: async () => ({ context: { contextWindow: 2000 }, defaultMaxTokens: 512 })
  }
  const meter = overrides.meter || {
    estimateMessage: message => (message.content || []).reduce((sum, block) => sum + Math.ceil(String(block.text || '').length / 4) + 4, 0),
    measure: () => ({ totalTokens: 1200, baseline: { kind: 'estimated', tokens: 1200 } })
  }
  const projections = overrides.projections || { stateOf: () => ({ pending: { provider: 'deepseek', model: 'chat', maxTokens: 256 } }) }
  const requestLog = overrides.requestLog || { latestForSession: async () => null }
  const created = createMobileContextOverview({
    readChat: async id => id === 'game' ? chat : null,
    sessionFor: () => session,
    llm, meter, projections, requestLog,
    now: overrides.now || (() => 1720000000000)
  })
  return { created, chat }
}

test('已知窗口：预估输入、预留输出与剩余空间按注入 meter/llm 计算', async () => {
  const { created } = service()
  const overview = await created.overview({ sessionId: 'game' })
  assert.equal(overview.projection.inputTokens, 1200)
  assert.equal(overview.projection.reservedOutputTokens, 256)
  assert.equal(overview.projection.remainingTokens, 2000 - 1200 - 256)
  assert.equal(overview.projection.usedPercent, 100 * 1200 / 2000)
  assert.equal(overview.window.known, true)
  assert.equal(overview.window.contextWindow, 2000)
  assert.equal(overview.window.provider, 'deepseek')
  assert.equal(overview.window.model, 'chat')
  assert.equal(overview.projection.measurementKind, 'estimated')
})

test('未知窗口：false/null 字段，不编造百分比', async () => {
  const { created } = service({
    llm: { resolveModelInfo: async () => ({ context: {} }) }
  })
  const overview = await created.overview({ sessionId: 'game' })
  assert.equal(overview.window.known, false)
  assert.equal(overview.window.contextWindow, null)
  assert.equal(overview.projection.remainingTokens, null)
  assert.equal(overview.projection.usedPercent, null)
  assert.ok(Number.isFinite(overview.projection.inputTokens), '输入估算仍来自 meter')
})

test('来源归属：稳定前缀、Guide、偏好、静态世界书、摘要与保留轮数', async () => {
  const { created } = service()
  const result = await created.sections({ sessionId: 'game' })
  const byId = Object.fromEntries(result.sections.map(section => [section.id, section]))
  assert.equal(byId.card.present, true)
  assert.equal(byId.card.version.revision, 2)
  assert.match(byId.card.version.digest, /^[0-9a-f]{16}$/)
  assert.equal(byId.preference.present, true)
  assert.deepEqual(byId.preference.version, { enabled: true, profileId: 'p1', revision: 4 })
  assert.equal(byId.worldbook.present, true)
  assert.deepEqual(byId.worldbook.version, { version: 1, digest: 'wb-lib-digest' })
  assert.equal(byId.guide.present, true)
  assert.deepEqual(byId.guide.version, { count: 1, updatedAt: 12345, digest: byId.guide.version.digest })
  assert.match(byId.guide.version.digest, /^[0-9a-f]{16}$/)
  assert.equal(byId.summary.present, true)
  assert.equal(byId.summary.version.operationStatus, 'completed')
  assert.equal(byId.retained.present, true)
  assert.deepEqual(byId.retained.version, { messages: 2, rounds: 1, lastTurn: 3 })
  assert.equal(byId.unclassified.present, true)
})

test('未分类：写作规则与本轮世界书快照不冒充已知来源', async () => {
  const { created } = service()
  const read = await created.readSection({ sessionId: 'game', sectionId: 'unclassified' })
  assert.match(read.text, /【正文任务】/)
  assert.match(read.text, /【本轮世界书上下文】/)
  assert.equal(read.totalBytes > 0, true)
})

test('本局预设三段归入同一来源，可分段读取', async () => {
  const presetEvent = seq => ({
    seq, type: 'user/message', surfaceOp: 'append',
    data: {
      id: 'preset-' + seq, role: 'user', content: [], source: { kind: 'plugin', plugin: 'dsh-tavern', form: 'snapshot',
        sections: [
          { name: 'tavern:runtime-preset-front', text: '【预设前段】身份与背景' },
          { name: 'tavern:runtime-preset-middle', text: '【预设中段】本轮文风' },
          { name: 'tavern:runtime-preset-back', text: '【预设后段】输出要求' }
        ] }
    }
  })
  const { created } = service({ session: fakeSession([stablePrefixEvent(0), presetEvent(1)], { config: { provider: 'deepseek', model: 'chat' } }) })
  const listed = await created.sections({ sessionId: 'game' })
  const preset = listed.sections.find(section => section.id === 'preset')
  assert.equal(preset.present, true)
  assert.deepEqual(preset.version, { fragments: 3 })
  const read = await created.readSection({ sessionId: 'game', sectionId: 'preset', offset: 0 })
  assert.match(read.text, /【预设前段】[\s\S]*【预设中段】[\s\S]*【预设后段】/)
})

test('分段读取：单次上限 32KiB、可续读、越界与非法输入被拒绝', async () => {
  const long = '酒馆夜谈。'.repeat(12000)
  const chat = CHAT()
  const session = fakeSession([
    stablePrefixEvent(1),
    conversationEvent(2, 'user', '开始。', 1),
    conversationEvent(3, 'assistant', long, 1)
  ], { config: { provider: 'deepseek', model: 'chat' } })
  const { created } = service({ chat, session })
  const first = await created.readSection({ sessionId: 'game', sectionId: 'retained' })
  assert.equal(first.readCapBytes, 32 * 1024)
  assert.equal(first.truncated, true)
  assert.equal(first.nextOffset, first.bytes)
  assert.equal(first.bytes, 32 * 1024, '按字节边界截断，不超过单次上限')
  const second = await created.readSection({ sessionId: 'game', sectionId: 'retained', offset: first.nextOffset })
  assert.equal(second.offset, first.nextOffset)
  assert.ok(second.text.length > 0)
  await assert.rejects(created.readSection({ sessionId: 'game', sectionId: 'retained', offset: first.totalBytes + 1 }), error => error.code === 'MOBILE_CONTEXT_RANGE')
  await assert.rejects(created.readSection({ sessionId: 'game', sectionId: 'nope' }), error => error.code === 'MOBILE_CONTEXT_SECTION')
  await assert.rejects(created.readSection({ sessionId: 'game', sectionId: 'retained', offset: -1 }), error => error.code === 'MOBILE_CONTEXT_INVALID')
})

test('会话缺失与参数非法返回显式错误', async () => {
  const { created } = service()
  await assert.rejects(created.overview({ sessionId: 'missing' }), error => error.code === 'MOBILE_CONTEXT_SESSION')
  await assert.rejects(created.overview({}), error => error.code === 'MOBILE_CONTEXT_INVALID')
  await assert.rejects(created.sections({ sessionId: ' ' }), error => error.code === 'MOBILE_CONTEXT_INVALID')
})

test('两种视图都携带 sessionId/branch/revision/身份与时间戳绑定', async () => {
  const record = {
    id: 'req-9', turn: 3, step: 2, createdAt: 1719999999999, status: 'completed', scope: 'foreground', task: 'reply',
    request: { config: { provider: 'deepseek', model: 'chat' } },
    response: { finish: { usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1000 } } }
  }
  const { created } = service({ requestLog: { latestForSession: async () => record } })
  const overview = await created.overview({ sessionId: 'game' })
  for (const key of ['sessionId', 'chatId', 'branchId', 'revision', 'generatedAt']) assert.ok(Object.hasOwn(overview, key), key)
  assert.equal(overview.sessionId, 'game')
  assert.equal(overview.chatId, 'chat-1')
  assert.equal(overview.branchId, 'branch-1')
  assert.equal(overview.revision, 7)
  assert.equal(overview.projection.sessionSeq, 11)
  assert.equal(overview.actual.requestId, 'req-9')
  assert.deepEqual(overview.actual.usage, { inputTokens: 900, outputTokens: 100, totalTokens: 1000 })
  assert.equal(overview.actual.model, 'chat')
  const sections = await created.sections({ sessionId: 'game' })
  assert.equal(sections.branchId, 'branch-1')
  assert.equal(sections.revision, 7)
  const read = await created.readSection({ sessionId: 'game', sectionId: 'card' })
  assert.equal(read.generatedAt, 1720000000000)
  assert.equal(read.revision, 7)
})

test('无用量记录时实际视图为空值而非估算', async () => {
  const { created } = service({ requestLog: { latestForSession: async () => ({ id: 'req-1', turn: 1, step: 1, createdAt: 1, status: 'failed', scope: 'foreground', task: 'reply', request: { config: { provider: 'deepseek', model: 'chat' } } }) } })
  const overview = await created.overview({ sessionId: 'game' })
  assert.equal(overview.actual.usage, null)
  assert.equal(overview.actual.status, 'failed')
})

test('meter 返回 provider usage 锚点时作为实际用量透传', async () => {
  const { created } = service({
    meter: {
      estimateMessage: () => 1,
      measure: () => ({ totalTokens: 950, baseline: { kind: 'usage', tokens: 950, usage: { inputTokens: 900, totalTokens: 950 } } })
    }
  })
  const overview = await created.overview({ sessionId: 'game' })
  assert.equal(overview.projection.measurementKind, 'usage')
  assert.deepEqual(overview.projection.usage, { inputTokens: 900, outputTokens: null, totalTokens: 950 })
})

for (const rounds of [100, 300, 1000]) test('长历史上下文分段保持完整且单次不超过32KiB：' + rounds + '轮', async t => {
  const history = [stablePrefixEvent(0)]
  for (let turn = 1; turn <= rounds; turn++) {
    history.push(conversationEvent(history.length, 'user', '玩家输入' + turn, turn))
    history.push(conversationEvent(history.length, 'assistant', '正文' + turn + '。'.repeat(200), turn))
  }
  const chat = CHAT()
  chat.messages = Array.from({ length: rounds * 2 }, (_, index) => ({ turn: Math.floor(index / 2) + 1, role: index % 2 ? 'assistant' : 'user', text: '正文' + index }))
  const { created } = service({ chat, session: fakeSession(history, { config: { provider: 'deepseek', model: 'chat' } }) })
  const start = performance.now()
  const listed = await created.sections({ sessionId: 'game' })
  let bytes = 0
  for (const section of listed.sections) {
    let offset = 0
    for (;;) {
      const chunk = await created.readSection({ sessionId: 'game', sectionId: section.id, offset })
      assert.ok(Buffer.byteLength(chunk.text) <= 32768)
      bytes += Buffer.byteLength(chunk.text)
      if (!chunk.truncated) break
      assert.ok(chunk.nextOffset > offset)
      offset = chunk.nextOffset
    }
  }
  assert.ok(bytes > rounds * 200)
  t.diagnostic(JSON.stringify({ scope: 'local-domain-only', rounds, bytes, durationMs: Math.round(performance.now() - start) }))
})

test('UTF8分页续读按字节偏移，不丢中文或拆开emoji', async () => {
  const text = '城门🌸'.repeat(7000)
  const history = [conversationEvent(0, 'user', text, 1)]
  const { created } = service({ session: fakeSession(history, { config: { provider: 'deepseek', model: 'chat' } }) })
  let offset = 0, restored = ''
  for (;;) {
    const chunk = await created.readSection({ sessionId: 'game', sectionId: 'retained', offset })
    restored += chunk.text
    assert.ok(chunk.bytes <= 32768)
    assert.equal(chunk.text.includes('\ufffd'), false)
    if (!chunk.truncated) break
    assert.ok(chunk.nextOffset > offset)
    offset = chunk.nextOffset
  }
  assert.ok(restored.includes(text))
  await assert.rejects(created.readSection({ sessionId: 'game', sectionId: 'retained', offset: 1 }), { code: 'MOBILE_CONTEXT_RANGE' })
})
