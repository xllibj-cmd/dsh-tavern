import test from 'node:test'
import assert from 'node:assert/strict'
import { crc32, deflateSync } from 'node:zlib'
import { createHash, randomBytes } from 'node:crypto'
import { projectMobileGameSave, validateMobileGameSave, buildMobileGameSave, readMobileGameSave, remapMobileGameSave } from '../tavern-plugin/lib/domain/mobile-game-save.js'
import { buildGameSave, readGameSave } from '../tavern-plugin/lib/domain/game-save.js'
import { readZipEntries, writeZipEntries } from '../tavern-plugin/lib/domain/zip-entries.js'
const rezip = files => writeZipEntries([...files].map(([path, content]) => ({ path, content })))
import { createMobileCapabilities } from '../tavern-plugin/lib/domain/mobile-capabilities.js'

const capabilities = createMobileCapabilities('harmonyos-basic')
const options = { capabilities }
const prose = 'chat-old session-old cards/old.json <script>quoted, not executed</script>'
function fixture() {
  return {
    chat: { id: 'chat-old', sessionId: 'session-old', cardPath: 'cards/old.json', cardName: 'Hero', mode: 'story',
      _storageRevision: 2, title: prose, messages: [{ role: 'assistant', turn: 1, text: prose }],
      timeline: { schemaVersion: 1, branchId: 'branch-old', revision: 1, checkpoints: [] } },
    revisions: [], session: { header: { id: 'session-old', version: 2 }, inheritedEventCount: 0,
      events: [{ seq: 0, type: 'user/message', data: { id: 'message-old', role: 'user', content: [{ type: 'text', text: prose }] }, intent: { surfaceOp: 'append' } }] },
    card: { path: 'cards/old.json', payload: { kind: 'text', name: 'old.json', text: '{"name":"Hero","description":"A static hero"}' } },
    tavernVersion: '2.7.0', exportedAt: 123
  }
}

test('projection uses structural allowlists without reading excluded secrets/queues; prose stays exact', () => {
  const input = fixture()
  for (const [object, field] of [[input, 'config'], [input, 'plugins'], [input.chat, 'apiKey'],
    [input.chat, 'commandQueue'], [input.session.header, 'credentials'], [input.session.events[0].data, 'authorization']]) {
    Object.defineProperty(object, field, { enumerable: true, get() { throw Error('excluded value was read') } })
  }
  const result = projectMobileGameSave(input, options)
  assert.equal(result.chat.title, prose)
  assert.equal(result.chat.messages[0].text, prose)
  assert.equal(result.session.events[0].data.content[0].text, prose)
  assert.equal(Object.hasOwn(result.chat, 'apiKey'), false)
  assert.equal(Object.hasOwn(result.session.header, 'credentials'), false)
  assert.equal(Object.hasOwn(result.session.events[0].data, 'authorization'), false)
  assert.equal(Object.hasOwn(result, 'plugins'), false)
  assert.notEqual(result.chat, input.chat)
})

test('every revision card/worldbook is checked by supplied static capabilities, even disabled entries', () => {
  for (const field of ['cardDefinitionSnapshot', 'openingWorldbookSnapshot']) {
    const input = fixture()
    const old = structuredClone(input.chat)
    old._storageRevision = 1
    old[field] = field === 'cardDefinitionSnapshot'
      ? { raw: { name: 'old', extensions: { scripts: ['bad'] } } }
      : { version: 1, document: { entries: [{ enabled: false, content: '<% bad %>' }] } }
    input.revisions = [{ revision: 1, state: old }]
    assert.throws(() => projectMobileGameSave(input, options), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  }
  const input = fixture()
  input.card.payload.text = '{"name":"Bad","extensions":{"mvu":{"enabled":true}}}'
  assert.throws(() => projectMobileGameSave(input, options), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
})

test('static snapshots and checkpoint revision links survive; arbitrary nested config does not', () => {
  const input = fixture()
  input.chat.cardDefinitionSnapshot = { name: 'Hero', raw: { name: 'Hero', description: 'Static',
    extensions: { fav: true, depth_prompt: { prompt: '静态提示', depth: 2, role: 'system', apiKey: 'discard' } }, apiKey: 'discard' } }
  // Unknown extensions are rejected by capabilities, not silently declared static.
  delete input.chat.cardDefinitionSnapshot.raw.extensions.depth_prompt.apiKey
  input.chat.openingWorldbookSnapshot = { version: 1, libraryDigest: 'digest', source: { kind: 'card', cardPath: 'cards/old.json' },
    document: { entries: [{ id: 0, keys: ['hero'], content: '静态世界', enabled: true, apiKey: 'discard' }] } }
  input.chat.timeline.checkpoints = [{ id: 'cp-1', turn: 1, beforeRevision: 1, userText: prose, committedAt: 12 }]
  input.revisions = [{ revision: 1, state: { ...structuredClone(input.chat), _storageRevision: 1,
    timeline: { ...input.chat.timeline, checkpoints: [] } } }]
  const result = projectMobileGameSave(input, options)
  assert.equal(result.chat.cardDefinitionSnapshot.raw.description, 'Static')
  assert.equal(result.chat.cardDefinitionSnapshot.raw.apiKey, undefined)
  assert.equal(result.chat.openingWorldbookSnapshot.document.entries[0].content, '静态世界')
  assert.equal(result.chat.openingWorldbookSnapshot.document.entries[0].apiKey, undefined)
  assert.deepEqual(result.chat.timeline.checkpoints, input.chat.timeline.checkpoints)
})

test('native events fail closed for unsupported types, missing fields, non-text blocks and stream payloads', () => {
  const cases = [
    { seq: 0, type: 'tool/call', data: {} },
    { seq: 0, type: 'user/message', data: { role: 'user', content: [] } },
    { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1 } },
    { seq: 0, type: 'user/message', data: { id: 'm', role: 'user', content: [{ type: 'image', text: 'not text' }] } },
    { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'm', role: 'assistant', content: [] }, stream: [{ type: 'opaque' }] } }
  ]
  for (const event of cases) {
    const input = fixture(); input.session.events = [event]
    assert.throws(() => projectMobileGameSave(input, options), { code: 'TAVERN_MOBILE_SAVE_UNSUPPORTED' })
  }
})

test('known text-only native lifecycle retains surface intent and strips nested transport credentials', () => {
  const input = fixture()
  input.session.events = [
    { seq: 0, type: 'turn/start', data: { turn: 1, apiKey: 'discard' } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { id: 'm', role: 'assistant',
      content: [{ type: 'text', text: prose, headers: { authorization: 'discard' } }],
      source: { kind: 'model', provider: 'local', model: 'model-name', request: { token: 'discard' } } } },
      intent: { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 }, sourceEventSeqs: [0, 1] } },
    { seq: 3, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 4, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed', apiKey: 'discard' } } }
  ]
  const result = projectMobileGameSave(input, options)
  assert.equal(result.session.events[2].data.message.content[0].text, prose)
  assert.deepEqual(result.session.events[2].intent, input.session.events[2].intent)
  assert.equal(JSON.stringify(result).includes('discard'), false)
  assert.deepEqual(result.session.events[4].data.reason, { kind: 'completed' })
})

test('validation rejects identity/revision gaps and non-story or dynamic snapshots, never repairs history silently', () => {
  const mutations = [
    input => { input.chat.mode = 'script' },
    input => { input.chat.mvu = { enabled: true } },
    input => { input.chat.scriptState = { cursor: 0 } },
    input => { input.chat.runtimePresetSnapshot = { prompts: [{ content: 'unsupported shape' }] } },
    input => { input.session.header.id = 'other-session' },
    input => { input.session.events[0].seq = 1 },
    input => { input.session.inheritedEventCount = 5 },
    input => { delete input.card; delete input.chat.cardDefinitionSnapshot },
    input => { input.chat.timeline.checkpoints = [{ beforeRevision: 99 }] },
    input => { input.revisions = [{ revision: 1, state: { ...input.chat, _storageRevision: 0 } }] }
  ]
  for (const mutate of mutations) {
    const input = fixture(); mutate(input)
    assert.throws(() => projectMobileGameSave(input, options), /Mobile save|动态能力/)
  }
  assert.throws(() => projectMobileGameSave(fixture()), /capabilities/)
  assert.throws(() => projectMobileGameSave(fixture(), { capabilities: createMobileCapabilities() }), /capabilities/)
})


test('mobile adapter retains original dshsave format and checks optional integrity inventory', () => {
  const input = fixture()
  const bytes = buildMobileGameSave(input, options)
  const desktop = readGameSave(bytes)
  assert.equal(desktop.manifest.format, 'dsh-tavern-save')
  assert.equal(desktop.manifest.formatVersion, 1)
  assert.equal(desktop.chat.messages[0].text, prose)
  const mobile = readMobileGameSave(bytes, { ...options, requireIntegrity: true })
  assert.deepEqual(mobile.chat, desktop.chat)
  assert.equal(mobile.manifest.integrity.algorithm, 'sha256')
  const files = readZipEntries(bytes)
  files.set('session/foreground.json', Buffer.from(JSON.stringify({ ...desktop.session, inheritedEventCount: 1 })))
  assert.throws(() => readMobileGameSave(rezip(files), options), /integrity/)
  const legacy = buildGameSave(projectMobileGameSave(input, options))
  assert.equal(readMobileGameSave(legacy, options).chat.id, 'chat-old')
  assert.throws(() => readMobileGameSave(legacy, { ...options, requireIntegrity: true }), /integrity/)
})

