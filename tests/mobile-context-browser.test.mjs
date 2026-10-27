import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'
import { assembleTavernClient } from '../bin/build-tavern-client.mjs'
import { createMobileContextOverview } from '../tavern-plugin/lib/domain/mobile-context-overview.js'

// The client bundle is assembled from src (the shipped lib/client.js is owned
// by the build), and a real in-memory domain answers behind the HTTP boundary.
const clientSource = await assembleTavernClient()

function conversationEvent(seq, role, text, turn) {
  return {
    seq, type: role === 'user' ? 'user/message' : 'assistant/message', surfaceOp: 'append',
    data: role === 'user'
      ? { id: 'u' + seq, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
      : { turn, step: 1, message: { id: 'a' + seq, role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model', provider: 'deepseek', model: 'chat' } } }
  }
}

function createServer() {
  const longRules = '以沉稳笔触推进。'.repeat(9000)
  const events = [
    {
      seq: 0, type: 'system/message', surfaceOp: 'append',
      data: { message: { id: 'head', role: 'system', content: [], source: { kind: 'plugin', plugin: '@deepseek-ai/dsh-system-prompt' } } }
    },
    {
      seq: 1, type: 'user/message', surfaceOp: 'append',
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
    },
    {
      seq: 2, type: 'user/message', surfaceOp: 'append',
      data: {
        id: 'frame-2', role: 'user',
        content: [{ type: 'text', text: '【用户指导 Guide · 优先遵循】\n1. 保持慢热节奏\n\n【正文任务】\n' + longRules }],
        source: {
          kind: 'plugin', plugin: 'dsh-tavern', form: 'foreground-frame',
          sections: [
            { name: 'tavern:foreground:guide:1', text: '【用户指导 Guide · 优先遵循】\n1. 保持慢热节奏' },
            { name: 'tavern:foreground:writingRules:1', text: '【正文任务】\n' + longRules }
          ]
        }
      }
    },
    conversationEvent(3, 'user', '我推开了酒馆的门。', 1),
    conversationEvent(4, 'assistant', '酒馆里炉火正旺。', 1),
    {
      seq: 5, type: 'user/message', surfaceOp: 'append',
      data: {
        id: 'compaction-5', role: 'user', content: [{ type: 'text', text: '【历史摘要】前情已归纳。' }],
        source: { kind: 'plugin', plugin: 'dsh-compaction', compactionId: 'c-1' }
      }
    }
  ]
  const nodes = [0, 1, 2, 3, 4, 5]
  const chat = {
    id: 'chat-1', sessionId: 'game', mode: 'story', _storageRevision: 7,
    timeline: { branchId: 'branch-1' },
    cardContextSnapshot: '【故事设定 · 人物卡】\n名字: 阿漓', cardContextRevision: 2,
    guides: [{ id: 'g1', text: '保持慢热节奏', createdAt: 12345 }],
    userProfileEnabled: true, userProfileId: 'p1', userProfileRevision: 4,
    userProfileContextSnapshot: '【用户已确认的长期偏好】\n偏好慢热推进',
    openingWorldbookSnapshot: { version: 1, libraryDigest: 'wb-lib-digest', document: { entries: [] } },
    contextCompaction: { operation: { status: 'completed' }, warning: '' }
  }
  const session = {
    id: 'session-1', seq: events.length, snapshotEvents: () => events, surface: { nodes },
    requestHeader: () => ({ config: { provider: 'deepseek', model: 'chat' }, tools: [] })
  }
  const state = { windowKnown: true }
  const service = createMobileContextOverview({
    readChat: async id => id === 'game' ? chat : null,
    sessionFor: () => session,
    llm: { resolveModelInfo: async () => state.windowKnown ? { context: { contextWindow: 2048 }, defaultMaxTokens: 512 } : { context: {} } },
    meter: {
      estimateMessage: message => (message.content || []).reduce((sum, block) => sum + Math.ceil(String(block.text || '').length / 4) + 4, 0),
      measure: () => ({ totalTokens: 1200, baseline: { kind: 'estimated', tokens: 1200 } })
    },
    projections: { stateOf: () => ({ pending: { provider: 'deepseek', model: 'chat', maxTokens: 256 } }) },
    requestLog: {
      latestForSession: async () => ({
        id: 'req-9', turn: 3, step: 2, createdAt: 1719999999999, status: 'completed', scope: 'foreground', task: 'reply',
        request: { config: { provider: 'deepseek', model: 'chat' } },
        response: { finish: { usage: { inputTokens: 900, outputTokens: 100, totalTokens: 1000 } } }
      })
    },
    now: () => 1720000000000
  })
  return { service, state }
}

async function mount(t, options = {}) {
  const server = createServer()
  const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) })
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(9000)
  const errors = [], calls = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('http://tavern.test/**', async route => {
    const url = new URL(route.request().url())
    if (!url.pathname.startsWith('/api/dsh-tavern/')) return route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' })
    const method = url.pathname.split('/').at(-1)
    const args = route.request().postDataJSON() || {}
    try {
      let result
      if (method === 'getMobileCapabilities') result = { capabilities: { mode: 'harmonyos-basic' } }
      else if (method === 'getLatestRequestContext') result = { record: null }
      else if (method === 'getMobileContextOverview') result = { overview: await server.service.overview(args) }
      else if (method === 'listMobileContextSections') result = await server.service.sections(args)
      else if (method === 'readMobileContextSection') result = { read: await server.service.readSection(args) }
      else throw new Error('unexpected RPC ' + method)
      const body = { ok: true, ...result }
      calls.push({ method, args, result: body })
      return route.fulfill({ json: body })
    } catch (error) {
      calls.push({ method, args, result: { error: String(error.code || error.message) } })
      return route.fulfill({ status: 500, contentType: 'text/plain', body: String(error.code || error.message) })
    }
  })
  await page.goto('http://tavern.test/')
  await page.addScriptTag({ content: await browserReactScript() })
  if (options.capabilities !== false) await page.addScriptTag({ content: 'window.__DSH_HARMONY_CAPABILITIES__={mode:"harmonyos-basic"};' })
  await page.addScriptTag({ content: 'window.__ModuleLoader__={load(d){window.client=d.factory(name=>name==="react"?modules.react:{});}};' })
  await page.addScriptTag({ content: clientSource })
  await page.evaluate(() => {
    const views = {}, noop = () => () => {}
    const ctx = {
      inject() { return { dispose() {} } },
      get() {},
      effect(run, label) {
        if (label === 'dsh-tavern: full request context') return run()
        return () => {}
      },
      slots: { inject(_name, run) { return run() }, register(spec, component) { views[spec.id] = component; return () => {} } },
      sessions: { subagentAddress: () => null, refresh: async () => {}, list: { getSnapshot: () => ({ current: '', byId: {} }) }, binding: () => null },
      workspaces: {},
      betterSidebar: { registerTab() { return () => {} } },
      tavernSessionSignals: { subscribe: noop },
    }
    window.client.apply(ctx)
    const React = modules.react
    modules['react-dom/client'].createRoot(document.querySelector('#root')).render(React.createElement(views['dsh-tavern:full-context'], { contextSessionId: 'game' }))
  })
  const overviewCalls = () => calls.filter(call => call.method === 'getMobileContextOverview')
  const readCalls = () => calls.filter(call => call.method === 'readMobileContextSection')
  const waitForRead = async (count = 1) => {
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (readCalls().length >= count) return
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw new Error('readMobileContextSection x' + count + ' not observed; calls=' + JSON.stringify(calls.map(call => call.method)))
  }
  return { page, errors, calls, server, overviewCalls, readCalls, waitForRead }
}

