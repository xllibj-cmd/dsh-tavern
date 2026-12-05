import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'
import { patchMobileChatWindowClient } from '../tavern-plugin/lib/domain/mobile-chat-window-client.js'

// The reply-row fork entry, rendered against the real SDK turn tail of the pinned host.
const require = createRequire(process.env.DSH_BOOT_MODULE)
const sdk = () => readFile(require.resolve('@deepseek-ai/dsh-client-ui-chat/client'), 'utf8')
const renderer = new URL('../tavern-plugin/src/client/features/assistant-renderer.js', import.meta.url)

// One //#region of the SDK bundle, located by text it must contain.
function region(source, marker, endMarker) {
 const found = source.indexOf(marker)
 assert.ok(found >= 0, 'SDK region missing: ' + marker)
 const start = source.lastIndexOf('//#region', found)
 const end = source.indexOf('//#endregion', endMarker === undefined ? found : source.indexOf(endMarker, found))
 assert.ok(start >= 0 && end > found, 'SDK region bounds: ' + marker)
 return source.slice(start, end)
}
function sdkTailScript(source) {
 return `(function () {
  const react = modules.react, react_jsx_runtime = modules['react/jsx-runtime'], h = react.createElement;
  const _deepseek_ai_dsh_client_ui_primitives = { Tooltip: props => props.children,
   IconCheckOutline16: () => h('svg', { 'data-icon': 'check' }), IconCopyOutline16: () => h('svg', { 'data-icon': 'copy' }), IconBranchOutline16: () => h('svg', { 'data-icon': 'branch' }) };
  function pad2(value) { return String(value).padStart(2, '0') }
  const TurnUsagePanel = () => null, TurnTimePanel = () => null;
  const TurnTailNodeView_module_css_default = { actions: 'sdk-actions', root: 'sdk-tail' };
  ${region(source, 'function startOfLocalDay(', 'function useCalendarDay(')}
  ${region(source, 'MessageIconActions.module.css.mjs')}
  ${region(source, 'function assistantText(')}
  ${region(source, 'function MessageIconActions(')}
  ${region(source, 'const TurnTailNodeView = (0, react.memo)')}
  return TurnTailNodeView;
 })()`
}

async function page(t) {
 const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {}) })
 t.after(() => browser.close())
 const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
 await page.setContent('<textarea aria-label="输入草稿">保留草稿，不发送</textarea><div id="root"></div>')
 await page.addScriptTag({ content: await browserReactScript() })
 await page.addScriptTag({ content: `window.sdkTail = ${sdkTailScript(await sdk())};` })
 await page.addScriptTag({ content: `window.sdkTailPatched = ${sdkTailScript(patchMobileChatWindowClient(await sdk()))};` })
 await page.addScriptTag({ content: `
  window.mountTail = (Component, action) => {
   const h = modules.react.createElement, messageId = 'msg-42';
   if (window.tailRoot) { window.tailRoot.unmount(); window.tailRoot = null; }
   const container = document.createElement('div'); document.body.append(container);
   const node = { key: 'node:7', location: { kind: 'turn', turn: 1 }, data: { turn: 1, seq: 9, time: Date.now(), branchUnavailable: false,
    closing: { blocks: [{ kind: 'text', text: '正文' }], finalNode: { seq: 7, messageId } } } };
   const snapshot = { locations: { getTurn: () => ['node:7'] }, timeline: { turnOrder: [1] } };
   window.slotProps = []; window.forked = null;
   window.tailRoot = modules['react-dom/client'].createRoot(container);
   window.tailRoot.render(h(Component, { node, openFile() {}, forkAt: seq => { window.forked = seq },
    renderSlot: (name, props) => { window.slotProps.push({ name, ...props }); return action ? action(props) : null },
    renderSlotChain: () => null, t: key => key, useChat: selector => selector(snapshot) }));
  };` })
 return page
}
const slot = [{ name: 'conversation.chat.assistant-actions', messageId: 'msg-42' }]

test('手机宿主改写后的 SDK 回合尾不再渲染原生分支按钮，复制与扩展操作插槽不变；未改写的桌面宿主照旧', async t => {
 const p = await page(t)
 for (const [name, expected] of [['sdkTail', 1], ['sdkTailPatched', 0]]) {
  await p.evaluate(key => mountTail(window[key]), name)
  await p.locator('.sdk-tail').waitFor()
  assert.equal(await p.locator('.sdk-tail button[aria-label="message.branch"]').count(), expected, name)
  assert.equal(await p.locator('.sdk-tail button[aria-label="copy"]').count(), 1, name)
  assert.deepEqual(await p.evaluate(() => window.slotProps), slot, name)
  if (expected) { await p.locator('.sdk-tail button[aria-label="message.branch"]').click(); assert.equal(await p.evaluate(() => window.forked), 7) }
 }
 // Tavern's own action sits in the extension slot of either host.
 await p.evaluate(() => mountTail(window.sdkTailPatched, props => modules.react.createElement('button', { type: 'button', className: 'dsh-tavern-message-fork', 'data-slot-message': props.messageId }, '从这一轮创建分支')))
 await p.locator('.sdk-tail button[data-slot-message="msg-42"]').waitFor()
 assert.deepEqual(await p.evaluate(() => window.slotProps), slot)
 assert.equal(await p.locator('.sdk-tail button[aria-label="message.branch"]').count(), 0)
})