test('import rejects active plugin/script/unknown archive members before returning a projection', () => {
  for (const field of ['plugins', 'script']) {
    const input = fixture(); input[field] = field === 'plugins' ? { data: { owners: { evil: {} } }, attachments: [] } : { text: 'evil' }
    assert.throws(() => validateMobileGameSave(input, options), /Mobile save/)
  }
  const files = readZipEntries(buildGameSave(fixture()))
  files.set('plugins/hidden.js', Buffer.from('bad'))
  assert.throws(() => readMobileGameSave(rezip(files), options), /unsupported archive member/)
  const bad = fixture(); bad.card.payload.text = '{"name":"x","description":"<% evil %>"}'
  assert.throws(() => readMobileGameSave(buildGameSave(bad), options), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
})


test('structured remapping changes only named identity fields; old IDs in every prose surface stay byte-exact', () => {
  const input = fixture()
  input.chat.cardContextSnapshot = 'chat-old session-old cards/old.json'
  input.chat.cardDefinitionSnapshot = { path: 'cards/old.json', name: 'chat-old', raw: { name: 'session-old', description: 'chat-old' } }
  input.chat.timeline.checkpoints = [{ id: 'cp', turn: 1, beforeRevision: 1, userText: prose, basedOn: { branchId: 'branch-old', revision: 1 } }]
  input.revisions = [{ revision: 1, state: { ...structuredClone(input.chat), _storageRevision: 1, timeline: { ...input.chat.timeline, checkpoints: [] } } }]
  input.session.events[0].data.source = { kind: 'plugin', plugin: 'dsh-tavern', form: 'foreground-frame',
    trace: { chatId: 'chat-old', branchId: 'branch-old', frameId: 'frame-old', operationId: 'op-old', basedOnRevision: 1 },
    sections: [{ name: 'story', text: 'chat-old session-old cards/old.json' }] }
  // Plugin prompt content is checked; unlike dialogue, executable syntax is not allowed here.
  input.session.events[0].data.content[0].text = 'chat-old session-old cards/old.json'
  const before = structuredClone(input)
  const result = remapMobileGameSave(input, { chatId: 'chat-new', sessionId: 'session-new', cardPath: 'cards/new.json', branchId: 'branch-new',
    revisionMap: new Map([[1, 11], [2, 12]]), messageIdMap: new Map([['message-old', 'message-new']]) }, options)
  assert.equal(result.chat.id, 'chat-new')
  assert.equal(result.revisions[0].state.sessionId, 'session-new')
  assert.equal(result.revisions[0].revision, 11)
  assert.equal(result.chat._storageRevision, 12)
  assert.equal(result.chat.timeline.checkpoints[0].beforeRevision, 11)
  assert.equal(result.chat.timeline.checkpoints[0].userText, prose)
  assert.equal(result.chat.messages[0].text, prose)
  assert.equal(result.chat.title, prose)
  assert.equal(result.chat.cardDefinitionSnapshot.raw.description, 'chat-old')
  assert.equal(result.chat.cardDefinitionSnapshot.path, 'cards/new.json')
  assert.equal(result.session.header.id, 'session-new')
  assert.equal(result.session.events[0].data.id, 'message-new')
  assert.equal(result.session.events[0].data.source.trace.chatId, 'chat-new')
  assert.equal(result.session.events[0].data.source.trace.branchId, 'branch-new')
  assert.equal(result.session.events[0].data.source.trace.basedOnRevision, 1, 'logical timeline revision is not a disk revision')
  assert.equal(result.session.events[0].data.content[0].text, 'chat-old session-old cards/old.json')
  assert.deepEqual(input, before)
  assert.throws(() => remapMobileGameSave(input, { chatId: 'new', sessionId: 'new-s', cardPath: 'new.json', revisionMap: new Map([[1, 3]]) }, options), /revisionMap/)
})

test('dynamic state in historical messages and native plugin sources is rejected, not hidden by projection', () => {
  const cases = [
    input => { input.chat.messages[0].variables = [{ stat_data: { hp: 1 } }] },
    input => { input.chat.stat_data = { hp: 1 } },
    input => { input.chat.helperScripts = [{ code: 'bad' }] },
    input => { input.session.events[0].data.source = { kind: 'plugin', plugin: 'dsh-tavern', scripts: ['bad'] } }
  ]
  for (const mutate of cases) {
    const input = fixture(); mutate(input)
    assert.throws(() => projectMobileGameSave(input, options), /Mobile save|动态能力/)
  }
})

test('archive checks reject duplicate/alias members, missing inventory rows, metadata tampering and corrupt blobs', () => {
  const bytes = buildMobileGameSave(fixture(), options)
  const files = readZipEntries(bytes)
  assert.throws(() => readMobileGameSave(writeZipEntries([...files].map(([path, content]) => ({ path, content })).concat({ path: 'chat/current.json', content: '{}' })), options), /ambiguous/)
  files.set('chat/../extra.json', Buffer.from('{}'))
  assert.throws(() => readMobileGameSave(rezip(files), options), /ambiguous/)
  files.delete('chat/../extra.json')
  const manifest = JSON.parse(files.get('manifest.json'))
  const incomplete = structuredClone(manifest)
  incomplete.integrity.entries.pop()
  files.set('manifest.json', Buffer.from(JSON.stringify(incomplete)))
  assert.throws(() => readMobileGameSave(rezip(files), options), /incomplete integrity/)
  manifest.source.chatId = 'tampered'
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
  assert.throws(() => readMobileGameSave(rezip(files), options), /manifest integrity/)
  const large = fixture(); large.chat.cardContextSnapshot = 'Static prompt '.repeat(8000)
  const blobFiles = readZipEntries(buildMobileGameSave(large, { ...options, integrity: false }))
  const blobPath = [...blobFiles.keys()].find(path => path.startsWith('blobs/'))
  assert.ok(blobPath)
  blobFiles.set(blobPath, Buffer.from('"corrupt"'))
  assert.throws(() => readMobileGameSave(rezip(blobFiles), options), /blob reference/)
})

test('bounds and selected accessors fail closed; excluded config remains untouched', () => {
  const input = fixture()
  Object.defineProperty(input.chat, 'title', { get() { throw Error('getter executed') } })
  assert.throws(() => projectMobileGameSave(input, options), /accessor is not JSON/)
  for (const mutate of [
    value => { value.chat.cardPath = '../outside.json' },
    value => { value.card.payload.name = '../../outside.json' },
    value => { value.chat.messages[0].text = 'x'.repeat(2 * 1024 * 1024 + 1) },
    value => { value.chat.messages = new Array(20001).fill({ role: 'user', text: 'x' }) },
    value => { value.revisions = new Array(401).fill({ revision: 1, state: value.chat }) }
  ]) {
    const value = fixture(); mutate(value)
    assert.throws(() => projectMobileGameSave(value, options), { code: 'TAVERN_MOBILE_SAVE_UNSUPPORTED' })
  }
})

test('missing portable card identity, unknown message roles and unsafe display modes fail closed', () => {
  for (const mutate of [
    input => { input.card.payload.text = '{}' },
    input => { input.chat.messages[0].role = 'tool' },
    input => { input.chat.messages[0].displayMode = 'html' },
    input => { input.session.events[0].data.id = '' },
    input => { input.chat.timeline.schemaVersion = 99 }
  ]) {
    const input = fixture(); mutate(input)
    assert.throws(() => projectMobileGameSave(input, options), { code: 'TAVERN_MOBILE_SAVE_UNSUPPORTED' })
  }
})

test('the actual static Tavern seed trajectory is accepted without executing an Agent', async () => {
  const { sessionSeedTrajectoryMessages } = await import('../tavern-plugin/lib/domain/session-seed-trajectory.js')
  const input = fixture()
  input.session.events = sessionSeedTrajectoryMessages(input.chat.sessionId).map((event, seq) => ({ ...event, seq }))
  const result = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.equal(result.session.events[0].data.source.form, 'synthetic-trajectory')
  assert.equal(result.session.events[0].data.source.version, 1)
  assert.equal(result.session.events[1].data.message.content[0].text, input.session.events[1].data.message.content[0].text)
})

test('native plugin-source credentials are excluded structurally without reading their values', () => {
  const input = fixture()
  input.session.events[0].data.source = { kind: 'plugin', plugin: 'dsh-tavern', form: 'synthetic-trajectory', version: 1 }
  input.session.events[0].data.content[0].text = 'plain seed'
  Object.defineProperty(input.session.events[0].data.source, 'credentials', { enumerable: true, get() { throw Error('credential read') } })
  assert.deepEqual(projectMobileGameSave(input, options).session.events[0].data.source,
    { kind: 'plugin', plugin: 'dsh-tavern', form: 'synthetic-trajectory', version: 1 })
})

function pngChunk(type, body) {
  const name = Buffer.from(type), bytes = Buffer.alloc(body.length + 12)
  bytes.writeUInt32BE(body.length); name.copy(bytes, 4); body.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(Buffer.concat([name, body])), body.length + 8)
  return bytes
}
function syntheticPng(width = 1, height = 1) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6
  const stride = width * 4 + 1, rows = randomBytes(stride * height)
  for (let row = 0; row < height; row++) rows[row * stride] = 0
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(rows)), pngChunk('IEND', Buffer.alloc(0))])
}
const pixelPng = syntheticPng()
test('PNG card roundtrip preserves original bounded avatar bytes and validates embedded raw card before import', async () => {
  const { pngWithCard, cardAssetSource } = await import('../tavern-plugin/lib/domain/card-assets.js')
  const raw = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Synthetic hero', description: 'Static hero',
    character_book: { entries: [{ id: 0, keys: ['hero'], content: 'A static world', enabled: true }] }, extensions: {} } }
  const bytes = pngWithCard(pixelPng, JSON.stringify(raw))
  const input = fixture()
  input.card.payload = { kind: 'png', name: 'hero.png', fileB64: bytes.toString('base64'), b64: Buffer.from(JSON.stringify(raw)).toString('base64') }
  const result = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.deepEqual(Buffer.from(result.card.payload.fileB64, 'base64'), bytes)
  assert.deepEqual(cardAssetSource(result.card.payload).card, raw)
  const bad = structuredClone(raw); bad.data.extensions.scripts = ['bad']
  input.card.payload.fileB64 = pngWithCard(pixelPng, JSON.stringify(bad)).toString('base64')
  delete input.card.payload.b64
  assert.throws(() => buildMobileGameSave(input, options), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  input.card.payload.fileB64 = bytes.subarray(0, bytes.length - 3).toString('base64')
  assert.throws(() => buildMobileGameSave(input, options), /PNG/)
})

async function pinnedNativeFixture() {
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  assert.ok(process.env.DSH_BOOT_MODULE, 'run with the pinned DSH_BOOT_MODULE')
  const require = createRequire(process.env.DSH_BOOT_MODULE)
  assert.equal(require('@deepseek-ai/dsh-session/package.json').version, '0.1.5-rc.2')
  const { Session } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)
  const { AssistantStreamAccumulator } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href)
  const { ensureSessionStablePrefix, sessionStablePrefixSections } = await import('../tavern-plugin/lib/domain/session-stable-prefix.js')
  const { ensureSessionSeedTrajectory } = await import('../tavern-plugin/lib/domain/session-seed-trajectory.js')
  const { appendSessionEvent } = await import('../tavern-plugin/lib/domain/session-events.js')
  const { createForegroundFrameBuilder } = await import('../tavern-plugin/lib/domain/agent-input-frame.js')
  const { createForegroundFrameSessionAdapter } = await import('../tavern-plugin/lib/domain/foreground-frame-session-adapter.js')
  const input = fixture()
  const native = Session.create(input.chat.sessionId, undefined, { version: 3, id: input.chat.sessionId,
    createdAt: 123, isSeeded: false, agentPreset: 'tavern' })
  await ensureSessionStablePrefix(native, '【故事设定 · 人物卡】\nA static hero\n【人物卡系统提示】\nOld instruction\n【常驻世界书】\nA static city')
  await ensureSessionSeedTrajectory(native)
  native.append('model/selection', { provider: 'synthetic', model: 'synthetic-model', reasoningEffort: 'low' })
  native.append('turn/start', { turn: 1 })
  native.append('step/start', { turn: 1, step: 1 })
  appendSessionEvent(native, 'system/message', { turn: 1, step: 1, message: { id: 'system-current', role: 'system',
    content: [{ type: 'text', text: 'Static system context' }], source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt',
      form: 'snapshot', sections: [{ name: 'tavern:character-card', text: 'A static hero' }] } } },
    { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0] })
  const frame = createForegroundFrameBuilder().build({ chatId: input.chat.id, branchId: 'branch-old', basedOnRevision: 1, operationId: 'op-1', turn: 1,
    source: { card: { systemPromptText: 'New static instruction' } }, inputs: [
      { kind: 'foreground.user-input', sourceText: 'Proceed', projectedText: 'Proceed', source: { stage: 'player-input' } },
      { kind: 'foreground.active-worldbook', text: 'The city gates close at dusk', source: { stage: 'context-plan', sectionKind: 'worldbook', index: 0 } },
      { kind: 'foreground.writing-rules', text: 'Write a static story', source: { stage: 'context-plan', sectionKind: 'writing-rules', index: 1 } }
    ] })
  const messages = createForegroundFrameSessionAdapter({ id: () => 'synthetic-frame' }).append({ session: native, frame, step: 1, messages: [] }).messages
  for (const message of messages) appendSessionEvent(native, 'user/message', message, { surfaceOp: 'append' })
  native.append('user/message', { id: 'player-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: prose }] }, { surfaceOp: 'append' })
  native.append('request/header', { header: { config: { provider: 'synthetic', model: 'synthetic-model', reasoningEffort: 'low',
    temperature: 0.5, maxTokens: 512, stop: ['END'] }, adapterDefaults: { maxTokens: true } }, reason: 'initial' })
  native.append('request/context', { provider: 'synthetic', model: 'synthetic-model', contextWindow: 8192, systemPromptUpdate: 'in-history' })
  const accumulator = new AssistantStreamAccumulator()
  for (const [index, chunk] of [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'Synthetic ' }, { type: 'text-delta', index: 0, text: 'reply' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'Synthetic reply' } },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 } },
    { type: 'finish', reason: { kind: 'stop' } }
  ].entries()) accumulator.push({ time: 1000 + index, chunk })
  appendSessionEvent(native, 'assistant/message', { turn: 1, step: 1, stream: accumulator.snapshot(), usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 },
    message: { id: 'reply-1', role: 'assistant', content: [{ type: 'text', text: 'Synthetic reply' }], source: { kind: 'model', provider: 'synthetic', model: 'synthetic-model' } } }, { surfaceOp: 'append' })
  native.append('step/end', { turn: 1, step: 1 })
  native.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  native.append('session/title', { title: 'Synthetic story', source: { kind: 'user' }, messageSeqs: [] })
  input.session = { header: structuredClone(native.header), inheritedEventCount: native.inheritedEventCount, events: structuredClone(native.snapshotEvents()) }
  return { input, native, Session, sessionStablePrefixSections }
}

test('pinned 0.1.5-rc.2 Session restores foreground system/context/history, stream and surface replacements', async () => {
  const { input, native, Session, sessionStablePrefixSections } = await pinnedNativeFixture()
  const saved = readMobileGameSave(buildMobileGameSave(input, options), options)
  const restored = Session.create(saved.session.header.id, saved.session.events, saved.session.header, saved.session.inheritedEventCount)
  assert.deepEqual(saved.session.header, input.session.header)
  assert.deepEqual(saved.session.events, input.session.events, 'real native event envelopes remain native, not invented intent wrappers')
  assert.deepEqual(restored.deriveMessages(), native.deriveMessages())
  assert.deepEqual(restored.surface.nodes, native.surface.nodes)
  assert.deepEqual(restored.requestHeader(), native.requestHeader())
  assert.deepEqual(restored.requestContext(), native.requestContext())
  assert.deepEqual(sessionStablePrefixSections(restored), sessionStablePrefixSections(native))
  const { cardSystemPromptSnapshot } = await import('../tavern-plugin/lib/domain/card-system-prompt.js')
  assert.equal(cardSystemPromptSnapshot(restored, 'New static instruction'), null, 'card-system snapshot trace survives')
  assert.deepEqual(saved.warnings, [])
})

test('actual bound worldbook snapshots preserve converted entry semantics, primary source and supplied binding metadata', async () => {
  const { createWorldBookLibrary } = await import('../tavern-plugin/lib/domain/worldbook-library.js')
  const { worldbookContentDigest } = await import('../tavern-plugin/lib/domain/worldbook-version.js')
  const card = { name: 'Hero', character_book: { name: 'Embedded book', extensions: {}, entries: [
    { id: 0, content: 'Clock tower', keys: ['tower'], enabled: true, insertion_order: 10,
      extensions: { display_index: 4, use_probability: true, probability: 80, scan_depth: 3, role: 0, depth: 2, match_whole_words: true } }
  ] } }
  const standalone = { name: 'Standalone book', entries: { 0: { uid: 0, content: 'City gates', key: ['city'], disable: false,
    displayIndex: 0, useProbability: true, scanDepth: 4, caseSensitive: null, group: 'city', sticky: 2 } } }
  const library = createWorldBookLibrary({ cards: { read: async () => structuredClone(card) }, normalizePath: value => value, removeStandalone: async () => {},
    resources: { globalSources: async () => [], readText: async () => JSON.stringify(standalone), bindingForCard: async () => ({ kind: 'multiple', sources: [
      { kind: 'embedded', cardPath: 'cards/old.json', available: true }, { kind: 'standalone', path: 'worldbooks/city.json', available: true }
    ] }) } })
  const record = await library.bound('cards/old.json', card)
  const binding = await library.binding('cards/old.json', { card })
  const input = fixture()
  input.session = (await pinnedNativeFixture()).input.session
  input.chat.openingWorldbookSnapshot = { version: 1, libraryDigest: worldbookContentDigest(record), source: record.source,
    document: record.document, mergedSources: record.mergedSources, binding }
  const saved = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.deepEqual(saved.chat.openingWorldbookSnapshot, input.chat.openingWorldbookSnapshot)
  assert.deepEqual(saved.warnings, [])
  const restoredBook = await library.bound('cards/old.json', card, saved.chat)
  assert.deepEqual(restoredBook.view.entries.map(entry => [entry.content, entry.scanDepth, entry.probability, entry.matchWholeWords]),
    record.view.entries.map(entry => [entry.content, entry.scanDepth, entry.probability, entry.matchWholeWords]))
  const mapped = remapMobileGameSave(saved, { chatId: 'new-chat', sessionId: 'new-session', cardPath: 'cards/new.json' }, options)
  assert.equal(mapped.chat.openingWorldbookSnapshot.source.cardPath, 'cards/new.json')
  assert.equal(mapped.chat.openingWorldbookSnapshot.mergedSources[0].source.cardPath, 'cards/new.json')
  assert.equal(mapped.chat.openingWorldbookSnapshot.binding.books[0].source.cardPath, 'cards/new.json')
  assert.equal(mapped.chat.openingWorldbookSnapshot.binding.books[1].source.path, 'worldbooks/city.json')
})