test('手机完整上下文页渲染用量概览、来源列表与分段读取', async t => {
  const context = await mount(t)
  const { page, errors } = context

  await t.test('概览区分预估与实际，并显示绑定修订', async () => {
    await page.locator('section[aria-label="手机上下文用量"]').waitFor()
    await page.getByText('模型窗口 2,048 · deepseek / chat').waitFor()
    await page.getByText(/输入约 1,200 · 预留输出 256 · 剩余 592 · 58\.6%/).waitFor()
    await page.getByText('第 3 轮 · 步骤 2 · 用量 输入 900 / 输出 100').waitFor()
    await page.getByText(/修订 7 · /).waitFor()
  })

  await t.test('来源列表展示七个来源与版本信息', async () => {
    for (const title of ['人物卡快照', '本局 Guide', '长期偏好', '静态世界书', '历史摘要/压缩', '保留原文轮数', '未分类']) {
      assert.equal(await page.locator('section[aria-label="手机上下文用量"] summary', { hasText: title }).count(), 1, title)
    }
    await page.locator('section[aria-label="手机上下文用量"] summary', { hasText: '人物卡快照' }).getByText(/修订 2 · 摘要 [0-9a-f]{16}/).waitFor()
    await page.locator('section[aria-label="手机上下文用量"] summary', { hasText: '本局 Guide' }).getByText(/1 条/).waitFor()
    await page.locator('section[aria-label="手机上下文用量"] summary', { hasText: '长期偏好' }).getByText('已启用 · 修订 4').waitFor()
    await page.locator('section[aria-label="手机上下文用量"] summary', { hasText: '静态世界书' }).getByText('v1 · wb-lib-digest').waitFor()
  })

  await t.test('展开来源按 32KiB 分段读取并可续读', async () => {
    await page.locator('section[aria-label="手机上下文用量"] summary', { hasText: '未分类' }).click()
    await context.waitForRead(1)
    await page.getByText('【正文任务】').first().waitFor()
    const first = context.readCalls().at(-1)
    assert.equal(first.args.sectionId, 'unclassified')
    assert.equal(first.args.offset, 0)
    assert.equal(first.result.read.readCapBytes, 32 * 1024)
    assert.equal(first.result.read.truncated, true)
    await page.getByRole('button', { name: '继续读取剩余内容' }).click()
    await context.waitForRead(2)
    const second = context.readCalls().at(-1)
    assert.equal(second.args.offset, first.result.read.nextOffset)
    assert.equal(second.args.sectionId, 'unclassified')
  })

  assert.deepEqual(errors, [])
  assert.deepEqual(context.calls.filter(call => !['getMobileCapabilities', 'getLatestRequestContext', 'getMobileContextOverview', 'readMobileContextSection', 'confirmSessionPatch'].includes(call.method)), [])
})

test('未知窗口如实显示未知，不编造百分比', async t => {
  const context = await mount(t)
  const { page, errors } = context
  context.server.state.windowKnown = false
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await page.getByText(/输入约 1,200 · 预留输出 256 · 剩余 未知 · 百分比未知/).waitFor()
  assert.deepEqual(errors, [])
})

test('未声明手机能力时不渲染手机概览，桌面视图保持原样', async t => {
  const context = await mount(t, { capabilities: false })
  const { page, errors } = context
  await page.locator('section.dsh-tavern-full-context').waitFor()
  await page.getByText('最近一次请求 · 系统提示、工具与完整消息').waitFor()
  assert.equal(await page.locator('section[aria-label="手机上下文用量"]').count(), 0)
  assert.equal(context.overviewCalls().length, 0)
  assert.equal(context.readCalls().length, 0)
  assert.deepEqual(errors, [])
})
