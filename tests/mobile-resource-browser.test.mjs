import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'
import { assembleTavernClient } from '../bin/build-tavern-client.mjs'
import { createMobileResourceEdits } from '../tavern-plugin/lib/domain/mobile-resource-edits.js'
import { inspectWorldBookDocument, updateWorldBookDocument } from '../tavern-plugin/lib/domain/worldbook-resource.js'

// 从当前源码现场组装客户端（不写 lib/client.js），配合真实 mobile-resource-edits
// 域服务做 HTTP 边界测试：恢复、目标版本与 digest 校验不会对着永远说 yes 的假服务通过。
const clientSource = await assembleTavernClient()
const hashOf = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex')

function createServer() {
  const clone = value => structuredClone(value)
  const files = new Map()
  const store = {
    async readJson(path) { return files.has(path) ? clone(files.get(path)) : undefined },
    async writeJson(path, doc) { files.set(path, clone(doc)) },
    async updateJson(path, mutate) {
      const next = await mutate(files.has(path) ? clone(files.get(path)) : undefined)
      if (next !== undefined) files.set(path, clone(next))
      return files.has(path) ? clone(files.get(path)) : undefined
    },
  }
  const card = {
    path: 'cards/lin.json', name: '林澈', description: '湖畔守灯人', personality: '克制', scenario: '雨夜',
    first_mes: '灯又亮了。', mes_example: '', system_prompt: '', post_history_instructions: '', creator_notes: '原作',
    alternate_greetings: [], tags: ['东方'], character_book: null, avatar: { file: 'lin.png', kept: true },
    extensions: { talkativeness: 0.4 },
  }
  const cards = new Map([['cards/lin.json', card]])
  const lore = { name: '湖底设定', entries: { '0': { uid: 0, key: ['龙'], keysecondary: [], comment: '龙', content: '龙居于湖底。', disable: false, constant: false, selective: true, order: 100, position: 0, extensions: { position: 0, regex_scripts: [] } } } }
  const worldbooks = new Map()
  const bookRecord = (path, document) => ({ source: { kind: 'standalone', path }, view: inspectWorldBookDocument(clone(document)), globalEnabled: false })
  worldbooks.set('worldbooks/lore.json', bookRecord('worldbooks/lore.json', lore))
  const chat = {
    id: 'chat-1', sessionId: 'game', mode: 'story', _storageRevision: 7, cardContextRevision: 2,
    cardPath: 'cards/lin.json', cardName: '林澈', cardContextSnapshot: '旧快照', cardDefinitionSnapshot: clone(card),
    cardContentDigest: 'old', worldbookLibraryDigest: 'old', tavernHelperLifecycleRevision: 1,
    openingWorldbookSnapshot: { version: 1, libraryDigest: 'old', source: { kind: 'standalone', path: 'worldbooks/lore.json' }, document: clone(lore) },
    guides: [{ id: 'g1', text: '保持慢热' }], userProfileEnabled: true, userProfileId: 'default', userProfileRevision: 3,
    userProfileContextSnapshot: '用户偏好', messages: [{ id: 'm1', role: 'assistant', text: '灯又亮了。', turn: 1, swipeId: 0 }],
    timeline: { branchId: 'b1', revision: 4 }, inputDraft: '继续往前',
  }
  const chats = {
    forSession: async id => id === chat.sessionId ? clone(chat) : null,
    update: async (id, mutate) => {
      assert.equal(id, chat.id)
      const next = await mutate(clone(chat))
      if (next !== undefined) { Object.assign(chat, next); chat._storageRevision = (chat._storageRevision || 0) + 1 }
      return clone(chat)
    },
  }
  const bookFor = cardPath => {
    const owner = cards.get(cardPath)
    if (owner?.character_book) return { source: { kind: 'card', cardPath, cardName: owner.name }, document: owner.character_book }
    return { source: { kind: 'standalone', path: 'worldbooks/lore.json' }, document: worldbooks.get('worldbooks/lore.json').view.raw }
  }
  const deps = {
    store,
    readCard: async path => cards.has(path) ? clone(cards.get(path)) : undefined,
    updateCard: async (path, patch) => {
      const next = clone(cards.get(path))
      Object.assign(next, patch)
      cards.set(path, next)
      return { card: clone(next), changed: Object.keys(patch || {}).length > 0 }
    },
    importCard: async ({ kind, sourcePath, name, patch }) => {
      assert.equal(kind, 'copy')
      const target = 'cards/' + name + '.json'
      if (cards.has(target)) throw Object.assign(new Error('人物卡已存在: ' + target), { code: 'EEXIST' })
      const next = clone(cards.get(sourcePath))
      Object.assign(next, patch || {})
      next.path = target
      cards.set(target, next)
      return { path: target, name: next.name, card: clone(next) }
    },
    readWorldBook: async source => {
      const key = source?.kind === 'card' ? 'card:' + source.cardPath : source?.path
      return worldbooks.has(key) ? clone(worldbooks.get(key)) : undefined
    },
    updateWorldBook: async (source, update) => {
      const key = source?.kind === 'card' ? 'card:' + source.cardPath : source.path
      const record = worldbooks.get(key)
      const changed = updateWorldBookDocument(clone(record.view.raw), update)
      worldbooks.set(key, { ...record, view: changed.view })
      return { source: record.source, view: clone(changed.view), globalEnabled: false }
    },
    importWorldBook: async ({ name, text }) => {
      const path = 'worldbooks/' + name + '.json'
      if (worldbooks.has(path)) throw Object.assign(new Error('世界书已存在: ' + path), { code: 'EEXIST' })
      const document = JSON.parse(text)
      worldbooks.set(path, bookRecord(path, document))
      return { worldBook: { kind: 'standalone', path, name: document.name, entryCount: Object.keys(document.entries || {}).length } }
    },
    chatForSession: chats.forSession,
    updateChat: chats.update,
    exclusive: async (_owner, work) => work(),
    applyCardReplacement: async ({ chat: header, card, sources, expectedDigest }) => {
      const book = sources && sources.length
        ? { source: { kind: 'merged', sources }, document: clone(worldbooks.get('worldbooks/lore.json').view.raw) }
        : bookFor(header.cardPath)
      const digest = hashOf({ card, book: book.document, revision: header.cardContextRevision || 0 })
      if (expectedDigest !== undefined && expectedDigest !== digest) throw new Error('人物卡或世界书已再次修改，请刷新后确认')
      return {
        patch: {
          cardContextSnapshot: '快照:' + card.name, cardDefinitionSnapshot: clone(card), cardContentDigest: 'card-digest',
          worldbookLibraryDigest: 'book-digest', cardName: card.name,
          openingWorldbookSnapshot: { version: 1, libraryDigest: 'book-digest', source: clone(book.source), document: clone(book.document) },
          userProfileEnabled: header.userProfileEnabled, userProfileId: header.userProfileId,
          userProfileRevision: header.userProfileRevision, userProfileContextSnapshot: header.userProfileContextSnapshot,
          cardContextRevision: (Number(header.cardContextRevision) || 0) + 1,
        },
        digest,
      }
    },
  }
  const service = createMobileResourceEdits(deps)
  const catalog = () => ({ standalone: [...worldbooks.keys()].filter(key => !key.startsWith('card:')).map(path => {
    const record = worldbooks.get(path)
    return { kind: 'standalone', path, name: record.view.displayName, entryCount: record.view.entryCount, enabledCount: record.view.enabledCount, diagnostics: 0, importedAt: 1, updatedAt: 2, globalEnabled: false }
  }), embedded: [], diagnostics: [] })
  return { service, deps, cards, worldbooks, chat, files, catalog, bookRecord }
}