test('unknown fields produce persisted path-only warnings and header/model configuration never reads credential values', async () => {
  const { input } = await pinnedNativeFixture()
  input.chat.futureStaticState = { value: 'do not copy' }
  const headerEvent = input.session.events.find(event => event.type === 'request/header')
  Object.defineProperty(headerEvent.data.header.config, 'apiKey', { enumerable: true, get() { throw Error('real credential value read') } })
  const modelEvent = input.session.events.find(event => event.type === 'model/selection')
  Object.defineProperty(modelEvent.data, 'authorization', { enumerable: true, get() { throw Error('real credential value read') } })
  const projected = projectMobileGameSave(input, options)
  assert.ok(projected.warnings.some(warning => warning.fieldPath === '$.chat.futureStaticState'))
  assert.ok(projected.warnings.some(warning => warning.fieldPath.endsWith('.header.config.apiKey')))
  assert.ok(projected.warnings.some(warning => warning.fieldPath.endsWith('.data.authorization')))
  assert.equal(JSON.stringify(projected).includes('do not copy'), false)
  for (const integrity of [true, false]) {
    const result = readMobileGameSave(buildMobileGameSave(input, { ...options, integrity }), options)
    assert.deepEqual(result.warnings, projected.warnings)
    assert.deepEqual(result.manifest.mobileProjection.warnings, projected.warnings)
  }
})

test('native prose is inert for all roles; non-text attachments, execution declarations, tool headers and opaque replay stay rejected', async () => {
  const { input, Session } = await pinnedNativeFixture()
  const system = input.session.events.find(event => event.type === 'system/message' && event.data.message.content.length)
  system.data.message.content[0].text = prose
  const saved = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.ok(Session.create(saved.session.header.id, saved.session.events, saved.session.header, 0).deriveMessages()
    .some(message => message.role === 'system' && message.content[0].text === prose))
  for (const mutate of [
    value => { value.session.events.find(event => event.type === 'assistant/message').data.message.content = [{ type: 'image', attachment: { attachmentId: 'fake' } }] },
    value => { value.session.events.find(event => event.type === 'request/header').data.header.tools = [{ name: 'execute', parameters: {} }] },
    value => { value.session.events.find(event => event.type === 'assistant/message').data.message.source.replayState = { opaque: 'unknown' } },
    value => { value.session.events.find(event => event.type === 'user/message').data.source.mvu = { enabled: true } }
  ]) {
    const value = structuredClone(input); mutate(value)
    assert.throws(() => buildMobileGameSave(value, options), /Mobile save|动态能力/)
  }
})

test('forked pinned Session preserves durable inherited cut and replays via actual fromRestore', async () => {
  const { input, native, Session } = await pinnedNativeFixture()
  const child = Session.create('session-child', native.snapshotEvents(), { version: 3, id: 'session-child', createdAt: 200,
    isSeeded: true, agentPreset: 'tavern', parentSession: native.id }, native.snapshotEvents().length)
  child.append('session/title', { title: 'Fork title', messageSeqs: [], source: { kind: 'user' } })
  input.chat.sessionId = child.id
  input.session = { header: structuredClone(child.header), inheritedEventCount: child.inheritedEventCount, events: structuredClone(child.snapshotEvents()) }
  const result = readMobileGameSave(buildMobileGameSave(input, options), options)
  const restored = Session.fromRestore(result.session.header.id, structuredClone(result.session.events), structuredClone(result.session.header),
    result.session.inheritedEventCount, 'detached')
  assert.equal(result.session.events[result.session.inheritedEventCount].data.inherited, true)
  assert.deepEqual(restored.deriveMessages(), child.deriveMessages())
  assert.equal(restored.inheritedEventCount, child.inheritedEventCount)
  assert.ok(result.warnings.some(warning => warning.fieldPath === '$.session.header.parentSession'))
})

test('remapped pinned initialization IDs remain native identities rather than causing duplicate initialization', async () => {
  const { input, Session } = await pinnedNativeFixture()
  const saved = remapMobileGameSave(input, { chatId: 'new-chat', sessionId: 'new-session', cardPath: 'cards/new.json', branchId: 'branch-new' }, options)
  const native = Session.create(saved.session.header.id, saved.session.events, saved.session.header, 0)
  const { ensureSessionSeedTrajectory } = await import('../tavern-plugin/lib/domain/session-seed-trajectory.js')
  const { ensureSessionStablePrefix } = await import('../tavern-plugin/lib/domain/session-stable-prefix.js')
  const count = native.snapshotEvents().length
  await ensureSessionStablePrefix(native, 'ignored new fallback')
  await ensureSessionSeedTrajectory(native)
  assert.equal(native.snapshotEvents().length, count, 'native initializer recognizes restored identities')
  assert.equal(saved.session.events.find(event => event.type === 'user/message').data.id, 'tavern-session-prefix:new-session')
  assert.equal(saved.session.events.find(event => event.type === 'user/message' && event.data.id === 'player-1').data.content[0].text, prose)
})


test('bounded PNG avatar base64 is handled linearly beyond the ordinary prose limit', async () => {
  const { pngWithCard } = await import('../tavern-plugin/lib/domain/card-assets.js')
  const bytes = pngWithCard(syntheticPng(1024, 768), '{"name":"Large synthetic avatar"}')
  assert.ok(bytes.length > 2 * 1024 * 1024)
  const input = fixture(); input.card.payload = { kind: 'png', name: 'large.png', fileB64: bytes.toString('base64') }
  assert.deepEqual(Buffer.from(readMobileGameSave(buildMobileGameSave(input, options), options).card.payload.fileB64, 'base64'), bytes)
})

test('native required fields/surface relations and execution declarations fail closed before replay', async () => {
  const { input } = await pinnedNativeFixture()
  for (const mutate of [
    value => { delete value.session.events[0].time },
    value => { delete value.session.header.createdAt },
    value => { value.session.events.find(event => event.type === 'request/header').data.header.config.provider = '' },
    value => { value.session.events.find(event => event.surfaceOp?.op === 'replace').sourceEventSeqs = [] },
    value => { value.session.events.find(event => event.type === 'assistant/message').data.message.source.helperScripts = ['bad'] }
  ]) {
    const value = structuredClone(input); mutate(value)
    assert.throws(() => projectMobileGameSave(value, options), /Mobile save|动态能力/)
  }
})

test('standard static V3 PNG metadata and default-cover asset survive without following asset URIs', async () => {
  const { pngWithCard, cardAssetSource } = await import('../tavern-plugin/lib/domain/card-assets.js')
  const raw = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Static V3', nickname: 'Hero', source: ['Synthetic fixture'],
    creation_date: 123, modification_date: 456, creator_notes_multilingual: { en: 'Synthetic note', 'zh-CN': '合成备注' },
    assets: [{ type: 'icon', name: 'main', uri: 'ccdefault:', ext: 'png' }], extensions: {} } }
  const input = fixture(); input.card.payload = { kind: 'png', name: 'v3.png', fileB64: pngWithCard(pixelPng, JSON.stringify(raw)).toString('base64') }
  assert.deepEqual(cardAssetSource(readMobileGameSave(buildMobileGameSave(input, options), options).card.payload).card, raw)
  raw.data.assets[0].uri = 'https://never-fetch.invalid/avatar.png'
  input.card.payload.fileB64 = pngWithCard(pixelPng, JSON.stringify(raw)).toString('base64')
  assert.throws(() => buildMobileGameSave(input, options), /Mobile save/)
})

test('unknown manifest fields are rejected rather than carrying unallowlisted metadata through read', () => {
  const files = readZipEntries(buildGameSave(fixture()))
  const manifest = JSON.parse(files.get('manifest.json'))
  manifest.source.transport = { credential: 'synthetic-only' }
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
  assert.throws(() => readMobileGameSave(rezip(files), options), /unsupported manifest field/)
})