test('回复区的 Tavern 分叉按钮：手机走持久分支入口并带上所点回复，桌面仍走原分叉请求，非游玩或无可分支轮次不显示', async t => {
 const source = await readFile(renderer, 'utf8')
 const start = source.indexOf('function TavernForkAssistantAction(props) {'), end = source.indexOf('function TavernIllustrateAssistantAction(props) {')
 assert.ok(start >= 0 && end > start)
 const p = await page(t)
 await p.addScriptTag({ content: `
  window.makeAction = harmonyBasic => function () {
   const React = modules.react, TAVERN_HARMONY_BASIC = harmonyBasic;
   const isPlayMode = mode => mode === 'story' || mode === 'script';
   const DshUi = { Tooltip: props => props.children, IconBranchOutline16: () => React.createElement('svg', { 'data-icon': 'branch' }) };
   const useScopedLiveTavernView = () => ({ view: window.forkView });
   const tavernErrorHub = { report: (label, error) => window.reported.push(String(error && error.message || error)) };
   const tavernConversationForkRequests = { request: input => { window.desktopForks.push(input); return Promise.resolve() } };
   const tavernMobileForkEntry = { request: input => { window.phoneForks.push(input); return window.hostReady ? Promise.resolve() : Promise.reject(new Error('分支界面尚未就绪，请刷新页面后重试')) } };
   ${source.slice(start, end)}
   return TavernForkAssistantAction;
  }()` })
 const mount = (harmonyBasic, view, messageId = 'msg-42') => p.evaluate(async ({ harmonyBasic, view, messageId }) => {
  window.forkView = view; window.phoneForks = []; window.desktopForks = []; window.reported = []; window.hostReady = true
  window.actionRoot ||= modules['react-dom/client'].createRoot(document.querySelector('#root'))
  window.actionRoot.render(modules.react.createElement(makeAction(harmonyBasic), { sessionId: 'source', messageId }))
  await new Promise(resolve => setTimeout(resolve, 60))
 }, { harmonyBasic, view, messageId })
 const story = { mode: 'story', forkTurnsByMessageId: { 'msg-42': 6, 'other': 2 } }

 await mount(true, story)
 const phone = p.locator('button.dsh-tavern-message-fork-entry')
 await phone.waitFor()
 assert.equal(await phone.getAttribute('aria-label'), '从这一轮创建分支')
 // An icon where the SDK's own branch icon would be; nothing visible to read, so the name is the label.
 assert.equal(await phone.innerText(), '', 'icon only, no visible text')
 assert.equal(await phone.locator('svg[data-icon="branch"]').count(), 1, 'the phone entry is the branch icon')
 await phone.click()
 assert.deepEqual(await p.evaluate(() => phoneForks), [{ sessionId: 'source', turn: 6, messageId: 'msg-42' }])
 assert.deepEqual(await p.evaluate(() => desktopForks), [])
 // The turn follows the tapped reply's own mapping, never its position in the list.
 await mount(true, story, 'other')
 await p.locator('button.dsh-tavern-message-fork-entry[data-fork-turn="2"]').waitFor()

 await mount(false, story)
 const desktop = p.locator('button.dsh-tavern-message-fork[aria-label="从这一轮分叉"]')
 await desktop.waitFor()
 assert.equal(await p.locator('.dsh-tavern-message-fork-entry').count(), 0)
 assert.equal(await desktop.locator('svg[data-icon="branch"]').count(), 1, 'the desktop entry is the same icon')
 assert.equal(await desktop.innerText(), '', 'the desktop entry is icon only, as before')
 await desktop.click()
 assert.deepEqual(await p.evaluate(() => desktopForks), [{ sessionId: 'source', turn: 6 }])
 assert.deepEqual(await p.evaluate(() => phoneForks), [])

 for (const view of [{ mode: 'card', forkTurnsByMessageId: story.forkTurnsByMessageId }, { mode: 'story', forkTurnsByMessageId: { other: 2 } }]) {
  await mount(true, view)
  assert.equal(await p.locator('.dsh-tavern-message-fork-entry').count(), 0)
 }
 // Without a bound host the entry reports and recovers; it never falls back to the desktop route.
 await mount(true, story)
 await p.evaluate(() => { window.hostReady = false })
 await p.locator('button.dsh-tavern-message-fork-entry').click()
 await p.waitForFunction(() => window.reported.length === 1)
 assert.match(await p.evaluate(() => window.reported[0]), /尚未就绪/)
 assert.deepEqual(await p.evaluate(() => desktopForks), [])
 await p.evaluate(() => { window.hostReady = true })
 await p.locator('button.dsh-tavern-message-fork-entry').click()
 await p.waitForFunction(() => phoneForks.length === 2)
 assert.equal(await p.getByLabel('输入草稿').inputValue(), '保留草稿，不发送')
})