async function mount(t, options = {}) {
  const server = createServer()
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(12000)
  const errors = [], calls = []
  const loseKinds = options.loseKinds || new Set()
  const allowedMethods = new Set(['getMobileCapabilities', 'listCards', 'getCard', 'cardPlugins', 'getCardOrganization', 'getScriptInfo', 'getWorldBookBinding',
    'listMobileCardImports',
    'getMobileCardVersion', 'getMobileWorldbookVersion', 'previewMobileResourceApply', 'submitMobileResourceEdit', 'queryMobileResourceEdit',
    'listWorldBooks', 'getWorldBook', 'getWorldBookAssociations', 'confirmSessionPatch'])
  page.on('pageerror', error => errors.push(error.message))
  await page.route('http://tavern.test/**', async route => {
    const url = new URL(route.request().url())
    if (!url.pathname.startsWith('/api/dsh-tavern/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    const method = url.pathname.split('/').at(-1)
    const args = route.request().postDataJSON() || {}
    try {
      let result
      if (method === 'getMobileCapabilities') result = { capabilities: { mode: 'harmonyos-basic' } }
      else if (method === 'listMobileCardImports') result = { imports: [] }
      else if (method === 'listCards') result = { cards: [...server.cards.keys()].map(path => ({ path, name: server.cards.get(path).name, hasImage: false })) }
      else if (method === 'getCard') result = { card: server.cards.get(args.path) }
      else if (method === 'cardPlugins') result = { plugins: [] }
      else if (method === 'getCardOrganization') result = { groups: [] }
      else if (method === 'getScriptInfo') result = { script: null }
      else if (method === 'getWorldBookBinding') result = { binding: { kind: 'none', source: null, name: '', available: true } }
      else if (method === 'getMobileCardVersion') result = await server.service.cardVersion(args.path)
      else if (method === 'getMobileWorldbookVersion') result = await server.service.worldbookVersion(args.source)
      else if (method === 'previewMobileResourceApply') result = await server.service.previewApplyToGame(args)
      else if (method === 'submitMobileResourceEdit') {
        result = await server.service.commit(args.request)
        if (args.request && loseKinds.has(args.request.kind)) {
          loseKinds.delete(args.request.kind)
          calls.push({ method, args, result })
          return route.abort('failed')
        }
      }
      else if (method === 'queryMobileResourceEdit') result = await server.service.query(args.sessionId || 'resources', args.requestId)
      else if (method === 'listWorldBooks') result = server.catalog()
      else if (method === 'getWorldBook') result = server.worldbooks.get(args.source?.path) || server.worldbooks.get('worldbooks/lore.json')
      else if (method === 'getWorldBookAssociations') result = { associations: { source: args.source, cards: [], boundCards: [], conflict: false } }
      else throw new Error('unexpected RPC ' + method)
      if (!allowedMethods.has(method)) throw new Error('unexpected RPC ' + method)
      const body = { ok: true, ...(result ?? {}) }
      calls.push({ method, args, result: body })
      return route.fulfill({ json: body })
    } catch (error) {
      calls.push({ method, args, result: { error: String(error.code || error.message) } })
      // 真实宿主把域错误序列化为 HTTP 200 + {ok:false,error,errorCode}。
      return route.fulfill({ json: { ok: false, error: String(error.message || error.code), errorCode: String(error.code || '') } })
    }
  })
  await page.goto('http://tavern.test/')
  await page.addScriptTag({ content: await browserReactScript() })
  await page.addScriptTag({ content: 'window.__DSH_HARMONY_CAPABILITIES__={mode:"harmonyos-basic"};' })
  await page.addScriptTag({ content: 'window.__ModuleLoader__={load(d){window.client=d.factory(name=>name==="react"?modules.react:{});}};' })
  await page.addScriptTag({ content: clientSource })
  if (options.tab) await page.evaluate(tab => { window.__tab = tab }, options.tab)
  if (options.tabMeta) await page.evaluate(meta => { window.__tabMeta = meta }, options.tabMeta)
  await page.evaluate(() => {
    const tabs = {}, noop = () => () => {}
    const ctx = {
      inject() { return { dispose() {} } },
      get() {},
      effect(run, label) {
        if (['dsh-tavern: Better Sidebar user profile tab', 'dsh-tavern: guide library',
          'dsh-tavern: Better Sidebar card library tab', 'dsh-tavern: Better Sidebar worldbook library tab'].includes(label)) return run()
        return () => {}
      },
      slots: { inject(_name, run) { return run() }, register() { return () => {} } },
      sessions: { subagentAddress: () => null, refresh: async () => {}, list: { getSnapshot: () => ({ current: '', byId: {} }) }, binding: () => null },
      workspaces: {},
      betterSidebar: { registerTab(spec) { tabs[spec.id] = spec; return () => {} } },
      tavernSessionSignals: { subscribe: noop },
    }
    window.client.apply(ctx)
    const React = modules.react
    const tabId = window.__tab || 'dsh-tavern:cards'
    modules['react-dom/client'].createRoot(document.querySelector('#root')).render(React.createElement(tabs[tabId].component,
      { sessionId: 'game', scope: { sessionId: 'game' }, visible: true, tab: { id: tabId, meta: window.__tabMeta || null } }))
  })
  const submits = kind => calls.filter(call => call.method === 'submitMobileResourceEdit' && call.args.request.kind === kind)
  const queries = () => calls.filter(call => call.method === 'queryMobileResourceEdit')
  const waitForSubmit = async (kind, count = 1) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (submits(kind).length >= count) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('submit ' + kind + ' x' + count + ' not observed; calls=' + JSON.stringify(calls.map(call => call.method + ':' + (call.args.request?.kind || ''))))
  }
  const waitForQueries = async (count = 1) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (queries().length >= count) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('queryMobileResourceEdit x' + count + ' not observed; calls=' + JSON.stringify(calls.map(call => call.method)))
  }
  const confirmDialog = page.locator('dialog[aria-label="确认操作"]')
  const confirmButton = () => confirmDialog.getByRole('button', { name: '确认', exact: true })
  const cardField = label => page.locator('.dsh-tavern-card-field').filter({ hasText: label }).locator('textarea')
  return { page, calls, errors, server, submits, queries, waitForSubmit, waitForQueries, confirmDialog, confirmButton, cardField,
    unexpected: () => calls.filter(call => !allowedMethods.has(call.method)) }
}