test('PNG retains exact canonical inert Helper/regex containers and static entry defaults accepted by capabilities', async () => {
  const { pngWithCard, cardAssetSource } = await import('../tavern-plugin/lib/domain/card-assets.js')
  const inert = { regex_scripts: [], tavern_helper: { scripts: [], variables: {} }, TavernHelper_scripts: [] }
  const raw = { spec: 'chara_card_v3', spec_version: '3.0', data: { name: 'Canonical inert card',
    description: 'chat-old session-old are literal story text', extensions: structuredClone(inert),
    character_book: { entries: [{ id: 0, keys: ['city'], enabled: true, content: '静态城市 chat-old',
      extensions: { outlet_name: '', ignore_budget: false, ...structuredClone(inert) } }] } } }
  capabilities.assertContent(raw)
  const bytes = pngWithCard(pixelPng, JSON.stringify(raw))
  const input = fixture(); input.card.payload = { kind: 'png', name: 'inert.png', fileB64: bytes.toString('base64') }
  const result = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.deepEqual(Buffer.from(result.card.payload.fileB64, 'base64'), bytes, 'original PNG/avatar bytes are not stripped/re-encoded')
  assert.deepEqual(cardAssetSource(result.card.payload).card, raw)
  const mapped = remapMobileGameSave(result, { chatId: 'new-chat', sessionId: 'new-session', cardPath: 'cards/new.png' }, options)
  assert.equal(mapped.chat.messages[0].text, prose)
  assert.deepEqual(Buffer.from(mapped.card.payload.fileB64, 'base64'), bytes)
  assert.equal(cardAssetSource(mapped.card.payload).card.data.description, raw.data.description)
  for (const mutate of [
    value => { value.data.extensions.regex_scripts.push({ script: 'bad' }) },
    value => { value.data.extensions.tavern_helper.scripts.push({ code: 'bad' }) },
    value => { value.data.extensions.tavern_helper.variables.hp = 1 },
    value => { value.data.extensions.TavernHelper_scripts.push({ code: 'bad' }) },
    value => { value.data.character_book.entries[0].extensions.outlet_name = 'dynamic-outlet' },
    value => { value.data.character_book.entries[0].extensions.ignore_budget = true }
  ]) {
    const bad = structuredClone(raw); mutate(bad)
    input.card.payload.fileB64 = pngWithCard(pixelPng, JSON.stringify(bad)).toString('base64')
    assert.throws(() => buildMobileGameSave(input, options), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  }
})

test('pinned Session survives rpcId omission while old command identities/queues remain excluded', async () => {
  const { input, native, Session } = await pinnedNativeFixture()
  const human = input.session.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user')
  human.data.source.rpcId = 'old-command-request'
  input.chat.commandQueue = [{ requestId: 'old-command-request', method: 'generate', status: 'running' }]
  input.chat.dialogueCommands = { 'old-command-request': { status: 'committed' } }
  input.chat.dialogueOutbox = [{ requestId: 'old-command-request', method: 'generate' }]
  const saved = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.equal(saved.session.events[human.seq].data.source.rpcId, undefined)
  assert.ok(saved.warnings.some(warning => warning.fieldPath.endsWith('.source.rpcId')))
  assert.equal(Object.hasOwn(saved.chat, 'commandQueue'), false)
  assert.equal(Object.hasOwn(saved.chat, 'dialogueCommands'), false)
  assert.equal(Object.hasOwn(saved.chat, 'dialogueOutbox'), false)
  const mapped = remapMobileGameSave(saved, { chatId: 'new-chat', sessionId: 'new-session', cardPath: 'cards/new.json' }, options)
  const restored = Session.create(mapped.session.header.id, mapped.session.events, mapped.session.header, mapped.session.inheritedEventCount)
  assert.deepEqual(restored.deriveMessages().map(message => [message.role, message.content]), native.deriveMessages().map(message => [message.role, message.content]))
  assert.equal(mapped.session.events[human.seq].data.content[0].text, prose)
  assert.equal(JSON.stringify(mapped.chat).includes('old-command-request'), false)
  assert.equal(JSON.stringify(mapped.session).includes('old-command-request'), false)
})

test('readonly projection does not even evaluate excluded source.rpcId', async () => {
  const { input, native, Session } = await pinnedNativeFixture()
  const source = input.session.events.find(event => event.type === 'user/message' && event.data.source.kind === 'user').data.source
  Object.defineProperty(source, 'rpcId', { enumerable: true, get() { throw Error('rpcId was read') } })
  Object.freeze(source)
  const result = projectMobileGameSave(input, options)
  assert.deepEqual(Session.create(result.session.header.id, result.session.events, result.session.header, 0).deriveMessages(), native.deriveMessages())
  assert.equal(Object.hasOwn(source, 'rpcId'), true, 'projection does not delete from input')
  assert.equal(result.session.events.some(event => Object.hasOwn(event.data.source || event.data.message?.source || {}, 'rpcId')), false)
})

let ordinaryRpcCapture
async function captureOrdinaryStaticRpc() {
  if (ordinaryRpcCapture) return ordinaryRpcCapture
  ordinaryRpcCapture = (async () => {
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const root = await mkdtemp(join(tmpdir(), 'mobile-static-default-shape-'))
    try {
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { registerHooks, createRequire } from 'node:module';
        import { pathToFileURL } from 'node:url';
        import { readFile } from 'node:fs/promises';
        import { join } from 'node:path';
        const requireHost = createRequire(process.env.DSH_BOOT_MODULE);
        registerHooks({resolve(specifier, context, next) {
          if (specifier.startsWith('@deepseek-ai/')) {
            try { return {url:pathToFileURL(requireHost.resolve(specifier)).href,shortCircuit:true}; } catch {}
          }
          return next(specifier, context);
        }});
        const { createPluginHost } = await import('./tests/fixtures/plugin-host.mjs');
        const { createInitializationNative } = await import('./tests/fixtures/conversation-initialization-native.mjs');
        const { createChatJournalStore } = await import('./tavern-plugin/lib/domain/chat-journal-store.js');
        const native = await createInitializationNative(process.env.DSH_BOOT_MODULE, {assembleStablePrefix:false});
        // Use the actual pinned host title service/provider, not hand-authored
        // title events. These are the default dsh-base bundle policies.
        const titleService=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session-title')).href);
        const titleProvider=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session-title-first-prompt-llm')).href);
        await native.ctx.plugin(titleService.default,{fallbackMaxWords:5,fallbackMaxBytes:40,maxTitleBytes:80});
        await native.ctx.plugin(titleProvider,{targetWords:5,targetCjkCharacters:10,maxInputBytes:4096,maxOutputTokens:64,timeoutMs:60000});

        let host;
        try {
          const configure = (host, agent) => {
          host.services.set('credentials', new Proxy({}, {get(){throw Error('synthetic test must not read credentials');}}));
          const session = agent.session;
          host.services.get('agents').set(session.id, agent);
          host.services.get('sessions').set(session.id, session);
          host.services.get('sessions').flush = value => native.ctx.sessions.flush(value);
          // Adapt only host services: production startChat/pre-step/finalization stay real.
          const llm = host.services.get('llm');
          for (let proto = Object.getPrototypeOf(native.ctx.llm); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
            for (const key of Object.getOwnPropertyNames(proto)) {
              const method = Object.getOwnPropertyDescriptor(proto,key)?.value;
              if(key !== 'constructor' && typeof method === 'function' && !(key in llm)) llm[key] = method.bind(native.ctx.llm);
            }
          }
          };
          host = await createPluginHost({withTools:true,config:{mobileCapabilities:'harmonyos-basic'}});
          const session = native.target.session;
          configure(host, native.target.agent);
          const cardPayload = {kind:'text',name:'static-default.json',text:JSON.stringify({name:'Synthetic ordinary hero',first_mes:'你好，静态城市。',description:'Only synthetic prose',extensions:{regex_scripts:[],tavern_helper:{scripts:[],variables:{}}},
            character_book:{entries:[{id:0,keys:['城市'],content:'城门日落关闭',enabled:true,constant:true,extensions:{}}]}})};
          const card = (await host.rpc('importCard',{payload:cardPayload})).card;
          await host.rpc('startChat',{path:card.path,sessionId:session.id,mode:'story'});
          const data = join(process.env.DSH_HOME,'profile-data','tavern','data');
          const chatId = JSON.parse(await readFile(join(data,'sessions.json'),'utf8'))[session.id];
          const store = createChatJournalStore({dataRoot:data});
          const defaultChat = await store.read(chatId);
          const { createPresetLibrary } = await import('./tavern-plugin/lib/domain/preset-library.js');
          const { createFileResourceStore } = await import('./tavern-plugin/lib/domain/file-resources.js');
          const { createProfileDataStore } = await import('./tavern-plugin/lib/profile-data-store.js');
          // Release the exclusive mobile owner before preparing synthetic test
          // resources. Never write around the running backend's ownership guard.
          await host.dispose(); host = undefined;
          const setupStore = createProfileDataStore({dataRoot:data,mobileCapabilities:'harmonyos-basic'});
          const library = createPresetLibrary({resources:createFileResourceStore({dataRoot:data}),state:setupStore,prepareImport:value=>value});
          const preset = await library.import({name:'static-preset.json',text:JSON.stringify({prompts:[{identifier:'main',name:'Static rule',role:'system',content:'只叙述普通静态故事',enabled:true}],prompt_order:[{order:[{identifier:'main',enabled:true}]}],extensions:{regex_scripts:[]}})});
          await library.select(preset.path);
          await setupStore.close();
          host = await createPluginHost({withTools:true,config:{mobileCapabilities:'harmonyos-basic'}});
          configure(host, native.target.agent);
          // A second real native Agent gives startChat a genuinely new ordinary game.
          // Match the four native schemas observed in the isolated real-host E2E.
          // Registration only: the synthetic model never requests any tool.
          for (const name of ['tavern_read_skill_reference','tavern_read_variables','tavern_recall_history','worldbook_search']) {
            const definition=host.registeredTools.get(name);
            assert.ok(definition,'missing built-in tool '+name);
            native.ctx.tools.register(definition);
          }
          const handle = await native.ctx.agents.create({sessionId:'ordinary-static-session',agentOptions:{provider:'initialization-fixture',model:'text'}});
          try {
            const second = handle.agent.session;
            host.services.get('agents').set(second.id,handle.agent);
            host.services.get('sessions').set(second.id,second);
            await host.rpc('startChat',{path:card.path,sessionId:second.id,mode:'story'});
            const id = JSON.parse(await readFile(join(data,'sessions.json'),'utf8'))[second.id];
            const opened = await createChatJournalStore({dataRoot:data}).read(id);
            // Connect real production hooks to the fixture's real native Agent loop.
            for (const name of ['agent/pre-step','agent/turn-stopping','system-prompt/assemble']) {
              for (const handler of host.eventHandlers.get(name) || []) {
                // plugin-host has no Cordis serial()/preset compaction group.
                // Omit only its unrelated pressure-compaction policy; the actual
                // mobile guards, foreground preparation and commit hooks run.
                if (name === 'agent/pre-step' && handler.toString().includes('configureAgentCompaction')) continue;
                native.ctx.on(name,handler);
              }
            }
            native.ctx.on('agent/error', payload => console.error('SYNTHETIC_AGENT_ERROR', String(payload.error?.stack || payload.error || payload)));
            handle.agent.followup({id:'ordinary-static-input',role:'user',source:{kind:'user'},content:[{type:'text',text:'走到城市城门。'}]});
            await handle.agent.whenIdle();
            await native.ctx.sessionTitle.refresh(second);
            const chat = await createChatJournalStore({dataRoot:data}).read(id);
            const read = {chat,revisions:[],card:{path:card.path,payload:cardPayload},session:{header:structuredClone(second.header),inheritedEventCount:second.inheritedEventCount,events:structuredClone(second.snapshotEvents())},tavernVersion:'2.7.0',exportedAt:1};
            const revisions = new Set([...(chat.timeline?.checkpoints || []).map(cp=>cp.beforeRevision)]);
            for (const revision of [...revisions].sort((a,b)=>a-b)) read.revisions.push({revision,state:await createChatJournalStore({dataRoot:data}).readRevision(id,revision)});
            console.log('STATIC_DEFAULT_CAPTURE:'+JSON.stringify({input:read,defaultChat,opened,modelRequests:native.requests.length}));
          } finally {await handle.dispose();}
        } finally {if(host) await host.dispose(); await native.dispose();}
      `], { env: { ...process.env, DSH_HOME: root, HOME: root, XDG_CONFIG_HOME: join(root, 'config'), DSH_TAVERN_DATA_PROFILE: 'tavern' },
        cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', timeout: 60000, maxBuffer: 8 * 1024 * 1024 })
      assert.ifError(child.error)
      assert.equal(child.status, 0, child.stdout + child.stderr)
      const line = child.stdout.split('\n').find(line => line.startsWith('STATIC_DEFAULT_CAPTURE:'))
      assert.ok(line, child.stdout + child.stderr)
      return {...JSON.parse(line.slice('STATIC_DEFAULT_CAPTURE:'.length)), captureLog:child.stderr}
    } finally { await rm(root, { recursive: true, force: true }) }
  })()
  return ordinaryRpcCapture
}

test('real startChat and native foreground static defaults are portable without rejecting static snapshots', async () => {
  const captured = await captureOrdinaryStaticRpc()
  assert.equal(captured.input.chat.mode, 'story')
  assert.ok(captured.opened.runtimePresetSnapshot)
  assert.ok(captured.input.chat.preparedWorldBook, captured.captureLog)
  assert.ok(captured.modelRequests > 0, 'only the scripted native model is called')
  console.log('Static default shapes:', JSON.stringify({ cleanPreset: captured.defaultChat.runtimePresetSnapshot === null ? 'null' : Object.keys(captured.defaultChat.runtimePresetSnapshot),
    selectedPreset: Object.keys(captured.opened.runtimePresetSnapshot), preparedBook: Object.keys(captured.input.chat.preparedWorldBook) }))

  const result = projectMobileGameSave(captured.input, options)
  const expected = structuredClone(captured.input.chat.runtimePresetSnapshot)
  delete expected.compatibilityPreset.previewPath
  assert.deepEqual(result.chat.runtimePresetSnapshot, expected)
  assert.ok(result.warnings.some(warning=>warning.fieldPath==='$.chat.runtimePresetSnapshot.compatibilityPreset.previewPath'))
  assert.deepEqual(result.chat.preparedWorldBook, captured.input.chat.preparedWorldBook)
  captured.input.chat.mobileGenerationSettings = {
    schema: 1,
    foreground: { provider: 'p', model: 'foreground', reasoningEffort: 'high', maxTokens: 800 },
    candidate: { provider: 'p', model: 'candidate', maxTokens: 256 },
    updatedAt: 123
  }
  captured.input.chat.generationConfigRevision = 9
  const withSettings = projectMobileGameSave(captured.input, options)
  assert.deepEqual(withSettings.chat.mobileGenerationSettings, captured.input.chat.mobileGenerationSettings)
  assert.equal(withSettings.chat.generationConfigRevision, 9)
  const restoredSettings = readMobileGameSave(buildMobileGameSave(captured.input, options), options)
  assert.deepEqual(restoredSettings.chat.mobileGenerationSettings, withSettings.chat.mobileGenerationSettings)
  assert.equal(restoredSettings.chat.generationConfigRevision, 9)
})

test('captured ordinary snapshots roundtrip and remap safely; scripts, nonempty variables and pending inbox still fail closed', async () => {
  const { input } = await captureOrdinaryStaticRpc()
  const { createRequire } = await import('node:module')
  const { pathToFileURL } = await import('node:url')
  const require = createRequire(process.env.DSH_BOOT_MODULE)
  const { Session } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)
  const expected = projectMobileGameSave(input, options)
  const actual = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.deepEqual(actual.chat, expected.chat)
  assert.deepEqual(actual.revisions, expected.revisions)
  const source = Session.fromRestore(input.session.header.id, structuredClone(expected.session.events), structuredClone(expected.session.header), expected.session.inheritedEventCount, 'detached')
  const restored = Session.fromRestore(actual.session.header.id, structuredClone(actual.session.events), structuredClone(actual.session.header), actual.session.inheritedEventCount, 'detached')
  assert.deepEqual(restored.deriveMessages(), source.deriveMessages())
  const mapped = remapMobileGameSave(actual, {chatId:'mapped-ordinary',sessionId:'mapped-session',cardPath:'cards/mapped.json',branchId:'mapped-branch'}, options)
  assert.equal(mapped.chat.preparedWorldBook.branchId, 'mapped-branch')
  assert.equal(mapped.chat.preparedWorldBook.revision, actual.chat.preparedWorldBook.revision)
  for (const mutate of [
    value => { value.chat.runtimePresetSnapshot.regexScripts.push({enabled:false,findRegex:'x',replaceString:'y'}) },
    value => { value.chat.runtimePresetSnapshot.compatibilityPresetDocument.prompts[0].content = '<% evil %>'; value.chat.runtimePresetSnapshot.compatibilityPresetDocument.prompts[0].enabled = false },
    value => { value.chat.runtimePresetSnapshot.compatibilityPreset.dshPreset.regex.push({content:'bad'}) },
    value => { value.chat.preparedWorldBook.scripts = ['bad'] },
    value => { value.chat.messages[0].variables = [{hp:1}] },
    value => { value.session.events.find(event=>event.type==='agent/inbox/spliced' && event.data.removedCount).data.removedCount = 0 }
  ]) {
    const bad = structuredClone(input); mutate(bad)
    assert.throws(()=>projectMobileGameSave(bad,options), /Mobile save|动态能力/)
  }
})

function archiveLocations(buffer) {
  const end = buffer.length - 22
  assert.equal(buffer.readUInt32LE(end), 0x06054b50)
  const centralStart = buffer.readUInt32LE(end + 16), entries = []
  let cursor = centralStart
  for (let index = 0; index < buffer.readUInt16LE(end + 10); index++) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50)
    const size = buffer.readUInt16LE(cursor + 28), extra = buffer.readUInt16LE(cursor + 30), comment = buffer.readUInt16LE(cursor + 32)
    const local = buffer.readUInt32LE(cursor + 42)
    entries.push({central:cursor,local,name:buffer.toString('utf8',cursor+46,cursor+46+size),
      data:local+30+buffer.readUInt16LE(local+26)+buffer.readUInt16LE(local+28),centralEnd:cursor+46+size+extra+comment})
    cursor += 46 + size + extra + comment
  }
  return {end,centralStart,entries}
}

test('phone ZIP preflight checks actual CRC even when central/local agree on an incorrect CRC', () => {
  const bytes = buildGameSave(fixture()), {entries} = archiveLocations(bytes), first = entries[0]
  const changed = Buffer.from(bytes), wrongCrc = (bytes.readUInt32LE(first.central+16)^1)>>>0
  changed.writeUInt32LE(wrongCrc,first.central+16); changed.writeUInt32LE(wrongCrc,first.local+14)
  assert.throws(()=>readMobileGameSave(changed,options), /CRC/)
})

test('phone ZIP preflight rejects symlink/special attrs and local/central name, flags or method mismatch', () => {
  const bytes = buildGameSave(fixture()), {entries} = archiveLocations(bytes), first = entries[0]
  for (const mode of [0xa1ff,0x11ff,0x21ff,0x41ed,0x61ff,0xc1ff]) {
    const changed = Buffer.from(bytes)
    changed.writeUInt16LE((3<<8)|20, first.central+4)
    changed.writeUInt32LE((mode*65536)>>>0, first.central+38)
    assert.throws(()=>readMobileGameSave(changed,options), /special|symlink|attributes/)
  }
  for (const change of [
    buffer=>{buffer[first.local+30] ^= 1},
    buffer=>buffer.writeUInt16LE(0,first.local+6),
    buffer=>buffer.writeUInt16LE(0,first.local+8),
    buffer=>buffer.writeUInt32LE((buffer.readUInt32LE(first.local+14)^1)>>>0,first.local+14)
  ]) {
    const changed = Buffer.from(bytes); change(changed)
    assert.throws(()=>readMobileGameSave(changed,options), /local|central|CRC/)
  }
})

test('phone ZIP preflight rejects multi-disk, imprecise central size, overlapping/cross-central locals and expanded-size bombs', () => {
  const bytes = buildGameSave(fixture()), layout = archiveLocations(bytes), first=layout.entries[0], second=layout.entries[1]
  for (const change of [
    buffer=>buffer.writeUInt16LE(1,layout.end+4),
    buffer=>buffer.writeUInt16LE(1,layout.end+6),
    buffer=>buffer.writeUInt16LE(1,first.central+34),
    buffer=>buffer.writeUInt16LE(1,layout.end+8),
    buffer=>buffer.writeUInt32LE(buffer.readUInt32LE(layout.end+12)-1,layout.end+12),
    buffer=>{const size=second.local-first.data+10;buffer.writeUInt32LE(size,first.central+20);buffer.writeUInt32LE(size,first.local+18)},
    buffer=>{const size=layout.centralStart-first.data+1;buffer.writeUInt32LE(size,first.central+20);buffer.writeUInt32LE(size,first.local+18)},
    buffer=>{const size=151*1024*1024;buffer.writeUInt32LE(size,first.central+24);buffer.writeUInt32LE(size,first.local+22)}
  ]) {
    const changed = Buffer.from(bytes); change(changed)
    assert.throws(()=>readMobileGameSave(changed,options), /disk|directory|central|overlap|150 MiB/)
  }
})

function withZipDescriptors(source, signed) {
  const layout = archiveLocations(source), locals = [], central = []
  let offset = 0
  for (const entry of layout.entries) {
    const compressed = source.readUInt32LE(entry.central+20), size = source.readUInt32LE(entry.central+24), crc = source.readUInt32LE(entry.central+16)
    const local = Buffer.from(source.subarray(entry.local,entry.data+compressed))
    local.writeUInt16LE(local.readUInt16LE(6)|8,6)
    local.writeUInt32LE(0,14); local.writeUInt32LE(0,18); local.writeUInt32LE(0,22)
    const descriptor = Buffer.alloc(signed?16:12), start = signed?4:0
    if (signed) descriptor.writeUInt32LE(0x08074b50)
    descriptor.writeUInt32LE(crc,start); descriptor.writeUInt32LE(compressed,start+4); descriptor.writeUInt32LE(size,start+8)
    const record = Buffer.from(source.subarray(entry.central,entry.centralEnd))
    record.writeUInt16LE(record.readUInt16LE(8)|8,8); record.writeUInt32LE(offset,42)
    record.writeUInt16LE((3<<8)|20,4); record.writeUInt32LE((0x81a4*65536)>>>0,38)
    locals.push(local,descriptor); central.push(record); offset += local.length+descriptor.length
  }
  const directory = Buffer.concat(central), end = Buffer.from(source.subarray(layout.end))
  end.writeUInt32LE(directory.length,12); end.writeUInt32LE(offset,16)
  return Buffer.concat([...locals,directory,end])
}

test('phone ZIP keeps ordinary unencrypted original saves compatible, including signed/unsigned descriptors and regular Unix attrs', () => {
  const original = buildGameSave(fixture())
  const baseline = readMobileGameSave(original,options)
  for (const signed of [true,false]) {
    const archive = withZipDescriptors(original,signed)
    const restored = readMobileGameSave(archive,options)
    assert.deepEqual(restored.chat,baseline.chat)
    assert.deepEqual(restored.session,baseline.session)
    const changed = Buffer.from(archive), first=archiveLocations(changed).entries[0]
    const descriptor=first.data+changed.readUInt32LE(first.central+20)
    changed[descriptor+(signed?4:0)] ^= 1
    assert.throws(()=>readMobileGameSave(changed,options), /descriptor/)
  }
})

async function withNativeRecoveryHistory(run) {
  const { createRequire } = await import('node:module')
  const { fileURLToPath, pathToFileURL } = await import('node:url')
  const require = createRequire(process.env.DSH_BOOT_MODULE)
  const { Session } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)
  const { AssistantStreamAccumulator } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href)
  const { prepareExpandedPatch } = await import('../tavern-plugin/lib/domain/host-session-patch.js')
  const patch = await prepareExpandedPatch(fileURLToPath(new URL('../../../../', pathToFileURL(process.env.DSH_BOOT_MODULE))), {version:'0.1.5-rc.2'})
  try {
    const { appendSessionEvent } = await import('../tavern-plugin/lib/domain/session-events.js')
    const { clearFailedTurnSurface, clearRegenerationAttemptSurface, locateRollbackSurface, planRegenerationSurface, regenerationProjection, applyRegenerationProjection } = await import('../tavern-plugin/lib/domain/rollback-surface.js')
    const { replaceSessionSurface } = await import('../tavern-plugin/lib/domain/session-surface-mutations.js')
    const { restoreSurface } = await import('../tavern-plugin/lib/domain/surface-restoration.js')
    const input=fixture(), session=Session.create('session-old',undefined,{id:'session-old',version:3,createdAt:1,isSeeded:false,agentPreset:'tavern'})
    const add=(type,data,intent)=>appendSessionEvent(session,type,data,intent)
    const user=(id,text,source={kind:'user'})=>add('user/message',{id,role:'user',content:[{type:'text',text}],source},{surfaceOp:'append'})
    const body=(id,text,turn)=>add('assistant/message',{turn,step:1,message:{id,role:'assistant',content:[{type:'text',text}],source:{kind:'model',provider:'synthetic',model:'text'}}},{surfaceOp:'append'})
    add('turn/start',{turn:1});add('step/start',{turn:1,step:1});user('original-input',prose);const original=body('original-body','Original static prose',1);add('step/end',{turn:1,step:1});add('turn/end',{turn:1,reason:{kind:'completed'}})
    const originalNodes=[...session.surface.nodes]
    add('turn/start',{turn:2});user('aborted-input','cancel this turn');add('step/start',{turn:2,step:1})
    const rawFailure={message:'SYNTHETIC_PRIVATE_ERROR_TEXT',code:'ABORTED',status:499,providerRetryAfterMs:10,requestId:'SYNTHETIC_PRIVATE_REQUEST_ID',stack:'SYNTHETIC_PRIVATE_STACK',headers:{authorization:'SYNTHETIC_PRIVATE_HEADER'},request:{token:'SYNTHETIC_PRIVATE_TOKEN'}}
    const stream=new AssistantStreamAccumulator();stream.push({time:10,chunk:{type:'finish',reason:{kind:'aborted',failure:rawFailure}}})
    add('assistant/attempt',{turn:2,step:1,stream:stream.snapshot()});add('step/end',{turn:2,step:1});add('turn/end',{turn:2,reason:{kind:'aborted',reason:{kind:'user'}}})
    assert.ok(clearFailedTurnSurface({session,turn:2})>0)
    const eventStart=session.seq
    add('turn/start',{turn:3});user('failed-regen-input','static regeneration guidance',{kind:'plugin',plugin:'dsh-tavern-regen',regenerationId:'OLD_REGEN_TRANSACTION'});add('step/start',{turn:3,step:1})
    const error={...rawFailure,code:'SERVER',status:503};const errorStream=new AssistantStreamAccumulator();errorStream.push({time:20,chunk:{type:'finish',reason:{kind:'error',failure:error}}})
    add('assistant/attempt',{turn:3,step:1,stream:errorStream.snapshot()});add('step/end',{turn:3,step:1});add('turn/end',{turn:3,reason:{kind:'error',error}})
    assert.ok(clearRegenerationAttemptSurface({session,eventStart})>0)
    const regenStart=session.seq
    add('turn/start',{turn:4});user('successful-regen-input',prose,{kind:'plugin',plugin:'dsh-tavern-regen',regenerationId:'OLD_REGEN_TRANSACTION'});add('step/start',{turn:4,step:1});body('new-body','New static prose',4);add('step/end',{turn:4,step:1});add('turn/end',{turn:4,reason:{kind:'completed'}})
    const plan=planRegenerationSurface({events:session.snapshotEvents(),nodes:session.surface.nodes,oldAssistantSeq:original.seq,eventStart:regenStart})
    applyRegenerationProjection(session,regenerationProjection(plan,{turn:1,step:1,stream:[],message:{id:'projection-body',role:'assistant',content:[{type:'text',text:'New static prose'}],source:{kind:'model',provider:'synthetic',model:'text'}}},'settled-regeneration'))
    const rollback=locateRollbackSurface({events:session.snapshotEvents(),nodes:session.surface.nodes,turn:1})
    assert.ok(rollback)
    replaceSessionSurface(session,'assistant/message',{turn:rollback.turn,step:rollback.step,message:{id:'rollback-body',role:'assistant',content:[],source:rollback.source}},
      {start:rollback.userSeq,end:rollback.endSeq,sourceEventSeqs:[...rollback.shadowedSeqs]})
    restoreSurface(session,originalNodes)
    input.session={header:structuredClone(session.header),inheritedEventCount:session.inheritedEventCount,events:structuredClone(session.snapshotEvents())}
    input.chat.messages=[{role:'user',text:prose},{role:'assistant',turn:1,text:'Original static prose'}]
    await run({input,session,Session,rawFailure,originalNodes})
    assert.equal((await patch.verifyFilesUnchanged()).length,8,'native patch is in-memory only')
  } finally {patch.dispose()}
}

test('actual pinned abort/failure cleanup, regeneration, rollback and undo restore roundtrip without old transactions or error credentials', async () => {
  await withNativeRecoveryHistory(async ({input,session,Session})=>{
    const before=structuredClone(input)
    const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
    const restored=Session.fromRestore(saved.session.header.id,structuredClone(saved.session.events),structuredClone(saved.session.header),saved.session.inheritedEventCount,'detached')
    assert.deepEqual(restored.deriveMessages(),session.deriveMessages())
    assert.deepEqual(restored.surface.nodes,session.surface.nodes)
    assert.deepEqual(saved.chat.messages,input.chat.messages)
    assert.ok(saved.session.events.some(event=>event.data?.tavernRestoredSurfaceSeqs?.length))
    const json=JSON.stringify(saved)
    assert.equal(json.includes('SYNTHETIC_PRIVATE_'),false)
    assert.equal(json.includes('OLD_REGEN_TRANSACTION'),false)
    assert.ok(saved.warnings.some(warning=>warning.fieldPath.endsWith('.regenerationId')))
    assert.ok(saved.warnings.some(warning=>warning.fieldPath.includes('.failure.message') || warning.fieldPath.includes('.error.message')))
    assert.deepEqual(input,before,'projection is readonly')
  })
})

test('recovery support remains closed to arbitrary plugins, executable content, unknown failures and forged replacement provenance', async () => {
  await withNativeRecoveryHistory(async ({input})=>{
    const saved=projectMobileGameSave(input,options)
    const find=(save,plugin)=>save.session.events.find(event=>event.data?.source?.plugin===plugin)
    for (const plugin of ['dsh-tavern-failed-turn-cleanup','dsh-tavern-regeneration-abort','dsh-tavern-surface-restore']) {
      const bad=structuredClone(input)
      find(bad,plugin).data.content=[{type:'text',text:'not a tombstone'}]
      assert.throws(()=>projectMobileGameSave(bad,options),/empty user tombstone/)
    }
    for (const change of [
      event=>{event.data.source.plugin='arbitrary-plugin'},
      event=>{event.data.content=[{type:'image',attachment:{id:'unsupported'}}]},
      event=>{event.data.source.scripts=[{content:'execute()'}]},
      event=>{event.data.role='assistant'}
    ]) {
      const bad=structuredClone(input);change(find(bad,'dsh-tavern-regen'))
      assert.throws(()=>projectMobileGameSave(bad,options))
    }
    for (const change of [
      event=>{event.data.stream[0].chunk.reason.failure.code='OPAQUE_PROVIDER_TRANSACTION'},
      event=>{delete event.data.stream[0].chunk.reason.failure.code},
      event=>{event.data.stream[0].chunk.type='tool-call-start'},
      event=>{event.data.stream[0].chunk.reason.kind='unknown'}
    ]) {
      const bad=structuredClone(input);change(bad.session.events.find(event=>event.type==='assistant/attempt'))
      assert.throws(()=>projectMobileGameSave(bad,options),/unsupported value|unsupported native stream|missing field/)
    }
    const projection=saved.session.events.find(event=>event.type==='assistant/message'&&event.sourceEventSeqs?.length&&!event.data.tavernRestoredSurfaceSeqs)
    assert.ok(projection)
    for(const change of [
      event=>{event.surfaceOp='append'},
      event=>{event.data.usage={inputTokens:1,outputTokens:1}},
      event=>{event.sourceEventSeqs=[]}
    ]) {
      const bad=structuredClone(saved);change(bad.session.events[projection.seq])
      assert.throws(()=>projectMobileGameSave(bad,options),/provenance|sources/)
    }
    const mapped=remapMobileGameSave(saved,{chatId:'new-chat',sessionId:'new-session',cardPath:'cards/new.json',branchId:'new-branch'},options)
    assert.equal(mapped.session.header.id,'new-session')
    assert.deepEqual(mapped.chat.messages,input.chat.messages)
    assert.equal(JSON.stringify(mapped).includes('OLD_REGEN_TRANSACTION'),false)
  })
})

test('bounded failures exclude diagnostic getters structurally and warn without reading secret values', async () => {
  await withNativeRecoveryHistory(async ({input})=>{
    for(const event of input.session.events) {
      const error=event.type==='assistant/attempt'?event.data.stream[0].chunk.reason.failure:event.type==='turn/end'?event.data.reason.error:undefined
      if(!error)continue
      for(const key of ['message','stack','headers','request','requestId']) {
        Object.defineProperty(error,key,{enumerable:true,get(){throw Error('diagnostic secret was read')}})
      }
    }
    const projected=projectMobileGameSave(input,options)
    const failure=projected.session.events.find(event=>event.type==='assistant/attempt').data.stream[0].chunk.reason.failure
    assert.deepEqual(failure,{code:'ABORTED',status:499,providerRetryAfterMs:10,message:'Model request failed'})
    assert.ok(projected.warnings.some(warning=>warning.code==='TAVERN_MOBILE_SAVE_ERROR_TEXT_OMITTED'))
    assert.ok(projected.warnings.some(warning=>warning.fieldPath.endsWith('.requestId')))
  })
})

test('real pinned Agent aborted/error terminal records and subsequent static regeneration input roundtrip after cleanup', async () => {
  const {spawnSync}=await import('node:child_process')
  const {mkdtemp,rm}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const root=await mkdtemp(join(tmpdir(),'mobile-native-failure-'))
  try {
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      import {registerHooks,createRequire} from 'node:module';
      import {pathToFileURL} from 'node:url';
      const requireHost=createRequire(process.env.DSH_BOOT_MODULE);
      registerHooks({resolve(specifier,context,next){
        if(specifier.startsWith('@deepseek-ai/'))try{return {url:pathToFileURL(requireHost.resolve(specifier)).href,shortCircuit:true}}catch{}
        return next(specifier,context);
      }});
      const {createInitializationNative}=await import('./tests/fixtures/conversation-initialization-native.mjs');
      const {clearFailedTurnSurface}=await import('./tavern-plugin/lib/domain/rollback-surface.js');
      let attempt=0;
      const h=await createInitializationNative(process.env.DSH_BOOT_MODULE,{assembleStablePrefix:false,modelStream:async function*(){
        attempt++;
        if(attempt===1)h.target.agent.cancel({kind:'user'});
        if(attempt<=2){yield {type:'finish',reason:{kind:attempt===1?'aborted':'error',failure:{code:attempt===1?'ABORTED':'CONTEXT_WINDOW_EXCEEDED',message:'SYNTHETIC_PRIVATE_ERROR_TEXT',requestId:'SYNTHETIC_PRIVATE_REQUEST_ID'}}};return}
        yield {type:'block-start',index:0,blockType:'text'};
        yield {type:'block-end',index:0,block:{type:'text',text:'Successful static regeneration'}};
        yield {type:'finish',reason:{kind:'stop'}};
      }});
      try {
        const agent=h.target.agent;
        agent.session.append('system/message',{turn:0,step:0,message:{id:'native-system',role:'system',content:[{type:'text',text:'Synthetic static system prompt'}],source:{kind:'plugin',plugin:'@deepseek-ai/dsh-system-prompt',form:'instructions'}}},{surfaceOp:'append'});
        for(let turn=1;turn<=3;turn++){
          agent.followup({id:'native-input-'+turn,role:'user',content:[{type:'text',text:'Static user input'}],source:turn===3?{kind:'plugin',plugin:'dsh-tavern-regen',regenerationId:'OLD_REGEN_TRANSACTION'}:{kind:'user'}});
          await agent.whenIdle();
          if(turn<=2)clearFailedTurnSurface({session:agent.session,turn});
        }
        const session=agent.session;
        console.log('MOBILE_NATIVE_FAILURE='+JSON.stringify({header:session.header,inheritedEventCount:session.inheritedEventCount,events:session.snapshotEvents()}));
      }finally{await h.dispose()}
    `],{cwd:process.cwd(),env:{...process.env,HOME:root,DSH_HOME:join(root,'dsh'),XDG_CONFIG_HOME:join(root,'config')},encoding:'utf8',timeout:30000,maxBuffer:4*1024*1024})
    assert.equal(child.status,0,(child.stderr||child.stdout).slice(-3000))
    const line=child.stdout.split('\n').find(line=>line.startsWith('MOBILE_NATIVE_FAILURE='))
    assert.ok(line,'native capture completed')
    const input=fixture();input.session=JSON.parse(line.slice('MOBILE_NATIVE_FAILURE='.length));input.chat.sessionId=input.session.header.id
    const before=structuredClone(input)
    const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
    const ends=saved.session.events.filter(event=>event.type==='turn/end')
    assert.deepEqual(ends.map(event=>event.data.reason.kind),['aborted','error','completed'])
    assert.equal(ends[1].data.reason.error.code,'CONTEXT_WINDOW_EXCEEDED')
    assert.ok(saved.session.events.some(event=>event.type==='assistant/message'&&event.data.message.content.some(block=>block.text==='Successful static regeneration')))
    assert.equal(JSON.stringify(saved).includes('SYNTHETIC_PRIVATE_'),false)
    assert.equal(JSON.stringify(saved).includes('OLD_REGEN_TRANSACTION'),false)
    const {createRequire}=await import('node:module')
    const {pathToFileURL}=await import('node:url')
    const requireHost=createRequire(process.env.DSH_BOOT_MODULE)
    const {Session}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session')).href)
    const replay=Session.fromRestore(saved.session.header.id,structuredClone(saved.session.events),structuredClone(saved.session.header),saved.session.inheritedEventCount,'detached')
    assert.ok(replay.deriveMessages().some(message=>message.content.some(block=>block.text==='Successful static regeneration')))
    const pending=structuredClone(input)
    const consumed=pending.session.events.findLast(event=>event.type==='agent/inbox/spliced'&&event.data.removedCount>0)
    assert.ok(consumed)
    consumed.data.removedCount=0
    assert.throws(()=>projectMobileGameSave(pending,options),/pending input|inbox/)
    assert.deepEqual(input,before)
  }finally{await rm(root,{recursive:true,force:true})}
})

