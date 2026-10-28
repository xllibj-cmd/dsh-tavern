import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMobileResourceEdits } from '../tavern-plugin/lib/domain/mobile-resource-edits.js'
import { inspectMobilePreset, mobilePresetDigest } from '../tavern-plugin/lib/domain/mobile-preset-resources.js'
import { createPresetEditor } from '../tavern-plugin/lib/domain/preset-editor.js'
import { createFileResourceStore } from '../tavern-plugin/lib/domain/file-resources.js'

const clone = value => structuredClone(value)
const uploadId = '123e4567-e89b-42d3-a456-426614174000'
const presetDocument = () => ({
  prompts: [
    { identifier: 'main', name: '主提示', role: 'system', content: '写连贯的静态故事。', enabled: true },
    { identifier: 'chatHistory', marker: true, enabled: true },
    { identifier: 'after', name: '历史后', role: 'system', content: '保持节奏。', enabled: true, injection_position: 1 }
  ],
  prompt_order: [
    { character_id: 100001, order: [{ identifier: 'main', enabled: true }, { identifier: 'chatHistory', enabled: true }, { identifier: 'after', enabled: true }] },
    { order: [{ identifier: 'main', enabled: false }] }
  ],
  temperature: 0.7,
  openai_max_context: 16000,
  extensions: { regex_scripts: [{ id: 'ignored', scriptName: '不会执行', findRegex: 'x', replaceString: 'y', disabled: true }] }
})
const presetText = JSON.stringify(presetDocument(), null, 2)

function fakeStore() {
  const files = new Map()
  return {
    files,
    async readJson(path) { return files.has(path) ? clone(files.get(path)) : undefined },
    async writeJson(path, value) { files.set(path, clone(value)) },
    async updateJson(path, mutate) {
      const next = await mutate(files.has(path) ? clone(files.get(path)) : undefined)
      if (next !== undefined) files.set(path, clone(next))
      return files.has(path) ? clone(files.get(path)) : undefined
    }
  }
}

async function serviceFixture(t) {
  const store = fakeStore()
  const presets = new Map([['presets/source.json', presetText]])
  const uploads = new Map([[uploadId, { name: 'upload.json', text: presetText }]])
  const editor = createPresetEditor({
    normalizePath: (path, kind) => {
      assert.equal(kind, 'preset')
      return String(path)
    },
    readText: async path => presets.get(String(path)),
    writeText: async (path, text) => presets.set(String(path), text),
    inspectRegexScripts: () => []
  })
  const readPreset = async path => {
    const text = presets.get(String(path))
    return text === undefined ? undefined : { path: String(path), title: String(path).split('/').pop().replace(/\.json$/, ''), revision: createHash('sha256').update(text).digest('hex'), text }
  }
  const deps = {
    store,
    readCard: async () => undefined,
    updateCard: async () => { throw Error('unused') },
    importCard: async () => { throw Error('unused') },
    readWorldBook: async () => undefined,
    updateWorldBook: async () => { throw Error('unused') },
    importWorldBook: async () => { throw Error('unused') },
    readPreset,
    writePreset: async (path, text) => { presets.set(String(path), text) },
    importPreset: async ({ name, text }) => {
      const filename = name.toLowerCase().endsWith('.json') ? name : name + '.json'
      const path = 'presets/' + filename
      if (presets.has(path)) throw Object.assign(new Error('预设已存在: ' + path), { code: 'EEXIST' })
      presets.set(path, text)
      return { path, title: filename.replace(/\.json$/, '') }
    },
    preparePresetEdit: (path, request) => editor.prepareEdit(path, request),
    readPresetUpload: async id => {
      const upload = uploads.get(id)
      if (!upload) throw Error('upload expired')
      return { ...upload, remove: async () => { uploads.delete(id) } }
    },
    chatForSession: async () => null,
    updateChat: async () => { throw Error('unused') },
    applyCardReplacement: async () => { throw Error('unused') }
  }
  const service = createMobileResourceEdits(deps)
  t.after(() => service.close())
  return { service, presets, uploads, store }
}

test('手机预设只接受可转换的静态提示词，正则与模型参数仅保持数据', () => {
  const summary = inspectMobilePreset(presetText, '测试.json')
  assert.equal(summary.valid, true)
  assert.equal(summary.recognized, true)
  assert.equal(summary.selectedOrderGroupIndex, 0)
  assert.equal(summary.orderGroups.length, 2)
  assert.equal(summary.regex.applied, false)
  assert.equal(summary.modelSettings, 'ignored')
  assert.equal(summary.phases.front.enabledCount + summary.phases.middle.enabledCount + summary.phases.back.enabledCount, 2)
  assert.throws(() => inspectMobilePreset(presetText, '测试.json', { orderGroupIndex: 1 }), { code: 'MOBILE_PRESET_CAPABILITY' })
})