test('手机人物卡编辑：另存副本默认创建新身份，修改原件需差异确认', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' } })
  const { page, errors, submits, confirmDialog, confirmButton, cardField } = context

  await t.test('字段默认只读，编辑后可修改', async () => {
    await page.locator('.dsh-tavern-card-fields').waitFor()
    const description = cardField('角色描述')
    assert.equal(await description.isDisabled(), true)
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    assert.equal(await description.isDisabled(), false)
  })

  await t.test('另存副本走持久请求并创建新卡', async () => {
    await cardField('角色描述').fill('湖畔守灯人（改）')
    await page.getByRole('button', { name: '另存副本', exact: true }).click()
    await page.getByText('已另存副本：林澈 副本').waitFor()
    const saved = submits('resource.cardSave').at(-1)
    assert.equal(saved.args.request.payload.mode, 'copy')
    assert.equal(saved.args.request.payload.sourcePath, 'cards/lin.json')
    assert.equal(saved.args.request.payload.patch.description, '湖畔守灯人（改）')
    assert.equal(saved.args.request.payload.expectedDigest.length, 64)
    assert.equal(context.server.cards.get('cards/lin.json').description, '湖畔守灯人')
    assert.equal(context.server.cards.get('cards/林澈 副本.json').description, '湖畔守灯人（改）')
    assert.deepEqual(context.server.cards.get('cards/林澈 副本.json').avatar, { file: 'lin.png', kept: true })
  })

  await t.test('修改原件先展示差异摘要并要求确认', async () => {
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    await cardField('角色描述').fill('确认后的新描述')
    await page.getByRole('button', { name: '修改原件', exact: true }).click()
    await confirmDialog.waitFor()
    assert.match(await confirmDialog.textContent(), /角色描述/)
    await confirmButton().click()
    await page.getByText('已修改原件', { exact: false }).waitFor()
    const saved = submits('resource.cardSave').at(-1)
    assert.equal(saved.args.request.payload.mode, 'original')
    assert.equal(context.server.cards.get('cards/lin.json').description, '确认后的新描述')
  })

  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('手机人物卡编辑：原件冲突保留草稿并提示刷新', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' } })
  const { page, errors, submits, confirmDialog, confirmButton, cardField } = context
  await page.locator('.dsh-tavern-card-fields').waitFor()
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  await cardField('角色描述').fill('我的本地草稿')
  // 模拟另一端在用户读取之后修改了原件。
  await context.server.deps.updateCard('cards/lin.json', { description: '别处先改了' })
  await page.getByRole('button', { name: '修改原件', exact: true }).click()
  await confirmDialog.waitFor()
  await confirmButton().click()
  await page.locator('.dsh-card-error').waitFor()
  assert.match(await page.locator('.dsh-card-error').textContent(), /已被修改/)
  assert.equal(await cardField('角色描述').inputValue(), '我的本地草稿')
  assert.equal(submits('resource.cardSave').length, 0, '读取版本发现冲突时，写请求不出浏览器；服务端CAS仍由领域/RPC测试覆盖')
  assert.equal(context.server.cards.get('cards/lin.json').description, '别处先改了')
  assert.deepEqual(errors, [])
})