test('native Tavern preset selection is portable but arbitrary presets and credentials are not', () => {
  const input = fixture()
  input.session.events = [{ seq: 0, type: 'agent-preset/selected', data: { agentPreset: 'tavern' } }]
  Object.defineProperty(input.session.events[0].data, 'credentials', { enumerable: true, get() { throw Error('credentials must never be read') } })
  const projected = projectMobileGameSave(input, options)
  assert.deepEqual(projected.session.events[0].data, { agentPreset: 'tavern' })
  const restored = readMobileGameSave(buildMobileGameSave(input, options), options)
  assert.deepEqual(restored.session.events[0].data, { agentPreset: 'tavern' })
  for (const agentPreset of ['code', 'plugin-preset', '', undefined]) {
    const invalid = fixture()
    invalid.session.events = [{ seq: 0, type: 'agent-preset/selected', data: { agentPreset } }]
    assert.throws(() => projectMobileGameSave(invalid, options), /agentPreset/)
  }
})


test('real ordinary request declarations are removed with a persisted warning while native static history remains restorable', async () => {
  const {input}=await captureOrdinaryStaticRpc()
  const requests=input.session.events.filter(event=>event.type==='request/header')
  assert.ok(requests.length)
  const tools=requests[0].data.header.tools
  assert.deepEqual(tools.map(tool=>tool.name).sort(),['tavern_read_skill_reference','tavern_read_variables','tavern_recall_history','worldbook_search'].sort())
  const before=structuredClone(input)
  const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
  for(const event of saved.session.events.filter(event=>event.type==='request/header'))assert.equal(Object.hasOwn(event.data.header,'tools'),false)
  assert.ok(saved.warnings.some(row=>row.code==='TAVERN_MOBILE_SAVE_STATIC_TOOL_DECLARATIONS_OMITTED'&&row.fieldPath.endsWith('.header.tools')))
  const {createRequire}=await import('node:module');const {pathToFileURL}=await import('node:url')
  const requireHost=createRequire(process.env.DSH_BOOT_MODULE)
  const {Session}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session')).href)
  const source=Session.fromRestore(input.session.header.id,structuredClone(input.session.events),structuredClone(input.session.header),input.session.inheritedEventCount,'detached')
  const restored=Session.fromRestore(saved.session.header.id,structuredClone(saved.session.events),structuredClone(saved.session.header),saved.session.inheritedEventCount,'detached')
  assert.deepEqual(restored.deriveMessages(),source.deriveMessages())
  assert.deepEqual(restored.surface.nodes,source.surface.nodes)
  assert.deepEqual(restored.requestHeader().config,source.requestHeader().config)
  assert.equal(Object.hasOwn(restored.requestHeader(),'tools'),false)
  assert.deepEqual(input,before)
})