test('手机预设拒绝启用条目中的动态内容和不存在的顺序组', () => {
  const dynamic = structuredClone(presetDocument())
  dynamic.prompts[0].content = '正文 <% run() %>'
  assert.throws(() => inspectMobilePreset(JSON.stringify(dynamic), '动态.json'), error => {
    assert.equal(error.code, 'MOBILE_PRESET_CAPABILITY')
    assert.match(error.cause?.message || error.message, /动态或未知|脚本|JS/)
    return true
  })
  assert.throws(() => inspectMobilePreset(presetText, '测试.json', { orderGroupIndex: 9 }), { code: 'MOBILE_PRESET_INVALID' })
})

test('预设导入与另存副本走持久资源命令；原件修改要求摘要一致', async t => {
  const h = await serviceFixture(t)
  const preview = await h.service.previewPresetUpload({ uploadId, name: '导入预设.json' })
  const imported = await h.service.commit({ requestId: 'preset-import', kind: 'resource.presetImport', target: { version: 0 },
    payload: { uploadId, expectedDigest: preview.digest, name: '导入预设.json' } })
  assert.equal(imported.status, 'completed')
  assert.equal(imported.result.path, 'presets/导入预设.json')
  assert.equal(imported.result.preset.selectedOrderGroupIndex, 0)
  assert.equal(h.uploads.has(uploadId), false)
  assert.deepEqual(await h.service.commit({ requestId: 'preset-import', kind: 'resource.presetImport', target: { version: 0 },
    payload: { uploadId, expectedDigest: preview.digest, name: '导入预设.json' } }), imported)

  const source = await h.service.presetVersion('presets/source.json')
  const saved = await h.service.commit({ requestId: 'preset-copy', kind: 'resource.presetSave', target: { version: source.version },
    payload: { mode: 'copy', sourcePath: 'presets/source.json', expectedDigest: source.digest, update: {
      name: 'source-copy', entryPatch: { entryKey: 'main#1', patch: { content: '写更简洁的静态故事。' } } } } })
  assert.equal(saved.result.created, true)
  assert.equal(saved.result.path, 'presets/source-copy.json')
  assert.equal(JSON.parse(h.presets.get('presets/source-copy.json')).prompts[0].content, '写更简洁的静态故事。')
  assert.equal(JSON.parse(h.presets.get('presets/source.json')).prompts[0].content, '写连贯的静态故事。')

  const elsewhere = structuredClone(JSON.parse(h.presets.get('presets/source.json')))
  elsewhere.prompts[0].content = '别处先改了。'
  h.presets.set('presets/source.json', JSON.stringify(elsewhere, null, 2))
  const changed = await h.service.presetVersion('presets/source.json')
  await assert.rejects(h.service.commit({ requestId: 'preset-stale', kind: 'resource.presetSave', target: { version: changed.version },
    payload: { mode: 'original', sourcePath: 'presets/source.json', expectedDigest: source.digest, update: {
      entryPatch: { entryKey: 'main#1', patch: { content: '不应写入' } } } } }), { code: 'MOBILE_RESOURCE_STALE' })
  assert.equal(JSON.parse(h.presets.get('presets/source.json')).prompts[0].content, '别处先改了。')
})