test('手机世界书编辑：条目修改走持久请求，动态字段只读', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:worldbooks' })
  const { page, errors, submits, confirmDialog, confirmButton } = context
  await page.getByRole('button', { name: /湖底设定/ }).click()
  await page.locator('.dsh-tavern-worldbook-editor').waitFor()
  await page.locator('.dsh-tavern-worldbook-entry').first().locator('summary').click()
  await page.getByText('动态/未知字段').waitFor()
  await page.locator('textarea[aria-label="条目内容"]').fill('龙居于湖底，怕光。')
  await page.getByRole('button', { name: '修改原件', exact: true }).click()
  await confirmDialog.waitFor()
  assert.match(await confirmDialog.textContent(), /修改条目：龙/)
  await confirmButton().click()
  await page.getByText('已修改原件世界书').waitFor()
  const saved = submits('resource.worldbookSave').at(-1)
  assert.equal(saved.args.request.payload.mode, 'original')
  assert.equal(saved.args.request.payload.source.path, 'worldbooks/lore.json')
  assert.equal(saved.args.request.payload.update.operations[0].patch.content, '龙居于湖底，怕光。')
  assert.equal(saved.args.request.payload.expectedDigest.length, 64)
  const record = context.server.worldbooks.get('worldbooks/lore.json')
  assert.equal(record.view.raw.entries[0].content, '龙居于湖底，怕光。')
  assert.deepEqual(record.view.raw.entries[0].extensions, { position: 0, regex_scripts: [] })
  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('手机应用资源到当前游戏：预览摘要确认后下一轮生效', async t => {
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' } })
  const { page, errors, submits, calls, confirmDialog, confirmButton } = context
  await page.locator('.dsh-tavern-card-fields').waitFor()
  await page.getByRole('button', { name: '应用到当前游戏', exact: true }).click()
  await confirmDialog.waitFor()
  const summary = await confirmDialog.textContent()
  assert.match(summary, /应用到当前游戏/)
  assert.match(summary, /保留：Guide、长期偏好快照、消息历史/)
  assert.match(summary, /只影响下一轮及之后的生成/)
  await confirmButton().click()
  await page.getByText('已应用到当前游戏，下一轮生成生效').waitFor()
  const applied = submits('resource.applyToGame').at(-1)
  assert.equal(applied.args.request.target.chatId, 'chat-1')
  assert.equal(applied.args.request.target.version, 7)
  assert.equal(applied.args.request.payload.mode, 'card')
  assert.equal(applied.args.request.payload.targetPath, 'cards/lin.json')
  const preview = calls.filter(call => call.method === 'previewMobileResourceApply').at(-1)
  assert.equal(applied.args.request.payload.expectedGameDigest, preview.result.gameDigest)
  assert.equal(applied.args.request.payload.expectedResourceDigest, preview.result.resourceDigest)
  assert.equal(applied.args.request.target.chatId, preview.result.target.chatId)
  const chat = context.server.chat
  assert.equal(chat.cardContextRevision, 3)
  assert.equal(chat.tavernHelperLifecycleRevision, 2)
  assert.equal(chat.messages.length, 1)
  assert.deepEqual(chat.guides, [{ id: 'g1', text: '保持慢热' }])
  assert.deepEqual(errors, [])
  assert.deepEqual(context.unexpected(), [])
})

test('响应丢失后同一操作查询原身份恢复；不同内容先被拦截', async t => {
  const loseKinds = new Set(['resource.cardSave'])
  const context = await mount(t, { tab: 'dsh-tavern:cards', tabMeta: { cardPath: 'cards/lin.json' }, loseKinds })
  const { page, errors, submits, queries, waitForQueries, cardField } = context

  await t.test('首次副本保存已提交但响应丢失', async () => {
    await page.locator('.dsh-tavern-card-fields').waitFor()
    await page.getByRole('button', { name: '编辑', exact: true }).click()
    await cardField('角色描述').fill('副本描述 A')
    await page.getByRole('button', { name: '另存副本', exact: true }).click()
    await page.getByText('网络中断，操作已提交但结果待确认').waitFor()
    assert.equal(submits('resource.cardSave').length, 1)
    assert.equal(queries().length, 0)
  })

  await t.test('挂起期间的不同内容先被拦截，不创建第二个身份', async () => {
    await cardField('角色描述').fill('另一份描述')
    await page.getByRole('button', { name: '另存副本', exact: true }).click()
    await page.getByText('已查询上次资源操作').waitFor()
    await waitForQueries(1)
    assert.equal(submits('resource.cardSave').length, 1, '同类型不同内容不得重复提交或冒用结果')
    assert.equal(queries().length, 1)
    assert.equal(queries().at(-1).args.requestId, submits('resource.cardSave').at(-1).args.request.requestId)
  })

  await t.test('同一操作重试只查询原身份并完成恢复', async () => {
    await cardField('角色描述').fill('副本描述 A')
    await page.getByRole('button', { name: '另存副本', exact: true }).click()
    await page.getByText('已另存副本：林澈 副本').waitFor()
    await waitForQueries(1)
    // 被拦截的那次已清空原槽位：同一内容重试允许新身份，但必须复用同一份副本资源。
    assert.equal(submits('resource.cardSave').length, 2)
    assert.equal(submits('resource.cardSave')[0].args.request.requestId !== submits('resource.cardSave')[1].args.request.requestId, true)
    assert.equal(submits('resource.cardSave').at(-1).result.result.idempotent, true)
    assert.equal(queries().length, 1)
  })

  assert.deepEqual(errors, [])
})