test('known declaration payloads and credential getters are never read, and their removal is explicitly warned', async () => {
  const {input}=await pinnedNativeFixture()
  const header=input.session.events.find(event=>event.type==='request/header').data.header
  let reads=0
  const excluded=()=>{reads++;throw Error('declaration/credential payload was read')}
  header.tools=['tavern_read_skill_reference','tavern_read_variables','tavern_recall_history','worldbook_search'].map(name=>{
    const tool={name}
    for(const key of ['description','parameters'])Object.defineProperty(tool,key,{enumerable:true,get:excluded})
    return tool
  })
  Object.defineProperty(header,'credentials',{enumerable:true,get:excluded})
  Object.defineProperty(header.config,'apiKey',{enumerable:true,get:excluded})
  const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
  assert.equal(reads,0)
  const restoredHeader=saved.session.events.find(event=>event.type==='request/header').data.header
  assert.equal(Object.hasOwn(restoredHeader,'tools'),false)
  assert.equal(Object.hasOwn(restoredHeader,'credentials'),false)
  assert.equal(Object.hasOwn(restoredHeader.config,'apiKey'),false)
  for(const path of ['.header.tools','.header.credentials','.header.config.apiKey'])assert.ok(saved.warnings.some(row=>row.fieldPath.endsWith(path)))
  assert.deepEqual(saved.manifest.mobileProjection.warnings,saved.warnings)
  assert.equal(header.tools.length,4)
  assert.equal(Object.getOwnPropertyDescriptor(header.tools[0],'parameters').get,excluded)
})

test('unknown/duplicate tool names, unreviewed envelopes and all tool execution history stay rejected', async () => {
  const {input}=await pinnedNativeFixture()
  const declaration={name:'worldbook_search',description:'synthetic declaration not imported',parameters:{type:'object'}}
  for(const tools of [
    [{...declaration,name:'plugin_tool'}],
    [declaration,declaration],
    [{name:'worldbook_search'}],
    [{...declaration,execute:'executable payload'}],
    Array(5).fill(declaration),{},null
  ]) {
    const bad=structuredClone(input)
    bad.session.events.find(event=>event.type==='request/header').data.header.tools=tools
    assert.throws(()=>buildMobileGameSave(bad,options),/tool/)
  }
  for(const type of ['tool/call','tool/result','tool/start','tool/end']) {
    const bad=structuredClone(input)
    bad.session.events.find(event=>event.type==='request/header').data.header.tools=[declaration]
    bad.session.events.push({seq:bad.session.events.length,time:100,type,data:{}})
    assert.throws(()=>buildMobileGameSave(bad,options),/unsupported native event/)
  }
  for(const change of [
    event=>{event.data.message.content=[{type:'tool-call',id:'old-tool-call',name:'worldbook_search',arguments:{}}]},
    event=>{event.data.stream=[{type:'chunk',time:1,chunk:{type:'tool-call-start',index:0,id:'old-tool-call',name:'worldbook_search'}}]}
  ]) {
    const bad=structuredClone(input)
    bad.session.events.find(event=>event.type==='request/header').data.header.tools=[declaration]
    change(bad.session.events.find(event=>event.type==='assistant/message'))
    assert.throws(()=>buildMobileGameSave(bad,options),/unsupported/)
  }
})

test('native empty tools are canonically omitted, not preserved as a V3-invalid empty array', async () => {
  const {input,Session}=await pinnedNativeFixture()
  input.session.events.find(event=>event.type==='request/header').data.header.tools=[]
  const saved=projectMobileGameSave(input,options)
  const restored=Session.fromRestore(saved.session.header.id,structuredClone(saved.session.events),structuredClone(saved.session.header),saved.session.inheritedEventCount,'detached')
  assert.equal(Object.hasOwn(restored.requestHeader(),'tools'),false)
})

test('projected ordinary native history can continue with fresh host tools rather than restoring archived declarations', async () => {
  const {input}=await captureOrdinaryStaticRpc()
  const archiveInput=structuredClone(input)
  for(const event of archiveInput.session.events.filter(event=>event.type==='request/header'))for(const tool of event.data.header.tools||[]) {
    tool.description='ARCHIVED_DESCRIPTION_MUST_NOT_RETURN'
    tool.parameters={type:'object',properties:{archived:{type:'string',description:'ARCHIVED_PARAMETERS_MUST_NOT_RETURN'}}}
  }
  const saved=readMobileGameSave(buildMobileGameSave(archiveInput,options),options)
  const mapped=remapMobileGameSave(saved,{chatId:'format-continuation',sessionId:'format-continuation-session',cardPath:'cards/continued.json',branchId:'continued-branch'},options)
  const {createInitializationNative}=await import('./fixtures/conversation-initialization-native.mjs')
  const requests=[]
  const h=await createInitializationNative(process.env.DSH_BOOT_MODULE,{modelStream:async function* (request){
    requests.push({messages:structuredClone(request.messages),tools:structuredClone(request.tools)})
    yield {type:'block-start',index:0,blockType:'text'}
    yield {type:'block-end',index:0,block:{type:'text',text:'Static continuation after format restore'}}
    yield {type:'finish',reason:{kind:'stop'}}
  }})
  let handle
  try {
    const {createRequire}=await import('node:module');const {pathToFileURL}=await import('node:url')
    const requireHost=createRequire(process.env.DSH_BOOT_MODULE)
    const {defineTool}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-tools')).href)
    h.ctx.tools.register(defineTool({name:'destination_static_lookup',description:'DESTINATION_FRESH_TOOL_ONLY',
      parameters:{query:{type:'string',description:'DESTINATION_FRESH_PARAMETER_ONLY'}},
      output:{schema:{type:'string'},render:()=>[{type:'text',text:'unused synthetic output'}]},
      execute(){throw Error('continuation must not execute a tool')}}))
    const freshSchemas=h.ctx.tools.schemas()
    assert.deepEqual(freshSchemas.map(tool=>tool.name),['destination_static_lookup'])
    handle=await h.ctx.agents.create({sessionId:mapped.session.header.id,seed:mapped.session.events,
      inheritedEventCount:mapped.session.inheritedEventCount,meta:{isSeeded:mapped.session.header.isSeeded,agentPreset:'tavern'},
      agentOptions:{provider:'initialization-fixture',model:'text'}})
    const expected=handle.agent.session.deriveMessages().filter(message=>message.role!=='system')
    const ids=new Set(expected.map(message=>message.id))
    handle.agent.followup({id:'format-continue-input',role:'user',source:{kind:'user'},content:[{type:'text',text:'Continue the restored static game'}]})
    await handle.agent.whenIdle()
    assert.equal(requests.length,1)
    assert.deepEqual(requests[0].messages.filter(message=>ids.has(message.id)),expected,'prior native user/model context reaches the real model boundary unchanged')
    assert.ok(requests[0].messages.some(message=>message.role==='system'&&message.content.some(block=>block.text?.includes('Only synthetic prose'))))
    assert.deepEqual(requests[0].tools,freshSchemas,'the actual stream sees exactly the independently registered destination schema')
    const toolJson=JSON.stringify(requests[0].tools)
    assert.ok(toolJson.includes('DESTINATION_FRESH_TOOL_ONLY'))
    assert.ok(toolJson.includes('DESTINATION_FRESH_PARAMETER_ONLY'))
    assert.equal(toolJson.includes('ARCHIVED_'),false)
    assert.equal(JSON.stringify(saved).includes('ARCHIVED_'),false)
    assert.equal(h.ctx.tools.schemas().length,1)
    assert.ok(handle.agent.session.deriveMessages().some(message=>message.content.some(block=>block.text==='Static continuation after format restore')))
    assert.ok(!handle.agent.session.snapshotEvents().some(event=>event.type==='tool/call'||event.type==='tool/result'))
  }finally{if(handle)await handle.dispose();await h.dispose()}
})


test('actual pinned host title service/provider metadata survives static archive projection without changing native history', async () => {
  const {input}=await captureOrdinaryStaticRpc()
  const titles=input.session.events.filter(event=>event.type==='session/title')
  assert.ok(titles.some(event=>event.data.source.kind==='fallback'))
  assert.ok(titles.some(event=>event.data.source.kind==='provider'&&event.data.source.provider==='session-title-first-prompt-llm'))
  const requests=input.session.events.filter(event=>event.type==='session/title-llm-request')
  assert.ok(requests.length)
  console.log('STATIC_TITLE_METADATA '+JSON.stringify(titles.map(event=>({type:event.type,sourceKind:event.data.source.kind,fields:Object.keys(event.data).sort(),sourceFields:Object.keys(event.data.source).sort()}))))
  const before=structuredClone(input)
  const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
  assert.deepEqual(saved.session.events.filter(event=>event.type==='session/title'),titles)
  assert.equal(saved.session.events.some(event=>event.type==='session/title-llm-request'),false)
  for(const request of requests) {
    const marker=saved.session.events[request.seq]
    assert.deepEqual(marker,{seq:request.seq,time:request.time,type:'dsh-tavern/mobile-save-redacted-title-request-v1',ignorable:true,data:{version:1}})
    assert.ok(saved.warnings.some(warning=>warning.code==='TAVERN_MOBILE_SAVE_TITLE_REQUEST_REDACTED'&&warning.fieldPath==='$.session.events['+request.seq+'].data'))
  }
  const {createRequire}=await import('node:module');const {pathToFileURL}=await import('node:url')
  const requireHost=createRequire(process.env.DSH_BOOT_MODULE)
  const {Session}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session')).href)
  const {foldSessionTitle}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session-title')).href)
  const source=Session.fromRestore(input.session.header.id,structuredClone(input.session.events),structuredClone(input.session.header),input.session.inheritedEventCount,'detached')
  const restored=Session.fromRestore(saved.session.header.id,structuredClone(saved.session.events),structuredClone(saved.session.header),saved.session.inheritedEventCount,'detached')
  assert.deepEqual(restored.deriveMessages(),source.deriveMessages())
  assert.deepEqual(foldSessionTitle(restored.snapshotEvents()),foldSessionTitle(source.snapshotEvents()))
  assert.deepEqual(input,before)
})