test('副本中的动态修改在发布前拒绝，预设导入与操作证明同事务落盘', async t => {
  const h = await serviceFixture(t)
  const source = await h.service.presetVersion('presets/source.json')
  await assert.rejects(h.service.commit({ requestId: 'preset-dynamic', kind: 'resource.presetSave', target: { version: source.version },
    payload: { mode: 'copy', sourcePath: 'presets/source.json', expectedDigest: source.digest, update: {
      name: 'dynamic-copy', entryPatch: { entryKey: 'main#1', patch: { content: '<% run() %>' } } } } }), { code: 'MOBILE_PRESET_CAPABILITY' })
  assert.equal(h.presets.has('presets/dynamic-copy.json'), false)

  const root = await mkdtemp(join(tmpdir(), 'mobile-preset-physical-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const resources = createFileResourceStore({ dataRoot: root })
  await resources.ensure()
  const operation = { requestId: 'physical-preset', hash: mobilePresetDigest(presetText), kind: 'resource.presetImport' }
  await resources.withOperationReceipt(operation, () => resources.importText('preset', { name: 'physical.json', text: presetText }))
  const proof = await resources.readOperationReceipt(operation.requestId)
  assert.equal(proof.path, 'presets/physical.json')
  assert.equal(proof.kind, operation.kind)
  assert.equal((await resources.readText('presets/physical.json')).includes('写连贯的静态故事。'), true)
})

test('预设发布在操作证明前中断时，重启恢复同一资源与证明，不重复导入', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mobile-preset-crash-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const base = createFileResourceStore({ dataRoot: root })
  await base.ensure()
  const operation = { requestId: 'crash-preset', hash: mobilePresetDigest(presetText), kind: 'resource.presetImport' }
  let interrupted = false
  const crashing = createFileResourceStore({ dataRoot: root, mutationFault({ journal, index }) {
    if (!interrupted && journal.label === 'import-preset:presets/crash.json' && index === 2) {
      interrupted = true
      throw Object.assign(new Error('power loss'), { code: 'DSH_TAVERN_SIMULATED_CRASH' })
    }
  } })
  await assert.rejects(crashing.withOperationReceipt(operation, () => crashing.importText('preset', { name: 'crash.json', text: presetText })), /power loss/)
  assert.equal(interrupted, true)
  const restarted = createFileResourceStore({ dataRoot: root })
  await restarted.ensure()
  assert.equal((await restarted.readText('presets/crash.json')).includes('写连贯的静态故事。'), true)
  const proof = await restarted.readOperationReceipt(operation.requestId)
  assert.equal(proof.path, 'presets/crash.json')
  assert.equal(proof.kind, operation.kind)
  // A repeated physical publication is refused; command recovery consumes the proof instead.
  await assert.rejects(restarted.withOperationReceipt(operation, () => restarted.importText('preset', { name: 'crash.json', text: presetText })), /文件已存在/)
})

 test('拒绝禁用或未选条目的动态宏与未知扩展', () => {
  for (const content of ['{{setvar::x::1}}', '{{getvar::x}}', '<% evaluate() %>']) {
    const doc = presetDocument(); doc.prompts.push({identifier:'disabled',enabled:false,content});
    assert.throws(() => inspectMobilePreset(JSON.stringify(doc)), { code: 'MOBILE_PRESET_CAPABILITY' });
  }
  const doc = presetDocument(); doc.extensions.unknown = {};
  assert.throws(() => inspectMobilePreset(JSON.stringify(doc)), { code: 'MOBILE_PRESET_CAPABILITY' });
});

test('全量快照绑定校验文本与所选顺序组，备份不夹带源元数据', async () => {
  const { createPresetLibrary } = await import('../tavern-plugin/lib/domain/preset-library.js')
  const { projectMobileGameSave } = await import('../tavern-plugin/lib/domain/mobile-game-save.js')
  const { createMobileCapabilities } = await import('../tavern-plugin/lib/domain/mobile-capabilities.js')
  const document = presetDocument()
  document.api_key = 'SYNTHETIC_NEVER_BACKUP'
  document.prompt_order[1].order = [{ identifier: 'after', enabled: true }]
  const text = JSON.stringify(document)
  const library = createPresetLibrary({
    resources: { readText: async () => text.replace('保持节奏。', 'CHANGED_AFTER_PREVIEW'), list: async () => ['presets/test.json'], absolute: () => '/not-exported' },
    state: fakeStore(), prepareImport: value => value
  })
  const snapshot = await library.runtime.fullSnapshot('presets/test.json', { staticOnly: true, sourceText: text, orderGroupIndex: 1 })
  assert.ok(snapshot.text.includes('保持节奏。'))
  assert.ok(!snapshot.text.includes('CHANGED_AFTER_PREVIEW'))
  assert.ok(!snapshot.text.includes('写连贯的静态故事。'))
  assert.deepEqual(snapshot.regexScripts, [])
  assert.ok(!JSON.stringify(snapshot).includes('SYNTHETIC_NEVER_BACKUP'))
  const input = {
    chat: { id:'game', sessionId:'session', _storageRevision:1, cardPath:'cards/hero.json', cardName:'Hero', mode:'story', messages:[], runtimePresetSnapshot:snapshot },
    revisions:[], session:{header:{id:'session',version:2},inheritedEventCount:0,events:[]},
    card:{path:'cards/hero.json',payload:{kind:'text',name:'hero.json',text:'{"name":"Hero"}'}},tavernVersion:'2.7.0',exportedAt:123
  }
  const portable = projectMobileGameSave(input, { capabilities: createMobileCapabilities('harmonyos-basic') })
  assert.equal(portable.chat.runtimePresetSnapshot.text, snapshot.text)
  assert.ok(!JSON.stringify(portable).includes('SYNTHETIC_NEVER_BACKUP'))
})

 test('预设可不改正文直接另存副本，原件摘要保持不变', async t => {
  const { service, presets } = await serviceFixture(t)
  const version = await service.presetVersion('presets/source.json')
  const result = await service.commit({requestId:'unchanged-copy',kind:'resource.presetSave',target:{version:version.version},
    payload:{mode:'copy',sourcePath:version.path,expectedDigest:version.digest,update:{name:'unchanged-copy'}}})
  assert.equal(result.status,'completed')
  assert.equal(result.result.created,true)
  assert.equal(presets.get('presets/source.json'),presetText)
  assert.equal(JSON.parse(presets.get(result.result.path)).prompts[0].content,JSON.parse(presetText).prompts[0].content)
});