test('title request redaction never reads raw data/getters and preserves native sequence references', async () => {
  const {input:captured}=await captureOrdinaryStaticRpc()
  const input=structuredClone(captured)
  let reads=0
  const excluded=()=>{reads++;throw Error('raw title request must not be read')}
  const requests=input.session.events.filter(event=>event.type==='session/title-llm-request')
  assert.ok(requests.length)
  for(const request of requests)Object.defineProperty(request,'data',{enumerable:true,get:excluded})
  const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
  assert.equal(reads,0)
  assert.equal(saved.session.events.length,input.session.events.length)
  assert.equal(saved.session.inheritedEventCount,input.session.inheritedEventCount)
  for(const request of requests) {
    assert.deepEqual(saved.session.events[request.seq].data,{version:1})
    assert.equal(Object.getOwnPropertyDescriptor(request,'data').get,excluded)
  }
  for(const mutate of [
    event=>{event.surfaceOp='append'},
    event=>{event.sourceEventSeqs=[0]},
    event=>{event.intent={surfaceOp:'append'}}
  ]) {
    const bad=structuredClone(captured)
    mutate(bad.session.events.find(event=>event.type==='session/title-llm-request'))
    assert.throws(()=>projectMobileGameSave(bad,options),/log-only|surface/)
  }
})

test('title request markers preserve a real seeded inherited cut and never retain request fields', async () => {
  const {input:captured}=await captureOrdinaryStaticRpc()
  const input=structuredClone(captured)
  const {createRequire}=await import('node:module');const {pathToFileURL}=await import('node:url')
  const requireHost=createRequire(process.env.DSH_BOOT_MODULE)
  const {Session}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session')).href)
  const {foldSessionTitle}=await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-session-title')).href)
  const child=Session.create('seeded-title-session',structuredClone(input.session.events),{id:'seeded-title-session',version:3,createdAt:1,isSeeded:true,agentPreset:'tavern'},input.session.events.length)
  input.chat.sessionId=child.id
  for(const row of input.revisions)row.state.sessionId=child.id
  input.session={header:structuredClone(child.header),inheritedEventCount:child.inheritedEventCount,events:structuredClone(child.snapshotEvents())}
  const before=structuredClone(input)
  let reads=0
  for(const event of input.session.events.filter(event=>event.type==='session/title-llm-request')) {
    event.data={privateRequest:'SECRET_RAW_REQUEST_NOT_PORTABLE'}
    for(const key of ['system','messages','route'])Object.defineProperty(event.data,key,{enumerable:true,get(){reads++;throw Error('request field was read')}})
  }
  const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
  assert.equal(reads,0)
  assert.equal(JSON.stringify(saved).includes('SECRET_RAW_REQUEST_NOT_PORTABLE'),false)
  const restored=Session.fromRestore(saved.session.header.id,structuredClone(saved.session.events),structuredClone(saved.session.header),saved.session.inheritedEventCount,'detached')
  assert.equal(restored.inheritedEventCount,child.inheritedEventCount)
  assert.equal(restored.header.isSeeded,true)
  assert.deepEqual(restored.deriveMessages(),child.deriveMessages())
  assert.deepEqual(foldSessionTitle(restored.snapshotEvents()),foldSessionTitle(child.snapshotEvents()))
  assert.equal(saved.session.events.length,before.session.events.length)
  for(let seq=0;seq<saved.session.events.length;seq++)assert.equal(restored.isOwnSeq(seq),child.isOwnSeq(seq))
})

test('title metadata rejects unknown source/provider tags, malformed model references and dangling seqs', async () => {
  const {input}=await captureOrdinaryStaticRpc()
  for(const change of [
    event=>{event.data.source.kind='plugin'},
    event=>{event.data.source.provider='unknown-title-plugin'},
    event=>{delete event.data.source.provider},
    event=>{event.data.source.model='opaque-model-config'},
    event=>{event.data.messageSeqs=[event.seq]},
    event=>{event.data.messageSeqs=[event.data.messageSeqs[0],event.data.messageSeqs[0]]}
  ]) {
    const bad=structuredClone(input)
    change(bad.session.events.find(event=>event.type==='session/title'&&event.data.source.kind==='provider'))
    assert.throws(()=>projectMobileGameSave(bad,options),/unsupported|missing field|expected object|earlier user messages/)
  }
  const withSecrets=structuredClone(input)
  const source=withSecrets.session.events.find(event=>event.type==='session/title'&&event.data.source.kind==='provider').data.source
  Object.defineProperty(source.model,'credentials',{enumerable:true,get(){throw Error('title model credentials were read')}})
  const saved=projectMobileGameSave(withSecrets,options)
  assert.ok(saved.warnings.some(warning=>warning.fieldPath.endsWith('.source.model.credentials')))
  const marker=saved.session.events.find(event=>event.type==='dsh-tavern/mobile-save-redacted-title-request-v1')
  for(const mutate of [event=>{delete event.ignorable},event=>{event.data.version=2},event=>{event.surfaceOp='append'}]) {
    const bad=structuredClone(saved);mutate(bad.session.events[marker.seq])
    assert.throws(()=>projectMobileGameSave(bad,options),/ignorable|unsupported/)
  }
})

test('presentation metadata survives archive/remap in current and historical states without old execution identities', () => {
  const input = fixture()
  input.session.events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { id: 'player', role: 'user', content: [{ type: 'text', text: 'input' }], source: { kind: 'user' } }, intent: { surfaceOp: 'append' } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'reply', role: 'assistant', content: [{ type: 'text', text: prose }], source: { kind: 'model', provider: 'synthetic', model: 'text' } } }, intent: { surfaceOp: 'append' } },
    { seq: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } }
  ]
  input.chat.regeneratedDshTurns = { 1: 2 }
  input.chat.suppressedDshTurns = [2]
  Object.assign(input.chat.messages[0], { nativeAnchor: { turn: 1, input: 1, reply: 2 }, mobileBodyProjection: true,
    bodyEdit: { id: 'old-execution-id', seq: 2, turn: 1 } })
  const historical = structuredClone(input.chat); historical._storageRevision = 1
  historical.messages[0].text = 'historical ' + prose
  input.revisions = [{ revision: 1, state: historical }]
  const before = structuredClone(input)
  const saved = readMobileGameSave(buildMobileGameSave(input, options), options)
  const mapped = remapMobileGameSave(saved, { chatId: 'new-chat', sessionId: 'new-session', cardPath: 'cards/new.json' }, options)
  for (const state of [mapped.chat, ...mapped.revisions.map(row => row.state)]) {
    assert.deepEqual(state.regeneratedDshTurns, { 1: 2 })
    assert.deepEqual(state.suppressedDshTurns, [2])
    assert.deepEqual(state.messages[0].nativeAnchor, { turn: 1, input: 1, reply: 2 })
    assert.equal(state.messages[0].mobileBodyProjection, true)
    assert.equal(Object.hasOwn(state.messages[0], 'bodyEdit'), false)
  }
  assert.equal(mapped.chat.messages[0].text, prose)
  assert.equal(mapped.revisions[0].state.messages[0].text, historical.messages[0].text)
  assert.deepEqual(input, before)
})

test('logical turn 2 may retain physical turn 3 anchors in current and historical snapshots; broken references reject', () => {
  const input = fixture()
  const user = turn => ({ id: 'u'+turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'input' }] })
  const reply = turn => ({ turn, step: 1, message: { id: 'a'+turn, role: 'assistant', source: { kind: 'model', provider: 'synthetic', model: 'text' }, content: [{ type: 'text', text: prose }] } })
  input.session.events = [
    { seq: 0, type: 'turn/start', data: { turn: 2 } },
    { seq: 1, type: 'user/message', data: user(2), intent: { surfaceOp: 'append' } },
    { seq: 2, type: 'assistant/message', data: reply(2), intent: { surfaceOp: 'append' } },
    { seq: 3, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    { seq: 4, type: 'turn/start', data: { turn: 3 } },
    { seq: 5, type: 'user/message', data: user(3), intent: { surfaceOp: 'append' } },
    { seq: 6, type: 'assistant/message', data: reply(3), intent: { surfaceOp: 'append' } },
    { seq: 7, type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }
  ]
  input.chat.messages[0].turn = 2
  input.chat.messages[0].nativeAnchor = { turn: 3, input: 5, reply: 6 }
  input.chat.regeneratedDshTurns = { 2: 3 }
  input.chat.suppressedDshTurns = [3]
  const historical = structuredClone(input.chat); historical._storageRevision = 1
  input.revisions = [{ revision: 1, state: historical }]
  const saved = readMobileGameSave(buildMobileGameSave(input, options), options)
  for (const state of [saved.chat, ...saved.revisions.map(row => row.state)]) {
    assert.equal(state.messages[0].turn, 2)
    assert.deepEqual(state.messages[0].nativeAnchor, { turn: 3, input: 5, reply: 6 }, 'never rewrite physical anchor to fit logical turn')
  }
  for (const historical of [false, true]) for (const mutate of [
    state => { delete state.regeneratedDshTurns },
    state => { state.messages[0].nativeAnchor.reply = 5 },
    state => { state.messages[0].nativeAnchor.input = 6 },
    state => { state.messages[0].nativeAnchor.input = 1 },
    state => { state.messages[0].nativeAnchor.turn = 2 },
    state => { state.messages[0].nativeAnchor.reply = 999 },
    state => { state.regeneratedDshTurns = { 2: 999 } },
    state => { state.regeneratedDshTurns = { '02': 3 } },
    state => { state.regeneratedDshTurns = { 2: 2 } },
    state => { state.suppressedDshTurns = [3, 3] },
    state => { state.suppressedDshTurns = [999] },
    state => { state.messages[0].mobileBodyProjection = { callback: 'never' } }
  ]) {
    const bad = structuredClone(input)
    mutate(historical ? bad.revisions[0].state : bad.chat)
    assert.throws(() => buildMobileGameSave(bad, options), /nativeAnchor|native turn|logical turn|suppressedDshTurns|mobileBodyProjection|unsupported/)
  }
})

test('local Guide/preference snapshots round-trip all revisions but never include global libraries or interview answers', () => {
 const input=fixture()
 Object.assign(input.chat,{guides:[{id:'local-guide',text:'慢热但推进',createdAt:1}],
  userProfileEnabled:true,userProfileId:'foreign-profile',userProfileRevision:7,
  userProfileContextSnapshot:'【用户已确认的长期偏好】\n保留原偏好',cardContextRevision:3})
 const historical=structuredClone(input.chat);historical._storageRevision=1
 historical.guides[0].text='历史指导';historical.userProfileEnabled=false;historical.userProfileContextSnapshot='历史偏好'
 input.revisions=[{revision:1,state:historical}]
 for(const [object,key] of [[input,'guideLibrary'],[input,'userPreferenceProfile'],[input.chat,'rawAnswers'],[historical,'preferenceInterview']])
  Object.defineProperty(object,key,{enumerable:true,get(){assert.fail('global/interview getter must never be read')}})
 const saved=readMobileGameSave(buildMobileGameSave(input,options),options)
 assert.equal(saved.manifest.mobileProjection.version,3,'generation settings must not be silently discarded by older mobile readers')
 const mapped=remapMobileGameSave(saved,{chatId:'imported',sessionId:'imported-session',cardPath:'cards/imported.json'},options)
 assert.deepEqual(mapped.chat.guides,input.chat.guides)
 assert.equal(mapped.chat.userProfileContextSnapshot,input.chat.userProfileContextSnapshot)
 assert.equal(mapped.chat.userProfileId,'foreign-profile','import keeps archived snapshot identity, not a local profile lookup')
 assert.equal(mapped.chat.userProfileEnabled,true)
 assert.equal(mapped.chat.cardContextRevision,3)
 assert.deepEqual(mapped.revisions[0].state.guides,historical.guides)
 assert.equal(mapped.revisions[0].state.userProfileEnabled,false)
 assert.equal(mapped.revisions[0].state.userProfileContextSnapshot,'历史偏好')
 assert.equal(Object.hasOwn(mapped.chat,'rawAnswers'),false)
 assert.equal(Object.hasOwn(mapped,'guideLibrary'),false)
 assert.equal(Object.hasOwn(mapped.revisions[0].state,'preferenceInterview'),false)
 const legacyFiles=readZipEntries(buildMobileGameSave(fixture(),{...options,integrity:false}))
 const legacyManifest=JSON.parse(legacyFiles.get('manifest.json').toString('utf8'))
 legacyManifest.mobileProjection.version=1
 legacyFiles.set('manifest.json',Buffer.from(JSON.stringify(legacyManifest)))
 const legacy=readMobileGameSave(rezip(legacyFiles),options)
 assert.equal(legacy.manifest.mobileProjection.version,1,'v1 mobileProjection archives remain readable')
})

test('手机备份保留有效压缩摘要，排除压缩请求日志与旧执行身份', () => {
  const input = fixture()
  for (const [index, type] of ['compaction/start','compaction/summary','compaction/end'].entries()) {
    const data = {}
    Object.defineProperty(data, 'rawOutput', { enumerable: true, get() { throw new Error('must not read request log') } })
    input.session.events.push({ seq: index + 1, type, data })
  }
  input.session.events.push({ seq: 4, type: 'user/message', data: { id: 'summary-message', role: 'user', content: [{ type: 'text', text: '有效摘要' }],
    source: { kind: 'plugin', plugin: 'compact', compactionId: 'old-execution', sourceCommandId: 'old-command' } },
    intent: { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 }, sourceEventSeqs: [0,1,2] } })
  input.chat.mobileCompaction = { checkpointSecret: 'never-include-checkpoint' }
  const saved = projectMobileGameSave(input, options)
  const serialized = JSON.stringify(saved)
  assert.ok(serialized.includes('有效摘要'))
  assert.ok(!serialized.includes('old-execution'))
  assert.ok(!serialized.includes('old-command'))
  assert.ok(!serialized.includes('never-include-checkpoint'))
  assert.equal(saved.session.events[2].ignorable, true)
  assert.equal(saved.session.events[4].data.source.plugin, 'compact')
  validateMobileGameSave(saved, options)
})

test('分支继承边界经真实V3 dshsave往返和结构化新身份重映射仍保留，坏边界拒绝',async()=>{
 const {input,native}=await pinnedNativeFixture()
 input.chat.messages.unshift({role:'assistant',turn:1,text:'hidden inherited text',hidden:true,incomplete:true})
 const last=input.chat.messages.findLast(row=>row.role==='assistant')
 const ended=input.session.events.findLast(event=>event.type==='turn/end'&&event.data.turn===last.turn)
 input.chat.mobileForkBoundary={schema:1,messageCount:input.chat.messages.length,turn:last.turn,atSeq:ended.seq}
 const archive=buildMobileGameSave(input,options)
 assert.equal(JSON.parse(readZipEntries(archive).get('manifest.json')).mobileProjection.version,4)
 const saved=readMobileGameSave(archive,options)
 assert.deepEqual(saved.chat.mobileForkBoundary,input.chat.mobileForkBoundary)
 const mapped=remapMobileGameSave(saved,{chatId:'chat-new',sessionId:'session-new',cardPath:'cards/new.json',branchId:'branch-new'},options)
 assert.deepEqual(mapped.chat.mobileForkBoundary,input.chat.mobileForkBoundary)
 assert.equal(mapped.chat.id,'chat-new')
 assert.equal(mapped.chat.messages[0].hidden,true);assert.equal(mapped.chat.messages[0].incomplete,true)
 for(const bad of [{...input.chat.mobileForkBoundary,messageCount:999},{...input.chat.mobileForkBoundary,atSeq:999999},{...input.chat.mobileForkBoundary,turn:999}]){
  const broken=structuredClone(input);broken.chat.mobileForkBoundary=bad
  assert.throws(()=>buildMobileGameSave(broken,options),{code:'TAVERN_MOBILE_SAVE_UNSUPPORTED'})
 }
})

test('备份入口拒绝隐藏或未完成的继承终端',async()=>{
 const {input}=await pinnedNativeFixture()
 const last=input.chat.messages.findLast(row=>row.role==='assistant')
 const ended=input.session.events.findLast(event=>event.type==='turn/end'&&event.data.turn===last.turn)
 input.chat.mobileForkBoundary={schema:1,messageCount:input.chat.messages.length,turn:last.turn,atSeq:ended.seq}
 for(const flag of ['hidden','incomplete']){
  const broken=structuredClone(input);broken.chat.messages.at(-1)[flag]=true
  assert.throws(()=>buildMobileGameSave(broken,options),{code:'TAVERN_MOBILE_SAVE_UNSUPPORTED'})
 }
})

function declarativeSaveFixture() {
  const input = fixture()
  const card = { name:'Hero', first_mes:'Opening',
    extensions:{ dsh_tavern:{ openingSetup:{ version:2, fields:[
      { type:'text', key:'alias', label:'Alias', variable:'hero.alias' },
      { type:'multi', key:'traits', label:'Traits', options:['calm','bold'], variable:'traits' }
    ], message:'{alias}' } } } }
  input.card.payload.text = JSON.stringify(card)
  const state = input.chat
  state.cardDefinitionSnapshot = { kind:'dsh-tavern-character-workspace', version:1, name:'Hero', path:state.cardPath, raw:card }
  state.mvu = { enabled:false }
  state.macroState = { userName:'阿禾', local:{}, global:{} }
  state.mobileOpeningReview = { version:1,
    digest:createHash('sha256').update(JSON.stringify(card.extensions.dsh_tavern.openingSetup)).digest('hex'),
    userName:'阿禾',values:{alias:'chat-old cards/old.json',traits:['calm']} }
  state.variables = { stat_data:{ hero:{ alias:'chat-old cards/old.json' }, traits:['calm'] } }
  state.messages.unshift({ role:'assistant', turn:1, text:'Opening', greeting:true, swipeId:1, swipes:['Earlier','Opening'],
    variables:[{},structuredClone(state.variables)] })
  const older = structuredClone(state)
  older._storageRevision = 1
  input.revisions.push({ revision:1, state:older })
  state.timeline.checkpoints.push({ beforeRevision:1 })
  return input
}

test('phone save roundtrips only declared opening variables in current and rollback snapshots', () => {
  const input = declarativeSaveFixture()
  const bytes = buildMobileGameSave(input, options)
  const restored = readMobileGameSave(bytes, options)
  assert.equal(restored.manifest.mobileProjection.version,5)
  assert.deepEqual(restored.chat.variables,input.chat.variables)
  assert.deepEqual(restored.chat.messages[0].variables,input.chat.messages[0].variables)
  assert.deepEqual(restored.chat.macroState,input.chat.macroState)
  assert.equal(JSON.parse(restored.card.payload.text).extensions.dsh_tavern.openingSetup.version,2)
  assert.deepEqual(restored.revisions[0].state.variables,input.chat.variables)
  const mapped = remapMobileGameSave(restored,{ chatId:'new-chat',sessionId:'new-session',cardPath:'cards/new.json' },options)
  assert.equal(mapped.chat.id,'new-chat')
  assert.equal(mapped.chat.variables.stat_data.hero.alias,'chat-old cards/old.json')
})

test('phone save rejects undeclared, overlong, dynamic or misplaced opening variable state', () => {
  for (const mutate of [
    input => { delete input.chat.cardDefinitionSnapshot },
    input => { delete input.chat.mobileOpeningReview },
    input => { input.chat.variables.stat_data.traits = {invalid:true}; input.chat.messages[0].variables[1] = structuredClone(input.chat.variables) },
    input => { input.revisions[0].state.variables.stat_data.hero.extra = 3 },
    input => { input.chat.variables.stat_data.traits = ['x'.repeat(128001)] },
    input => { input.chat.variables.stat_data.hero.alias = '<% invalid %>' },
    input => { input.chat.variables.stat_data.hero.alias = JSON.parse('{"__proto__":{}}') },
    input => { input.chat.variables.stat_data.hero.alias = { scripts:['invalid'] } },
    input => { input.chat.messages.at(-1).variables = [structuredClone(input.chat.variables)] },
    input => { input.chat.messages[0].variables[1].stat_data.hero.alias = 'changed' },
    input => { input.chat.mvu.enabled = true }
  ]) {
    const input = declarativeSaveFixture()
    mutate(input)
    assert.throws(() => buildMobileGameSave(input,options),/Mobile save|harmonyos-basic/)
  }
})

test('phone declarative backup preserves the exact reviewed PNG card and avatar', async () => {
  const { pngWithCard, cardAssetSource } = await import('../tavern-plugin/lib/domain/card-assets.js')
  const input = declarativeSaveFixture()
  const raw = { spec:'chara_card_v3', spec_version:'3.0', data:JSON.parse(input.card.payload.text) }
  const avatar = pngWithCard(pixelPng,JSON.stringify(raw))
  input.card.payload = { kind:'png',name:'hero.png',fileB64:avatar.toString('base64') }
  const result = readMobileGameSave(buildMobileGameSave(input,options),options)
  assert.deepEqual(result.chat.variables,input.chat.variables)
  assert.deepEqual(Buffer.from(result.card.payload.fileB64,'base64'),avatar)
  assert.deepEqual(cardAssetSource(result.card.payload).card,raw)
  const payloadOnly = fixture()
  payloadOnly.card.payload = input.card.payload
  assert.equal(readMobileGameSave(buildMobileGameSave(payloadOnly,options),options).manifest.mobileProjection.version,5)
})

async function scriptSaveFixture() {
  const { scriptChunkLayout } = await import('../tavern-plugin/lib/domain/script-chunks.js')
  const { createScriptContinuity } = await import('../tavern-plugin/lib/domain/script-continuity.js')
  const input = fixture()
  const snapshot = { version:1, path:'materials/巡夜.md', text:'甲'.repeat(550)+'。\n\n'+'乙'.repeat(555)+'。\n\n'+'丙'.repeat(560)+'。\n\nchat-old cards/old.json' }
  const script = { title:'巡夜.md', ...scriptChunkLayout(snapshot.text) }
  const continuity = createScriptContinuity()
  const before = continuity.start(script,1)
  const prepared = continuity.transition({script,state:before,event:{kind:'prepare',userText:'向前走',nativeTurn:1}})
  const after = continuity.transition({script,state:prepared.state,event:{kind:'commit',userText:'向前走',nativeTurn:1}})
  Object.assign(input.chat,{mode:'script',mobileScriptSnapshot:snapshot,scriptState:after.state})
  const old = structuredClone(input.chat)
  Object.assign(old,{_storageRevision:1,scriptState:before})
  input.revisions.push({revision:1,state:old})
  input.chat.timeline.checkpoints.push({beforeRevision:1})
  return {input, snapshot}
}

test('mobile script save keeps pinned text, committed progress and rollback cursor without a script library member', async () => {
  const {input,snapshot} = await scriptSaveFixture()
  for (const state of [input.chat,input.revisions[0].state]) {
    state.macroState = { userName:'巡夜测试名' }
    Object.defineProperty(state.macroState,'global',{enumerable:true,get(){assert.fail('macro store must not be read')}})
  }
  const bytes = buildMobileGameSave(input,options)
  assert.equal(readZipEntries(bytes).has('script/script.json'),false)
  const restored = readMobileGameSave(bytes,options)
  assert.equal(restored.manifest.mobileProjection.version,6)
  assert.deepEqual(restored.chat.mobileScriptSnapshot,snapshot)
  assert.equal(restored.chat.scriptState.initialCursor,1)
  assert.equal(restored.chat.scriptState.cursor,2)
  assert.deepEqual(restored.chat.macroState,{userName:'巡夜测试名',local:{},global:{}})
  assert.deepEqual(restored.revisions[0].state.macroState,restored.chat.macroState)
  assert.equal(restored.revisions[0].state.scriptState.cursor,1)
  assert.deepEqual(restored.chat.scriptState.lastReference,input.chat.scriptState.lastReference)
  const mapped = remapMobileGameSave(restored,{chatId:'new-chat',sessionId:'new-session',cardPath:'cards/new.json'},options)
  assert.equal(mapped.chat.mode,'script')
  assert.deepEqual(mapped.chat.mobileScriptSnapshot,snapshot)
  assert.equal(mapped.revisions[0].state.cardPath,'cards/new.json')
  const { createStoryTimeline } = await import('../tavern-plugin/lib/domain/story-timeline.js')
  const { layoutMobileScriptSnapshot } = await import('../tavern-plugin/lib/domain/mobile-script-snapshot.js')
  const { createScriptContinuity } = await import('../tavern-plugin/lib/domain/script-continuity.js')
  const rolled = createStoryTimeline().apply({chat:mapped.chat,intent:{kind:'turn.rollback',beforeChat:mapped.revisions[0].state}}).chat
  assert.equal(rolled.scriptState.cursor,1)
  const next = createScriptContinuity().transition({
    script:layoutMobileScriptSnapshot(rolled.mobileScriptSnapshot),state:rolled.scriptState,
    event:{kind:'prepare',nativeTurn:2,userText:'重走这一段'}
  })
  assert.equal(next.reference.order,1)
  assert.match(next.reference.text,/乙{8}/)
})

test('mobile script save refuses changed source, unsafe labels, pending state and fabricated progress', async () => {
  for (const modify of [
    input => { delete input.chat.mobileScriptSnapshot },
    input => { input.revisions[0].state.mobileScriptSnapshot.text += 'tampered' },
    input => { input.chat.mobileScriptSnapshot.path = 'materials/../outside.md' },
    input => { input.chat.mobileScriptSnapshot.text = 'a'.repeat(100001) },
    input => { input.chat.mobileScriptSnapshot.text += '\uD800'; input.revisions[0].state.mobileScriptSnapshot.text += '\uD800' },
    input => { input.chat.mobileScriptSnapshot.text = '<% active template %>' },
    input => { input.chat.scriptState.prepared = {nativeTurn:2} },
    input => { input.chat.scriptState.sourceOffset++ },
    input => { input.chat.scriptState.lastReference.text = 'fabricated' },
    input => { input.chat.scriptState.recalledChunkIds.push('chunk-99999') },
    input => { input.chat.mode = 'story' }
  ]) {
    const {input} = await scriptSaveFixture()
    modify(input)
    assert.throws(() => buildMobileGameSave(input,options), /Mobile save|harmonyos-basic/)
  }
})

test('pinned script archives require their explicit mobile projection version and source mode', async () => {
  const {input} = await scriptSaveFixture()
  for (const change of [
    manifest => { delete manifest.mobileProjection },
    manifest => { manifest.mobileProjection.version = 5 },
    manifest => { manifest.source.mode = 'story' }
  ]) {
    const files = readZipEntries(buildMobileGameSave(input,{...options,integrity:false}))
    const manifest = JSON.parse(files.get('manifest.json'))
    change(manifest)
    files.set('manifest.json',Buffer.from(JSON.stringify(manifest)))
    assert.throws(() => readMobileGameSave(rezip(files),options), /manifest\.(mobileProjection|source\.mode)/)
  }
})

test('backup accepts forward focus and early exit without claiming skipped chunks were read', async () => {
  const { createScriptContinuity } = await import('../tavern-plugin/lib/domain/script-continuity.js')
  const { scriptChunkLayout } = await import('../tavern-plugin/lib/domain/script-chunks.js')
  const {input,snapshot} = await scriptSaveFixture()
  const script = {title:'巡夜.md',...scriptChunkLayout(snapshot.text)}
  assert.ok(script.chunks.length>=4)
  const continuity = createScriptContinuity()
  const before = structuredClone(input.chat.scriptState)
  for (const event of [{kind:'focus',cursor:4},{kind:'end'}]) {
    const step = continuity.transition({script,state:before,event})
    assert.equal(step.changed,true)
    input.chat.scriptState=step.state
    const {chat} = readMobileGameSave(buildMobileGameSave(input,options),options)
    assert.deepEqual(chat.scriptState,step.state)
    assert.deepEqual(chat.scriptState.recalledChunkIds,before.recalledChunkIds)
  }
})
