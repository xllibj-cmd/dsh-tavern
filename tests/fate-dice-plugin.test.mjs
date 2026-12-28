// 命运之骰内置插件：打包同步、清单登记、安装产物与宿主半 RPC 接线。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

import { createTavernPluginApi } from '../tavern-plugin/lib/plugin-api.js'
import { apply as applyFateDicePlugin, DEFAULT_GLOBAL_SETTINGS } from '../tavern-plugin/packages/dsh-tavern-fate-dice/lib/index.js'
import { buildFateDiceClient } from '../tavern-plugin/packages/dsh-tavern-fate-dice/build.mjs'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const PACKAGE_ROOT = new URL('../tavern-plugin/packages/dsh-tavern-fate-dice/', import.meta.url)
const PLUGIN_NAME = 'dsh-tavern-fate-dice'
const quiet = { warn() {}, log() {} }

function createPluginFiber(pluginName, parentService) {
  const cleanups = []
  const ctx = {
    fiber: { name: pluginName },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
  }
  const boundService = Object.create(parentService, {
    ctx: { value: ctx, enumerable: false },
  })
  return {
    ctx: {
      tavern: boundService,
      inject(_deps, cb) {
        if (typeof cb === 'function') cb({ llm: null })
      },
      effect: fn => {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
        return dispose
      },
    },
    settle(result) {
      if (typeof result === 'function') cleanups.push(result)
    },
    dispose() {
      for (const fn of cleanups.splice(0)) fn()
    },
  }
}

test('内置命运之骰插件包 client.js 与源码保持同步', async () => {
  const res = await buildFateDiceClient({ check: true, packageRoot: PACKAGE_ROOT })
  assert.equal(res.changed, false)
})

test('命运之骰标题旁的滑块按会话独立开启关闭，在两个页签与多会话切换间各自记忆', async () => {
  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  let mod
  let hook = 0
  let mountPanel
  const values = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = hook++
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial
      return [values[index], next => { values[index] = typeof next === 'function' ? next(values[index]) : next }]
    },
    useRef(initial) {
      const index = hook++
      return values[index] ??= { current: initial }
    },
    useEffect(effect) { mountPanel = effect },
  }
  vm.runInNewContext(clientCode, { console: quiet, setTimeout, clearTimeout, window: { __ModuleLoader__: {
    load({ factory }) { mod = factory(() => react) },
  } } })
  const registrations = new Set()
  const register = id => {
    assert.equal(registrations.has(id), false, '每个入口只能注册一次')
    registrations.add(id)
    return () => registrations.delete(id)
  }
  const cleanups = []
  const enabledByGame = new Map()
  let globalSettings = { enabled: false, animation: 'atelier' }
  const ui = {
    registerPanel: () => register('panel'),
    registerMediaRenderer: () => register('capsule'),
    registerTurnView: () => register('turn-view'),
    registerStatusSection: () => register('status'),
    async callHost(name, payload = {}) {
      if (name === 'fate-dice:status' || name === 'fate-dice:workbench') {
        const gid = payload.gameId || ''
        const enabled = gid && enabledByGame.has(gid) ? enabledByGame.get(gid) : globalSettings.enabled
        return {
          gameId: gid || null,
          settings: { ...globalSettings, enabled },
          globalSettings: { ...globalSettings },
          binding: { enabled, autoCheck: true }
        }
      }
      if (name === 'fate-dice:save-binding') {
        assert.ok(payload.gameId, '保存会话开关必须携带 gameId')
        assert.equal(typeof payload.binding?.enabled, 'boolean')
        enabledByGame.set(payload.gameId, payload.binding.enabled)
        return {
          ok: true,
          gameId: payload.gameId,
          enabled: payload.binding.enabled,
          settings: { ...globalSettings, enabled: payload.binding.enabled }
        }
      }
      if (name === 'fate-dice:save-global-settings') {
        assert.equal(Object.prototype.hasOwnProperty.call(payload.settings || {}, 'enabled'), false, '修改全局参数不应携带会话 enabled')
        globalSettings = { ...globalSettings, ...(payload.settings || {}) }
        return { ok: true, settings: { ...globalSettings } }
      }
      throw new Error(`未预期的 RPC: ${name}`)
    },
  }
  mod.apply({ tavernUi: ui, effect: setup => cleanups.push(setup()) })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([...registrations], ['panel'])

  let activeGameId = 'g1'
  const renderPanel = (gameId = activeGameId) => {
    activeGameId = gameId
    hook = 0
    const tree = mod.WorkbenchPanel({ ui, gameId })
    const [header, tabBar] = tree.children[0].children
    assert.match(header.children[0].children[0], /命运之骰/)
    const slider = header.children[1].children[0]
    const toggle = slider.type(slider.props).props
    assert.equal(toggle.role, 'switch')
    assert.equal(toggle['aria-label'], '启用命运之骰')
    return { toggle, tabs: tabBar.children[0] }
  }
  assert.equal(renderPanel('g1').toggle.disabled, true)
  let unmountPanel = mountPanel()
  await new Promise(resolve => setImmediate(resolve))
  const checks = renderPanel('g1')
  assert.equal(checks.tabs[0].props['aria-selected'], 'true')
  assert.equal(checks.toggle.disabled, false)
  assert.equal(checks.toggle['aria-checked'], 'false')
  await checks.toggle.onClick()
  assert.equal(enabledByGame.get('g1'), true)
  assert.equal(globalSettings.enabled, false, '开启 g1 不应污染全局 enabled')
  assert.deepEqual([...registrations], ['panel', 'capsule', 'turn-view', 'status'])

  // 切换到未开启的会话 g2：自动卸载启用视图，开关保持关闭
  unmountPanel()
  renderPanel('g2')
  unmountPanel = mountPanel()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(renderPanel('g2').toggle['aria-checked'], 'false')
  assert.deepEqual([...registrations], ['panel'])

  // 切回 g1：恢复开启状态并重新挂载视图
  unmountPanel()
  renderPanel('g1')
  unmountPanel = mountPanel()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(renderPanel('g1').toggle['aria-checked'], 'true')
  assert.deepEqual([...registrations], ['panel', 'capsule', 'turn-view', 'status'])

  checks.tabs[1].props.onClick()
  const config = renderPanel('g1')
  assert.equal(config.tabs[1].props['aria-selected'], 'true')
  assert.equal(config.toggle['aria-checked'], 'true')
  await config.toggle.onClick()
  assert.equal(enabledByGame.get('g1'), false)
  assert.deepEqual([...registrations], ['panel'])
  assert.equal(renderPanel('g1').toggle['aria-checked'], 'false')
  await renderPanel('g1').toggle.onClick()
  assert.equal(registrations.has('status'), true)

  unmountPanel()
  for (const cleanup of cleanups) cleanup()
  assert.equal(registrations.size, 0)
})

test('服务端按会话记忆开启关闭状态：不同会话隔离，旧版 v3 全局开启迁移清零，保存全局参数不污染会话开关', async t => {
  const games = new Map()
  const handlers = new Map()
  const published = []
  let pluginData = { version: 3, settings: { enabled: true, autoCheck: true, animation: 'atelier' } }
  let tool
  const tavern = {
    handle: (name, handler) => handlers.set(name, handler),
    settlementTool: value => { tool = value },
    readPluginData: async () => structuredClone(pluginData),
    savePluginData: async ({ data }) => { pluginData = structuredClone(data) },
    readGameData: async ({ gameId }) => (games.has(gameId) ? structuredClone(games.get(gameId)) : null),
    saveGameData: async ({ gameId, data }) => { games.set(gameId, structuredClone(data)) },
    publishState: async payload => { published.push(structuredClone(payload)) }
  }
  const dispose = applyFateDicePlugin({ tavern, inject() {}, effect: run => run() })
  if (typeof dispose === 'function') t.after(dispose)

  const workbench = handlers.get('fate-dice:workbench')
  const saveBinding = handlers.get('fate-dice:save-binding')
  const saveGlobal = handlers.get('fate-dice:save-global-settings')
  const readTurns = handlers.get('fate-dice:read-turns')

  // 旧版 v3 全局 enabled: true 迁移后默认关闭，不再全局污染所有会话
  const wbA0 = await workbench({ gameId: 'session-a' })
  const wbB0 = await workbench({ gameId: 'session-b' })
  assert.equal(wbA0.settings.enabled, false)
  assert.equal(wbB0.settings.enabled, false)
  assert.equal(await tool.enabledFor({ gameId: 'session-a' }), false)
  assert.equal(await tool.enabledFor({ gameId: 'session-b' }), false)

  // 仅开启 session-a，session-b 保持关闭
  const enableA = await saveBinding({ gameId: 'session-a', binding: { enabled: true } })
  assert.equal(enableA.ok, true)
  assert.equal(enableA.enabled, true)
  assert.equal((await workbench({ gameId: 'session-a' })).settings.enabled, true)
  assert.equal((await workbench({ gameId: 'session-b' })).settings.enabled, false)
  assert.equal(await tool.enabledFor({ gameId: 'session-a' }), true)
  assert.equal(await tool.enabledFor({ gameId: 'session-b' }), false)
  assert.equal((await readTurns({ gameId: 'session-a' })).enabled, true)
  assert.equal((await readTurns({ gameId: 'session-b' })).enabled, false)

  // 修改全局皮肤（不含 enabled）：session-a 保持开启、session-b 保持关闭，且广播给 session-a 的同步事件保持 enabled: true
  published.length = 0
  const skinRes = await saveGlobal({ gameId: 'session-a', settings: { animation: 'urushi' } })
  assert.equal(skinRes.ok, true)
  assert.equal(skinRes.settings.enabled, false)
  assert.equal((await workbench({ gameId: 'session-a' })).settings.enabled, true)
  assert.equal((await workbench({ gameId: 'session-a' })).settings.animation, 'urushi')
  assert.equal((await workbench({ gameId: 'session-b' })).settings.enabled, false)
  assert.equal((await workbench({ gameId: 'session-b' })).settings.animation, 'urushi')
  const syncA = published.find(item => item.gameId === 'session-a' && item.name === 'workbench-sync')
  assert.equal(syncA?.data?.settings?.enabled, true)

  // 关闭 session-a 后持久化为关闭
  const disableA = await saveBinding({ gameId: 'session-a', binding: { enabled: false } })
  assert.equal(disableA.ok, true)
  assert.equal(disableA.enabled, false)
  assert.equal((await workbench({ gameId: 'session-a' })).settings.enabled, false)
  assert.equal(await tool.enabledFor({ gameId: 'session-a' }), false)
})

test('宿主半能挂上 createTavernPluginApi 并注册 fate-dice:* RPC，停用后清理', async () => {
  const api = createTavernPluginApi({
    ctx: {},
    loaderOrigin: () => 'host',
  })
  const fiber = createPluginFiber(PLUGIN_NAME, api.service)
  const dispose = applyFateDicePlugin(fiber.ctx)
  fiber.settle(dispose)

  const freeRoll = await api.callHandler('fate-dice:free-roll', { expression: '1d20' })
  assert.equal(freeRoll.ok, true)
  assert.ok(freeRoll.result.total >= 1 && freeRoll.result.total <= 20)

  const workbench = await api.callHandler('fate-dice:workbench', {})
  assert.ok(workbench && typeof workbench === 'object')
  assert.equal(DEFAULT_GLOBAL_SETTINGS.enabled, false)
  assert.equal(DEFAULT_GLOBAL_SETTINGS.animation, 'atelier')
  assert.equal(workbench.settings?.enabled, false)
  assert.equal(workbench.settings?.animation, 'atelier')

  for (const skin of ['pixel', 'etching', 'urushi', 'bauhaus', 'murano', 'bounce', 'atelier']) {
    const skinRes = await api.callHandler('fate-dice:save-global-settings', { settings: { animation: skin } })
    assert.equal(skinRes.ok, true)
    assert.equal(skinRes.settings?.animation, skin)
  }

  const invalidSkinRes = await api.callHandler('fate-dice:save-global-settings', { settings: { animation: 'non-existent-skin' } })
  assert.equal(invalidSkinRes.settings?.animation, 'atelier')

  const enabledRes = await api.callHandler('fate-dice:save-global-settings', { settings: { enabled: true } })
  assert.equal(enabledRes.ok, true)
  assert.equal(enabledRes.settings?.enabled, true)

  const workbenchAfterEnable = await api.callHandler('fate-dice:workbench', {})
  assert.equal(workbenchAfterEnable.settings?.enabled, true)

  const disabledRes = await api.callHandler('fate-dice:save-global-settings', { settings: { enabled: false } })
  assert.equal(disabledRes.ok, true)
  assert.equal(disabledRes.settings?.enabled, false)

  const clientText = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  assert.match(clientText, /启用命运之骰/)
  for (const label of ['绅士赌桌', '勇者地牢', '达芬奇手稿', '京都黑漆', '包豪斯白瓷', '深海星仪']) {
    assert.ok(clientText.includes(label), `client.js 缺少典藏皮肤文案：${label}`)
  }

  fiber.dispose()
  await assert.rejects(api.callHandler('fate-dice:free-roll', { expression: '1d20' }), /没有名为 fate-dice:free-roll 的插件处理函数/)
})

test('关闭命运之骰会撤下画像工具并丢弃待结算的画像', async t => {
  const games = new Map(), handlers = new Map()
  let tool, section, settle
  const tavern = {
    handle: (name, handler) => handlers.set(name, handler),
    settlementSection: value => { section = value },
    settlementTool: value => { tool = value },
    onTurnSettled: handler => { settle = handler },
    readPluginData: async () => ({ settings: { enabled: false, autoCheck: true } }),
    savePluginData: async () => {},
    readGameData: async ({ gameId }) => games.get(gameId),
    saveGameData: async ({ gameId, data }) => games.set(gameId, data)
  }
  const dispose = applyFateDicePlugin({ tavern, inject() {}, effect: run => run() })
  if (typeof dispose === 'function') t.after(dispose)
  const game = { gameId: 'current', turn: 2, textVersion: 'test-v2' }
  const call = { ...game, arguments: { gameId: 'foreign', characterName: '主角' } }
  const configure = settings => handlers.get('fate-dice:save-global-settings')({ settings })

  assert.equal(await tool.enabledFor(game), false)
  assert.equal(await section.text(game), '')
  assert.equal((await tool.execute(call)).ok, false)
  await settle(game)
  assert.equal(games.size, 0)

  await configure({ enabled: true })
  assert.equal(await tool.enabledFor(game), true)
  assert.match(await section.text(game), /fate_dice_profile_sync/)
  assert.equal((await tool.execute(call)).gameId, 'current')
  await configure({ enabled: false })
  await settle(game)
  assert.equal(games.size, 0)

  await configure({ enabled: true })
  await tool.execute(call)
  await settle(game)
  assert.equal(games.get('current')?.characterProfile?.characterName, '主角')
  assert.equal(games.has('foreign'), false)
  await configure({ autoCheck: false })
  assert.equal(await tool.enabledFor(game), false)
  assert.equal((await tool.execute(call)).ok, false)
})

test('服务端 fate-dice:read-turns：空局零历史扫描，开启态命中内存锁与正负缓存并在时间线变更时精准失效', async () => {
  const gameStore = new Map()
  const turnStore = new Map()
  const handlers = new Map()
  const turnSections = []
  const settledListeners = []
  const timelineListeners = []
  const stats = {
    readGameData: 0,
    saveGameData: 0,
    readTurnData: 0,
    saveTurnData: 0,
    getTurnState: 0,
  }
  let currentLiveTurn = 0

  const tavern = {
    capabilities: { narrativeDamper: false },
    handle(name, fn) {
      handlers.set(name, fn)
    },
    turnSection(spec) {
      turnSections.push(spec)
    },
    settlementSection() {},
    settlementTool() {},
    onTurnSettled(fn) {
      settledListeners.push(fn)
    },
    onTimelineChanged(fn) {
      timelineListeners.push(fn)
    },
    onGameRemoved() {},
    async publishState() {},
    async readGameData({ gameId }) {
      stats.readGameData += 1
      return gameStore.has(gameId) ? structuredClone(gameStore.get(gameId)) : null
    },
    async saveGameData({ gameId, data }) {
      stats.saveGameData += 1
      gameStore.set(gameId, structuredClone(data))
    },
    async readTurnData({ gameId, turn }) {
      stats.readTurnData += 1
      const key = `${gameId}:${turn}`
      return turnStore.has(key) ? structuredClone(turnStore.get(key)) : null
    },
    async saveTurnData({ gameId, turn, textVersion, data }) {
      stats.saveTurnData += 1
      turnStore.set(`${gameId}:${turn}`, {
        turn,
        textVersion: textVersion ?? null,
        data: structuredClone(data),
      })
    },
    async getTurnState() {
      stats.getTurnState += 1
      return currentLiveTurn > 0 ? { turn: currentLiveTurn, settled: true, greeting: false } : { turn: 0, settled: true, greeting: false }
    },
    async variables() {
      return {}
    },
  }

  const cleanups = []
  const dispose = applyFateDicePlugin({
    tavern,
    inject(_deps, cb) {
      if (typeof cb === 'function') cb({ llm: null })
    },
    effect(fn) {
      const off = fn()
      if (typeof off === 'function') cleanups.push(off)
      return off
    },
  })
  if (typeof dispose === 'function') cleanups.push(dispose)

  try {
    const readTurns = handlers.get('fate-dice:read-turns')
    const saveSettings = handlers.get('fate-dice:save-global-settings')
    assert.equal(typeof readTurns, 'function')
    assert.equal(typeof saveSettings, 'function')

    const thirtyTurns = Array.from({ length: 30 }, (_, idx) => idx + 1)

    // 1. 默认关闭态空局：一次批量读 30 层楼，不应触发任何底层 readTurnData 历史扫描与 getTurnState
    const offRes = await readTurns({ gameId: 'game-empty', turns: thirtyTurns })
    assert.equal(offRes.ok, true)
    assert.equal(offRes.enabled, false)
    assert.equal(stats.readTurnData, 0)
    assert.equal(stats.getTurnState, 0)
    for (const t of thirtyTurns) {
      assert.equal(offRes.turns[String(t)], null)
    }

    // 二次批量读同一空局：命中内存缓存，连 readGameData 都为 0 次新增
    const readsBeforeSecond = stats.readGameData
    await readTurns({ gameId: 'game-empty', turns: thirtyTurns })
    assert.equal(stats.readGameData, readsBeforeSecond)
    assert.equal(stats.readTurnData, 0)

    // 2. 开启命运之骰并走完 3 轮真实检定与落盘结算
    await saveSettings({
      settings: {
        enabled: true,
        alwaysRoll: true,
        allowHeuristicFallback: true,
        preSendPause: false,
      },
    })
    assert.equal(turnSections.length, 1)

    for (let turn = 1; turn <= 3; turn += 1) {
      currentLiveTurn = turn
      const injected = await turnSections[0].text({
        gameId: 'game-active',
        turn,
        input: `第 ${turn} 轮玩家尝试撬开沉重的锈蚀铁锁`,
      })
      assert.ok(typeof injected === 'string' && injected.length > 0)
      for (const listener of settledListeners) {
        await listener({ gameId: 'game-active', turn, textVersion: `v-${turn}` })
      }
    }

    // 首次批量读取 30 层楼（1..3 有检定锁，4..30 为空）：
    // 1..3 直接命中 game.settledRolls 内存 O(1) 快路径，无需调用 readTurnData
    const turnReadsBeforeActiveBatch = stats.readTurnData
    const gameReadsBeforeActiveBatch = stats.readGameData
    const activeBatch = await readTurns({
      gameId: 'game-active',
      turns: thirtyTurns,
      includeLatest: true,
      latestTurn: 3,
    })
    assert.equal(activeBatch.ok, true)
    assert.equal(activeBatch.enabled, true)
    assert.equal(stats.readGameData, gameReadsBeforeActiveBatch, 'writeGame 已写穿缓存，批量读取无需重读磁盘')
    assert.ok(activeBatch.turns['1']?.roll, '第 1 轮应返回检定骰点')
    assert.ok(activeBatch.turns['2']?.roll, '第 2 轮应返回检定骰点')
    assert.ok(activeBatch.turns['3']?.roll, '第 3 轮应返回检定骰点')
    assert.equal(activeBatch.turns['1'].rerollState?.allowed, false, '历史第 1 轮已自动锁定不可重投')
    assert.equal(activeBatch.turns['2'].rerollState?.allowed, false, '历史第 2 轮已自动锁定不可重投')
    assert.equal(activeBatch.latest?.turn, 3)
    // 1..3 命中 settledRolls 零 readTurnData，仅 4..30 首次做负缓存探测
    assert.equal(stats.readTurnData - turnReadsBeforeActiveBatch, 27)

    // 紧接着二次批量读取同一 30 层楼：正缓存 + null 负缓存全部命中，底层 I/O 完全为 0
    const snapReads = { ...stats }
    const cachedBatch = await readTurns({ gameId: 'game-active', turns: thirtyTurns })
    assert.equal(cachedBatch.turns['3']?.roll?.total, activeBatch.turns['3']?.roll?.total)
    assert.equal(stats.readGameData, snapReads.readGameData)
    assert.equal(stats.readTurnData, snapReads.readTurnData)

    // 3. 时间线变更（删楼/回退）后，缓存精准失效，重读会同步最新磁盘状态
    const mutatedGame = structuredClone(gameStore.get('game-active'))
    delete mutatedGame.settledRolls['3']
    mutatedGame.lastTurn = 2
    gameStore.set('game-active', mutatedGame)
    turnStore.delete('game-active:3')
    currentLiveTurn = 2
    for (const listener of timelineListeners) {
      listener({ gameId: 'game-active', kind: 'delete', turn: 2 })
    }

    const afterDelete = await readTurns({ gameId: 'game-active', turns: [1, 2, 3] })
    assert.ok(stats.readGameData > snapReads.readGameData, '时间线变更后应失效并重读最新局数据')
    assert.equal(afterDelete.turns['3'], null, '被删掉的第 3 轮不应残留旧缓存')
    assert.ok(afterDelete.turns['2']?.roll, '保留的第 2 轮仍正常返回')
  } finally {
    for (const fn of cleanups.splice(0)) fn()
  }
})

test('客户端合批与缓存：同帧 30 层并发合并为 1 次 RPC、二次读取零请求、局部失效与关闭态短路', async () => {
  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  let loadedFactory = null
  const sandbox = {
    console: quiet,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Promise,
    Map,
    Set,
    WeakMap,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Math,
    Date,
    JSON,
    RegExp,
    Error,
    Uint8Array,
    Float32Array,
    Uint16Array,
    Int32Array,
    window: {
      __ModuleLoader__: {
        load(spec) {
          loadedFactory = spec.factory
        },
      },
      location: { search: '', hash: '', pathname: '/' },
      addEventListener() {},
      removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox, { filename: 'dsh-tavern-fate-dice/client.js' })
  assert.equal(typeof loadedFactory, 'function')

  const minimalReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useEffect() {},
    useMemo: fn => fn(),
    useRef: init => ({ current: init }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  const mod = loadedFactory(id => {
    if (id === 'react') return minimalReact
    throw new Error('unexpected require: ' + id)
  })
  const {
    fdReadTurnBatched,
    fdInvalidateTurnCache,
    fdNoteRuntimeFlags,
    fdMayNeedPreSendGate,
    fdLoadWorkbench,
  } = mod.__test

  const calls = []
  const ui = {
    async callHost(rpc, payload) {
      calls.push({ rpc, payload: structuredClone(payload) })
      if (rpc === 'fate-dice:read-turns') {
        const turnsOut = {}
        for (const t of payload.turns || []) {
          if (t === 29) {
            turnsOut['29'] = {
              gameId: payload.gameId,
              turn: 29,
              enabled: true,
              autoCheck: true,
              roll: { total: 5, tier: 'failure', tierLabel: '失败', check: '潜行', dice: [2, 3], rule: '2d6' },
              rerollState: { allowed: true, canFate: true, canPush: true },
            }
          } else if (t === 30) {
            turnsOut['30'] = {
              gameId: payload.gameId,
              turn: 30,
              enabled: true,
              autoCheck: true,
              roll: { total: 9, tier: 'success', tierLabel: '成功', check: '交涉', dice: [4, 5], rule: '2d6' },
              rerollState: { allowed: false, reason: '成功无需重投' },
            }
          } else {
            turnsOut[String(t)] = null
          }
        }
        return {
          ok: true,
          gameId: payload.gameId,
          enabled: true,
          autoCheck: true,
          preSendPause: false,
          turns: turnsOut,
          latest: null,
        }
      }
      if (rpc === 'fate-dice:workbench') {
        return {
          ok: true,
          gameId: payload.gameId,
          settings: { enabled: true, preSendPause: false },
          judgeStatus: { available: true, provider: 'gemini' },
          summary: { total: 2, counts: { success: 1, failure: 1 }, recent: [] },
          fate: { points: 2, max: 3, failCount: 1 },
        }
      }
      if (rpc === 'fate-dice:status') {
        return { ok: true, gameId: payload.gameId }
      }
      return null
    },
  }

  // 1. 同一帧并发读取 30 层楼 -> 合并为唯一 1 次 fate-dice:read-turns RPC
  const thirty = Array.from({ length: 30 }, (_, i) => i + 1)
  const firstResults = await Promise.all(
    thirty.map(turn => fdReadTurnBatched(ui, { gameId: 'g-batch', turn }))
  )
  assert.equal(calls.length, 1, '30 层楼并发读取必须合批为单次 RPC')
  assert.equal(calls[0].rpc, 'fate-dice:read-turns')
  assert.equal(calls[0].payload.turns.length, 30)
  assert.equal(firstResults[28].data?.roll?.total, 5)
  assert.equal(firstResults[29].data?.roll?.total, 9)
  assert.equal(firstResults[0].data, null)

  // 2. 二次读取同一 30 层楼 -> 全部命中客户端正/负缓存，0 次 RPC
  const secondResults = await Promise.all(
    thirty.map(turn => fdReadTurnBatched(ui, { gameId: 'g-batch', turn }))
  )
  assert.equal(calls.length, 1, '命中客户端缓存时不应再发任何 RPC')
  assert.equal(secondResults[28].cached, true)
  assert.equal(secondResults[0].cached, true)

  // 3. 新一轮结算局部失效：只失效目标轮（30）与此前允许重投的上一轮（29），1..28 保持缓存
  const affected = fdInvalidateTurnCache('g-batch', 30).sort((a, b) => a - b)
  assert.deepEqual(affected, [29, 30])
  await Promise.all(thirty.map(turn => fdReadTurnBatched(ui, { gameId: 'g-batch', turn })))
  assert.equal(calls.length, 2, '局部失效后重读整屏只需补发 1 次增量合批')
  assert.deepEqual(calls[1].payload.turns.sort((a, b) => a - b), [29, 30])

  // 4. 工作台加载：fate-dice:workbench 已返回完整状态时，不再重复串行调 fate-dice:status
  calls.length = 0
  const wb = await fdLoadWorkbench(ui, 'g-batch')
  assert.equal(wb.settings.enabled, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].rpc, 'fate-dice:workbench')

  // 5. 关闭态与未开启发前暂停：发前闸门与流式楼层读取直接零请求短路
  assert.equal(fdMayNeedPreSendGate('g-batch'), false, '开启命运之骰但未开 preSendPause 时不应触发 gate-peek')
  fdNoteRuntimeFlags('g-disabled', { settings: { enabled: false, preSendPause: true } })
  assert.equal(fdMayNeedPreSendGate('g-disabled'), false, '插件关闭时不应触发 gate-peek')
  calls.length = 0
  const streamOff = await fdReadTurnBatched(ui, { gameId: 'g-disabled', turn: 8, streaming: true })
  assert.equal(streamOff.ok, true)
  assert.equal(streamOff.data, null)
  assert.equal(calls.length, 0, '插件关闭态下流式读取必须零请求短路')
})

test('逆命重投与孤注一掷：长按蓄力与点按即投具备差异化刚体运动学，且 UI 完整透传蓄力能量', async () => {
  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  let loadedFactory = null
  let fakeNow = 1000
  const docNodes = []
  const makeFakeEl = tag => {
    const listeners = new Map()
    const classes = new Set()
    const attrs = new Map()
    const styleStore = new Map()
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '',
      textContent: '',
      disabled: false,
      hidden: false,
      clientWidth: 860,
      clientHeight: 280,
      width: 860,
      height: 280,
      children: [],
      parentNode: null,
      ownerDocument: null,
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        contains: c => classes.has(c),
      },
      style: {
        setProperty: (k, v) => styleStore.set(k, String(v)),
        removeProperty: k => styleStore.delete(k),
        getPropertyValue: k => styleStore.get(k) || '',
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      appendChild(child) {
        child.parentNode = el
        el.children.push(child)
        return child
      },
      removeChild(child) {
        const idx = el.children.indexOf(child)
        if (idx >= 0) el.children.splice(idx, 1)
        child.parentNode = null
        return child
      },
      querySelector(sel) {
        if (sel === '.fd-reroll-btn-title') {
          return el.children.find(c => String(c.className || '').includes('fd-reroll-btn-title')) || null
        }
        return null
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
      },
      dispatch(ev, payload = {}) {
        for (const fn of listeners.get(ev) || []) fn(payload)
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 860, bottom: 280, width: 860, height: 280 }),
      get isConnected() {
        return Boolean(el.parentNode)
      },
    }
    docNodes.push(el)
    return el
  }

  const fakeBody = makeFakeEl('body')
  const fakeDoc = {
    body: fakeBody,
    createElement: tag => {
      const node = makeFakeEl(tag)
      node.ownerDocument = fakeDoc
      return node
    },
    querySelectorAll: () => [],
  }
  fakeBody.ownerDocument = fakeDoc

  const sandbox = {
    console: quiet,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    Promise,
    Map,
    Set,
    WeakMap,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Math,
    Date,
    JSON,
    RegExp,
    Error,
    Uint8Array,
    Float32Array,
    Uint16Array,
    Int32Array,
    performance: { now: () => fakeNow },
    document: fakeDoc,
    window: {
      __ModuleLoader__: {
        load(spec) {
          loadedFactory = spec.factory
        },
      },
      innerWidth: 1280,
      innerHeight: 820,
      devicePixelRatio: 1,
      location: { search: '', hash: '', pathname: '/' },
      addEventListener() {},
      removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox, { filename: 'dsh-tavern-fate-dice/client.js' })

  let capturedHoldTrigger = null
  const minimalReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useEffect() {},
    useMemo: fn => fn(),
    useRef: init => ({ current: init }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
  }
  const mod = loadedFactory(id => {
    if (id === 'react') return minimalReact
    throw new Error('unexpected require: ' + id)
  })
  const {
    FD3D,
    FdRerollActionBox,
    fdAttachHoldChargeToDomBtn,
    fdPlayFloorRollAnim,
    fdGetPrimaryFloorRollOverlay,
    fdDisposeFloorRollOverlay,
  } = mod.__test

  // 1. 刚体舞台：验证 normal / fate / push 在点按与长按蓄力下的差异化运动学与逆命穹顶慢镜
  const mockRenderer = {
    resize() {},
    render() {},
    projectToUV: () => ({ u: 0.5, v: 0.5, visible: true }),
    unprojectToPlane: () => ({ x: 0, y: 0, z: 85 }),
  }
  const audioLog = []
  const mockAudio = {
    startChargeHum: (preset, mode) => audioLog.push(['hum', preset, mode]),
    updateChargeHum() {},
    stopChargeHum: () => audioLog.push(['stopHum']),
    playChargeRattle: (_preset, amp) => audioLog.push(['rattle', amp]),
    playFateApexChime: (_preset, pwr) => audioLog.push(['apexChime', pwr]),
    playThrowWhoosh: (_preset, pwr, mode) => audioLog.push(['whoosh', mode, pwr]),
    playBounce() {},
    playSettle() {},
  }
  const stage = new FD3D.CinematicDiceStage(makeFakeEl('canvas'), null, {
    _preRenderer: mockRenderer,
    audio: mockAudio,
    interactive: false,
    theater: true,
  })
  stage.stop()

  const baseDiceSpecs = [
    { meshKey: 'd6', sides: 6, targetValue: 6 },
    { meshKey: 'd6', sides: 6, targetValue: 5 },
  ]

  // 1A) 普通短按 vs 普通长按蓄力
  stage.throwDice({ diceSpecs: baseDiceSpecs, mode: 'normal', tier: 'success' })
  stage.stop()
  const normalTapSpeed = stage.dice[0].trajSpeed[0]
  const normalTapStartX = Math.abs(stage.dice[0].trajPos[0])

  stage.startButtonCharge('normal')
  for (let i = 0; i < 20; i++) stage._step(0.04)
  assert.equal(stage.charging, true)
  assert.equal(stage.chargeMode, 'normal')
  stage.releaseButtonCharge({ diceSpecs: baseDiceSpecs, mode: 'normal', tier: 'success' }, 0.9)
  stage.stop()
  const normalHoldSpeed = stage.dice[0].trajSpeed[0]
  const normalHoldStartX = Math.abs(stage.dice[0].trajPos[0])
  assert.ok(normalHoldSpeed > normalTapSpeed + 120, `普通长按蓄力初速(${normalHoldSpeed})应明显高于普通短按(${normalTapSpeed})`)
  assert.ok(normalHoldStartX < normalTapStartX * 0.65, '普通长按释放应从中央空中旋涡无缝甩出而非退回两侧边缘')

  // 1B) ✦ 逆命重投：短按原地拔起 vs 长按浑天星轨冲霄 + 穹顶时停凝滞慢镜
  stage.setStaticRoll({ diceSpecs: baseDiceSpecs, mode: 'normal', tier: 'failure' })
  stage.throwDice({ diceSpecs: baseDiceSpecs, mode: 'fate', tier: 'critical' })
  stage.stop()
  const fateTapStartZ = stage.dice[0].trajPos[2]
  let fateTapPeakZ = 0
  for (let s = 0; s < 120; s++) fateTapPeakZ = Math.max(fateTapPeakZ, stage.dice[0].trajPos[s * 3 + 2])
  assert.ok(fateTapStartZ < 42, `短按逆命应从桌面原骰低位(${fateTapStartZ})反重力拔地而起`)
  assert.ok(fateTapPeakZ > fateTapStartZ + 42, '短按逆命应明显拔升至半空翻转改命')
  assert.ok(stage.dice[0].bounces <= 2, '逆命落座应沉稳克制（不超过 2 跳）')

  stage.startButtonCharge('fate')
  for (let i = 0; i < 22; i++) stage._step(0.04)
  assert.equal(stage.chargeMode, 'fate')
  const fateHoverZ = stage.dice[0].z
  assert.ok(fateHoverZ > 65, `逆命长按蓄力应将骰子反重力悬升至空中星轨(${fateHoverZ})`)
  stage.releaseButtonCharge({ diceSpecs: baseDiceSpecs, mode: 'fate', tier: 'critical' }, 1.0)
  stage.stop()
  assert.equal(stage.charging, false)
  assert.ok(stage.dice[0].trajPos[2] > 60, '长按逆命松手应从空中星轨坐标无缝冲霄跃升')
  while (stage.simTime < stage.fateApexTime && !stage.settled) {
    stage._step(0.016)
  }
  stage._step(0.016)
  assert.ok(stage.fateSlowAmount > 0.45, `逆命跃升至最高点时应触发穹顶时停慢镜(fateSlowAmount=${stage.fateSlowAmount})`)
  assert.equal(stage.fateApexChimePlayed, true, '逆命最高点应奏响空灵泛音钟鸣')

  // 1C) 🔥 孤注一掷：短按陡峭俯冲 vs 长按紧攥剧颤 + 雷霆直砸连环高弹
  stage.throwDice({ diceSpecs: baseDiceSpecs, mode: 'push', tier: 'costly' })
  stage.stop()
  const pushTapSpeed = stage.dice[0].trajSpeed[0]
  assert.ok(stage.dice[0].trajPos[6 * 3 + 2] < stage.dice[0].trajPos[2] - 18, '短按孤注应立即向桌面陡峭俯冲重摔')

  const rattleCountBefore = audioLog.filter(x => x[0] === 'rattle').length
  stage.startButtonCharge('push')
  for (let i = 0; i < 24; i++) stage._step(0.04)
  assert.equal(stage.chargeMode, 'push')
  const rattleCountAfter = audioLog.filter(x => x[0] === 'rattle').length
  assert.ok(rattleCountAfter > rattleCountBefore, '孤注长按蓄力紧攥剧颤期间应触发高频磕碰声效')
  stage.releaseButtonCharge({ diceSpecs: baseDiceSpecs, mode: 'push', tier: 'fumble' }, 1.0)
  stage.stop()
  const pushHoldSpeed = stage.dice[0].trajSpeed[0]
  assert.ok(pushHoldSpeed > Math.max(1050, pushTapSpeed + 350), `孤注满蓄力松手应以雷霆初速(${pushHoldSpeed})猛砸桌面`)
  assert.ok(stage.dice[0].bounces >= 4, `孤注猛砸应触发高弹连环碰撞(bounces=${stage.dice[0].bounces})`)

  // SO(3) 终态四元数单位模长校验
  const endQ = (380 - 1) * 4
  const qLen = Math.hypot(
    stage.dice[0].trajQuat[endQ],
    stage.dice[0].trajQuat[endQ + 1],
    stage.dice[0].trajQuat[endQ + 2],
    stage.dice[0].trajQuat[endQ + 3]
  )
  assert.ok(Math.abs(qLen - 1) < 1e-3, '落定四元数必须严格保持单位正交')

  // 1E) 平贴台面 + 矩阵对位精度 + 微偏移俯视运镜校验（覆盖含 Z 分量的 D6 1/6 面与 D4/D8/D10/D12/D20）
  const rotateVec = (q, v) => {
    const [qx, qy, qz, qw] = q
    const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz
    const xx = qx * x2, xy = qx * y2, xz = qx * z2
    const yy = qy * y2, yz = qy * z2, zz = qz * z2
    const wx = qw * x2, wy = qw * y2, wz = qw * z2
    return [
      (1 - (yy + zz)) * v[0] + (xy - wz) * v[1] + (xz + wy) * v[2],
      (xy + wz) * v[0] + (1 - (xx + zz)) * v[1] + (yz - wx) * v[2],
      (xz - wy) * v[0] + (yz + wx) * v[1] + (1 - (xx + yy)) * v[2],
    ]
  }
  for (const spec of [
    { meshKey: 'd6', sides: 6, targetValue: 1 },
    { meshKey: 'd6', sides: 6, targetValue: 6 },
    { meshKey: 'd8', sides: 8, targetValue: 8 },
    { meshKey: 'd10', sides: 10, targetValue: 10 },
    { meshKey: 'd12', sides: 12, targetValue: 12 },
    { meshKey: 'd20', sides: 20, targetValue: 20 },
  ]) {
    stage.setStaticRoll({ diceSpecs: [spec], mode: 'normal', tier: 'success' })
    const die = stage.dice[0]
    const wn = rotateVec([die.qx, die.qy, die.qz, die.qw], die.targetFace.normal)
    assert.ok(wn[2] > 0.999, `${spec.meshKey}=${spec.targetValue} 目标面法线应严格朝上平贴台面(wn.z=${wn[2]})`)
    const lowestZ = die.z + Math.min(...die.mesh.faces.map(f => rotateVec([die.qx, die.qy, die.qz, die.qw], f.center)[2])) * die.radius
    assert.ok(Math.abs(lowestZ) < 0.6, `${spec.meshKey} 底部面应贴合 z=0 台面(lowestZ=${lowestZ})`)
  }

  stage.setStaticRoll({ diceSpecs: [{ meshKey: 'd4', sides: 4, targetValue: 1 }], mode: 'normal', tier: 'success' })
  const d4Die = stage.dice[0]
  const d4Wn = rotateVec([d4Die.qx, d4Die.qy, d4Die.qz, d4Die.qw], d4Die.targetFace.normal)
  assert.ok(Math.abs(d4Wn[2] - 1 / 3) < 1e-3 && d4Wn[1] < -0.9, `D4 应以对面平放桌面且目标面朝向镜头(d4Wn=${d4Wn.join(',')})`)
  const d4OppositeZ = Math.min(...d4Die.mesh.faces.map(f => rotateVec([d4Die.qx, d4Die.qy, d4Die.qz, d4Die.qw], f.normal)[2]))
  assert.ok(d4OppositeZ < -0.999, `D4 底面法线应严格垂直朝下(d4OppositeZ=${d4OppositeZ})`)

  // 微偏移俯视视角与跟随运镜校验
  const camDx = stage.camTarget[0] - stage.camEye[0]
  const camDy = stage.camTarget[1] - stage.camEye[1]
  const camDz = stage.camEye[2] - stage.camTarget[2]
  const offsetDeg = Math.atan2(Math.hypot(camDx, camDy), camDz) * 180 / Math.PI
  assert.ok(offsetDeg >= 10 && offsetDeg <= 24, `相机应保持微偏移俯视视角(offsetDeg=${offsetDeg.toFixed(1)}°)`)
  stage.dice[0].x = 90
  stage.dice[0].y = 40
  stage._updateSpringCamera(0.1)
  assert.ok(stage.camTarget[0] > 1 && stage.camEye[0] > 0.5, '镜头运镜应平滑跟随骰子位移')

  // 1D) 移出取消蓄力：无损还原坐标与临时预览主题
  stage.setTheme(FD3D.resolveTheme('bounce', 'normal', false))
  assert.equal(stage.theme.id, 'astral')
  stage.startButtonCharge('push')
  assert.equal(stage.theme.id, 'inferno')
  stage.cancelButtonCharge()
  assert.equal(stage.charging, false)
  assert.equal(stage.theme.id, 'astral')

  // 2. 原生按钮蓄力控制器与 FdRerollActionBox 能量参数透传校验
  const domBtn = makeFakeEl('button')
  const titleSpan = makeFakeEl('span')
  titleSpan.className = 'fd-reroll-btn-title'
  titleSpan.textContent = '🔥 孤注一掷'
  domBtn.appendChild(titleSpan)

  const triggered = []
  fdAttachHoldChargeToDomBtn(domBtn, {
    mode: 'push',
    getStage: () => stage,
    onTrigger: (m, pwr) => triggered.push([m, pwr]),
    baseLabel: '🔥 孤注一掷',
  })

  // 短按点击 -> power === 0
  fakeNow = 2000
  domBtn.dispatch('pointerdown', { button: 0 })
  fakeNow = 2040
  domBtn.dispatch('pointerup', {})
  assert.deepEqual(triggered.at(-1), ['push', 0])

  // 长按超过阈值 -> 激活蓄力文案与舞台蓄力，松手产出高蓄力 power
  fakeNow = 3000
  domBtn.dispatch('pointerdown', { button: 0 })
  await new Promise(r => setTimeout(r, 165))
  fakeNow = 3920
  assert.equal(stage.charging, true)
  domBtn.dispatch('pointerup', {})
  stage.stop()
  assert.equal(triggered.at(-1)[0], 'push')
  assert.ok(triggered.at(-1)[1] > 0.7, `长按松手应产出高蓄力值(${triggered.at(-1)[1]})`)

  // React FdRerollActionBox 必须将 (mode, power) 两个参数完整转交给 onReroll
  const boxTree = FdRerollActionBox({
    rerollState: { allowed: true, canFate: true, canPush: true, fatePoints: 2, fateMax: 3 },
    fate: { points: 2, max: 3 },
    rerolling: false,
    onReroll: (m, pwr) => { capturedHoldTrigger = [m, pwr] },
  })
  const gridNode = boxTree.children.find(c => c && c.props && c.props.className === 'fd-reroll-grid')
  const fateBtnNode = gridNode.children[0]
  fakeNow = 5000
  fateBtnNode.props.onPointerDown({ button: 0 })
  await new Promise(r => setTimeout(r, 165))
  fakeNow = 5860
  fateBtnNode.props.onPointerUp()
  assert.ok(Array.isArray(capturedHoldTrigger), 'FdRerollActionBox 应触发 onReroll')
  assert.equal(capturedHoldTrigger[0], 'fate')
  assert.ok(capturedHoldTrigger[1] > 0.65, `FdRerollActionBox 不得丢弃长按蓄力参数 power(${capturedHoldTrigger[1]})`)

  // 3. 全宽剧场 ov.rethrow：区分短按 throwDice 与长按 releaseButtonCharge
  const stageCalls = []
  class FakeOverlayStage {
    constructor() {
      this.charging = false
      this.pinSettled = false
    }
    setTheme() {}
    resize() {}
    renderSingleFrame() {}
    stop() {}
    cancelButtonCharge() {
      this.charging = false
      stageCalls.push(['cancel'])
    }
    throwDice(spec) {
      stageCalls.push(['throw', spec.mode, 0])
    }
    releaseButtonCharge(spec, power) {
      this.charging = false
      stageCalls.push(['release', spec.mode, power])
    }
  }

  const dummyEntry = {}
  const initialRoll = { rolledAt: 101, total: 4, dice: [2, 2], tier: 'failure', tierLabel: '失败', check: '开锁', rule: '2d6' }
  const opened = fdPlayFloorRollAnim(null, dummyEntry, initialRoll, 'atelier', {
    _testForceSupported: true,
    _testStageCtor: FakeOverlayStage,
    forceGatePin: true,
  })
  assert.equal(opened, true)
  const ov = fdGetPrimaryFloorRollOverlay()
  assert.ok(ov)

  // 短按逆命重投（power = 0）-> 走纯粹 throwDice，不谎报 0.48 蓄力
  const tapFateRoll = {
    rolledAt: 102,
    total: 10,
    dice: [5, 5],
    tier: 'success',
    tierLabel: '成功',
    check: '开锁',
    rule: '2d6',
    rerollMeta: { mode: 'fate', count: 1 },
  }
  fdPlayFloorRollAnim(null, dummyEntry, tapFateRoll, 'atelier', {
    _testForceSupported: true,
    power: 0,
  })
  assert.deepEqual(stageCalls.at(-1), ['throw', 'fate', 0])
  assert.ok(!ov.kicker.textContent.includes('蓄力'), '短按重投剧场抬头不应显示蓄力百分比')

  // 长按孤注一掷重投（power = 0.88）-> 走 releaseButtonCharge(spec, 0.88) 并在剧场抬头展示蓄力百分比
  const holdPushRoll = {
    rolledAt: 103,
    total: 2,
    dice: [1, 1],
    tier: 'fumble',
    tierLabel: '大失败',
    check: '开锁',
    rule: '2d6',
    rerollMeta: { mode: 'push', count: 1 },
  }
  fdPlayFloorRollAnim(null, dummyEntry, holdPushRoll, 'atelier', {
    _testForceSupported: true,
    power: 0.88,
  })
  assert.deepEqual(stageCalls.at(-1), ['release', 'push', 0.88])
  assert.match(ov.kicker.textContent, /孤注一掷（蓄力 88%）/)

  fdDisposeFloorRollOverlay(dummyEntry)
})

test('全套 6 项升级：免骰直通 / 双骰对抗与3D左右碰撞 / 提示词防讨好与极值 / 白盒阻力与MVU提权 / 局势骰 / 宿命序列', async () => {
  const {
    canAutoSucceed,
    evaluateContestOutcome,
    generateFateTape,
    parseTapeUsageFromText,
    rollCheck,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/dice-engine.js')
  const {
    diffCharacterProfiles,
    summarizeMvuVariables,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/auto-profiler.js')
  const {
    buildEncounterInjection,
    buildFateTapeInjection,
    buildTurnInjection,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/prompt-builder.js')

  // 1) MVU 关键属性提权采样（30+ 杂项键不应挤掉后面的核心力量/伤势/天气）
  const noisyVars = { stat_data: {} }
  for (let i = 1; i <= 30; i += 1) {
    noisyVars.stat_data[`杂项笔记${i}`] = `记录内容_${i}`
  }
  noisyVars.stat_data['力量'] = 9
  noisyVars.stat_data['生命值'] = 32
  noisyVars.stat_data['当前天气'] = '暴雨'
  noisyVars.stat_data['左臂受伤'] = true
  const mvu = summarizeMvuVariables(noisyVars)
  const paths = mvu.entries.map(e => e.path)
  assert.ok(paths.includes('力量'), 'MVU 提权应保留核心属性 力量')
  assert.ok(paths.includes('生命值'), 'MVU 提权应保留 生命值')
  assert.ok(paths.includes('当前天气'), 'MVU 提权应保留 当前天气')
  assert.ok(mvu.environmentCues.some(c => c.label.includes('暴雨')), '应识别天气阻力线索')
  assert.ok(mvu.environmentCues.some(c => c.label.includes('左臂受伤')), '应识别伤病阻力线索')

  // 画像差异对比
  const diff = diffCharacterProfiles(
    { traits: [{ name: '剑术精通', tier: 2 }, { name: '潜行', tier: 0 }] },
    { traits: [{ name: '剑术精通', tier: 3 }, { name: '左臂挂彩', tier: -1 }] }
  )
  assert.ok(diff.some(d => d.kind === 'changed' && d.name === '剑术精通' && d.delta === 1))
  assert.ok(diff.some(d => d.kind === 'added' && d.name === '左臂挂彩' && d.tier === -1))
  assert.ok(diff.some(d => d.kind === 'removed' && d.name === '潜行'))

  // 2) 实力碾压免骰直通（2d6 最小掷出 2 + 加值 4 = 6 >= 容易目标 6）
  assert.equal(canAutoSucceed({ rule: '2d6', skillBonus: 4, modifier: 0, difficulty: 'easy' }), true)
  assert.equal(canAutoSucceed({ rule: '2d6', skillBonus: 4, modifier: 0, difficulty: 'hard' }), false)
  const autoRoll = rollCheck({ rule: '2d6', skillBonus: 4, modifier: 0, difficulty: 'easy', check: '攀爬' })
  assert.equal(autoRoll.autoSuccess, true)
  assert.equal(autoRoll.tier, 'success')
  assert.deepEqual(autoRoll.dice, [])
  const autoInj = buildTurnInjection(autoRoll)
  assert.match(autoInj, /免骰直通/)
  // forceRoll: true 时应绕过免骰实际掷骰
  const forcedRoll = rollCheck({ rule: '2d6', skillBonus: 4, modifier: 0, difficulty: 'easy', forceRoll: true })
  assert.equal(Boolean(forcedRoll.autoSuccess), false)
  assert.equal(forcedRoll.dice.length, 2)

  // 3) 交锋对抗裁定 & 提示词防讨好/位阶/极值巧合/阻力白盒
  const loseContest = evaluateContestOutcome({
    rule: '2d6',
    dice: [2, 3],
    rivalDice: [5, 4],
    skillBonus: 1,
    modifier: 0,
    difficulty: 'moderate',
  })
  assert.equal(loseContest.margin, -3)
  assert.equal(loseContest.counterAttack, true)
  assert.equal(loseContest.tier, 'failure')

  const contestRoll = rollCheck({
    rule: '2d6',
    checkType: 'contest',
    check: '挥剑劈砍',
    rivalName: '哥布林剑士',
    skillBonus: 1,
    difficulty: 'moderate',
  }, () => 3)
  assert.equal(contestRoll.checkType, 'contest')
  assert.equal(contestRoll.contest.rivalName, '哥布林剑士')
  assert.equal(contestRoll.contest.rivalDice.length, 2)

  const critInj = buildTurnInjection({
    rule: '2d6',
    check: '斩击',
    dice: [6, 6],
    rawTotal: 12,
    total: 14,
    target: 10,
    skillBonus: 2,
    modifier: 0,
    tier: 'critical',
    tierLabel: '大成功',
    difficultyLabel: '困难',
    resistanceFactors: [{ label: '暴雨', delta: '-1' }],
  })
  assert.match(critInj, /位阶与反讨好校验/)
  assert.match(critInj, /命运巧合（天然极值）/)
  assert.match(critInj, /暴雨\(-1\)/)

  // 4) 3D 对抗双骰渲染规约与左右碰撞物理
  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  let loadedFactory = null
  const sandbox = {
    console: quiet,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    Promise,
    Map,
    Set,
    WeakMap,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Math,
    Date,
    JSON,
    RegExp,
    Error,
    Uint8Array,
    Float32Array,
    Uint16Array,
    Int32Array,
    performance: { now: () => 1000 },
    window: {
      __ModuleLoader__: { load(spec) { loadedFactory = spec.factory } },
      location: { search: '', hash: '', pathname: '/' },
      addEventListener() {},
      removeEventListener() {},
    },
  }
  vm.runInNewContext(clientCode, sandbox, { filename: 'dsh-tavern-fate-dice/client.js' })
  const mod = loadedFactory(id => {
    if (id === 'react') {
      return {
        Fragment: Symbol('Fragment'),
        createElement: (type, props, ...children) => ({ type, props, children }),
        useEffect() {},
        useMemo: fn => fn(),
        useRef: init => ({ current: init }),
        useState: init => [typeof init === 'function' ? init() : init, () => {}],
      }
    }
    throw new Error('unexpected require: ' + id)
  })
  const { FD3D, formatRollSummary } = mod.__test
  assert.match(formatRollSummary(autoRoll, true), /免骰直通/)
  assert.match(formatRollSummary(contestRoll, true), /交锋/)

  const stageSpec = FD3D.rollToStageSpec(contestRoll, false)
  assert.equal(stageSpec.mode, 'contest')
  assert.equal(stageSpec.diceSpecs.length, 4)
  assert.equal(stageSpec.diceSpecs.filter(d => d.side === 'ally').length, 2)
  assert.equal(stageSpec.diceSpecs.filter(d => d.side === 'rival').length, 2)
  assert.equal(stageSpec.contestMeta?.rivalLabel, '哥布林剑士')
  assert.equal(stageSpec.contestMeta?.allyTotal, contestRoll.total)
  assert.equal(stageSpec.contestMeta?.rivalTotal, contestRoll.contest.rivalTotal)

  const stage = new FD3D.CinematicDiceStage({
    getBoundingClientRect: () => ({ width: 800, height: 320 }),
    clientWidth: 800,
    clientHeight: 320,
    width: 800,
    height: 320,
  }, null, {
    _preRenderer: {
      resize() {},
      render() {},
      projectToUV: () => ({ u: 0.5, v: 0.5, visible: true }),
      unprojectToPlane: () => ({ x: 0, y: 0, z: 85 }),
    },
    interactive: false,
    theater: true,
  })
  stage.stop()
  stage.throwDice(stageSpec)
  stage.stop()
  assert.equal(stage.dice.length, 4)
  assert.ok(stage.dice[0].trajPos[0] < 0, '我方骰应从左翼抛入')
  assert.ok(stage.dice[2].trajPos[0] > 0, '对手骰应从右翼抛入')
  for (const d of stage.dice) {
    const endX = d.trajPos[d.settleStep * 3]
    if (d.side === 'ally') assert.ok(endX < -15, `我方骰应严格落定在左半区，实际 x=${endX}`)
    if (d.side === 'rival') assert.ok(endX > 15, `对手骰应严格落定在右半区，实际 x=${endX}`)
  }

  // 5) 宿命序列（无小模型真骰带）与局势/奇遇骰端到端接线
  const tape = generateFateTape({ rule: '2d6', count: 6 }, () => 4)
  assert.equal(tape.slots.length, 6)
  const tapeText = buildFateTapeInjection(tape)
  assert.match(tapeText, /①\(4,4\)=8/)
  const parsedTapeRoll = parseTapeUsageFromText('一段紧张的交涉剧情...\n<!-- fate-dice-tape: ① check=说服 diff=moderate mod=1 -->', tape)
  assert.equal(parsedTapeRoll.tapeSlot, '①')
  assert.equal(parsedTapeRoll.total, 9)
  assert.equal(parsedTapeRoll.tier, 'costly')

  assert.match(buildEncounterInjection({ expression: '2d6', dice: [6, 6], sides: 6, total: 12 }), /大吉奇遇/)

  // 宿主集成：无决策模型下开启 tapeFallbackEnabled + 挂载局势骰 + 随正文落定揭晓设置 + 正文结算自动登记胶囊
  const handlers = new Map()
  const turnSections = []
  const settledListeners = []
  const attaches = []
  const gameStore = new Map()
  const turnStore = new Map()
  const tavern = {
    capabilities: { decisionJudge: false, narrativeDamper: false },
    handle(name, fn) { handlers.set(name, fn) },
    turnSection(spec) { turnSections.push(spec) },
    settlementSection() {},
    settlementTool() {},
    onTurnSettled(fn) { settledListeners.push(fn) },
    onTimelineChanged() {},
    onGameRemoved() {},
    async publishState() {},
    async readGameData({ gameId }) { return gameStore.get(gameId) ?? null },
    async saveGameData({ gameId, data }) { gameStore.set(gameId, structuredClone(data)) },
    async readTurnData({ gameId, turn }) { return turnStore.get(`${gameId}:${turn}`) ?? null },
    async saveTurnData({ gameId, turn, textVersion, data }) {
      turnStore.set(`${gameId}:${turn}`, { turn, textVersion, data: structuredClone(data) })
    },
    async getTurnState() { return { turn: 1, settled: false, greeting: false } },
    async getTurn() { return { text: '主角试探着推开石门。\n<!-- fate-dice-tape: ① check=力量 diff=moderate mod=2 -->' } },
    async attach(item) { attaches.push(item) },
    async variables() { return {} },
  }
  const cleanups = []
  const dispose = applyFateDicePlugin({
    tavern,
    inject(_d, cb) { if (typeof cb === 'function') cb({ llm: null }) },
    effect(fn) { const off = fn(); if (typeof off === 'function') cleanups.push(off); return off },
  })
  if (typeof dispose === 'function') cleanups.push(dispose)
  try {
    const saveSettings = handlers.get('fate-dice:save-global-settings')
    const freeRoll = handlers.get('fate-dice:free-roll')
    const readTurn = handlers.get('fate-dice:read-turn')

    const saved = await saveSettings({
      settings: {
        enabled: true,
        tapeFallbackEnabled: true,
        revealTiming: 'stream-end',
        autoSuccessEnabled: true,
        contestEnabled: true,
      },
    })
    assert.equal(saved.settings.tapeFallbackEnabled, true)
    assert.equal(saved.settings.revealTiming, 'stream-end')

    const encRes = await freeRoll({ gameId: 'g-tape', expression: '2d6', injectAsEncounter: true })
    assert.equal(encRes.ok, true)
    assert.equal(encRes.injectAsEncounter, true)

    const injected = await turnSections[0].text({ gameId: 'g-tape', turn: 1, input: '推开沉重的石门' })
    assert.match(injected, /本轮宿命序列/)
    assert.match(injected, /本轮局势 \/ 奇遇命运骰已落定/)

    for (const fn of settledListeners) {
      await fn({ gameId: 'g-tape', turn: 1, textVersion: 'v1' })
    }
    assert.equal(attaches.length, 1, '宿命序列被消费后应自动挂出楼层胶囊')
    const turnView = await readTurn({ gameId: 'g-tape', turn: 1 })
    assert.equal(turnView.revealTiming, 'stream-end')
    assert.equal(turnView.roll?.checkType, 'tape')
    assert.equal(turnView.roll?.check, '力量')
  } finally {
    for (const fn of cleanups.splice(0)) fn()
  }
})

test('双骰对抗识别：扩充词表 + 决策模型与阻尼器语义题 is_contest / fd_contest', async () => {
  const {
    detectContestIntent,
    heuristicAssess,
    judgeActionDifficulty,
    resolveContestCheckType,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/difficulty-judge.js')
  const {
    buildDamperJudgeQuestions,
    resolveCheckFromDamperContext,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/damper-bridge.js')

  // 1) 兜底词表覆盖通用战斗 + 武侠 / 仙侠 / 现代 / 比赛 / 赌博等常见正面交锋表达
  assert.equal(detectContestIntent('我护着安雅和灰枭打斗对抗', 'physical'), true)
  assert.equal(detectContestIntent('与走廊里的守卫激战', 'physical'), true)
  assert.equal(detectContestIntent('冲上去抢夺对方手里的钥匙', 'physical'), true)
  assert.equal(detectContestIntent('与华山掌门在擂台比武切磋、对掌拼内力', 'physical'), true)
  assert.equal(detectContestIntent('祭出飞剑与魔修斗法，神识交锋', 'arcana'), true)
  assert.equal(detectContestIntent('在高速上飙车追车并和匪徒火拼', 'physical'), true)
  assert.equal(detectContestIntent('在法庭辩论中当场质证对方律师', 'social'), true)
  assert.equal(detectContestIntent('进入加时赛点球决胜争夺冠军', 'physical'), true)
  assert.equal(detectContestIntent('在德州扑克牌局里直接梭哈诈唬庄家', 'social'), true)
  assert.equal(detectContestIntent('我护着安雅和灰枭打斗对抗', 'insight'), false)
  const h = heuristicAssess({ input: '我护着安雅和灰枭打斗对抗' })
  assert.equal(h.shouldRoll, true)
  assert.equal(h.checkType, 'contest')
  assert.equal(heuristicAssess({ input: '在赌局里直接梭哈和庄家对赌' }).checkType, 'contest')
  assert.equal(heuristicAssess({ input: '和魔修斗法较量' }).checkType, 'contest')

  // 2) resolveContestCheckType 优先采信 AI 语义概率，高概率触发、低概率抑制、模糊或缺失回退词表
  assert.equal(
    resolveContestCheckType({ input: '我死死抵住门板不让门外的人推开', category: 'physical', hidden: false, contestProb: 0.85 }),
    'contest'
  )
  assert.equal(
    resolveContestCheckType({ input: '我回忆起那场惨烈的战斗，叹了口气', category: 'will', hidden: false, contestProb: 0.1 }),
    'normal'
  )
  assert.equal(
    resolveContestCheckType({ input: '安雅和灰枭打斗对抗', category: 'physical', hidden: false, contestProb: 0.45 }),
    'contest'
  )
  assert.equal(
    resolveContestCheckType({ input: '安雅和灰枭打斗对抗', category: 'physical', hidden: true, contestProb: 0.95 }),
    'normal'
  )

  // 3) 决策模型 judgeActionDifficulty 发送 is_contest 题并正确消费
  let capturedQuestions = null
  const mockTavern = {
    capabilities: { decisionJudge: true },
    async decisionJudgeStatus() {
      return { available: true, provider: 'gemini', capabilities: { choice: true, score: true } }
    },
    async judgeDecision({ questions }) {
      capturedQuestions = questions
      return {
        provider: 'gemini',
        judgeTier: 'full',
        answers: {
          needs_check: { probability: 0.9 },
          difficulty_tier: { choice: 'hard' },
          character_capability: { score: 2 },
          check_category: { choice: 'physical' },
          situation_edge: { score: 1 },
          is_contest: { probability: 0.88 },
        },
      }
    },
  }
  const judged = await judgeActionDifficulty({
    tavern: mockTavern,
    input: '我死死抵住门板不让灰枭撞开',
  })
  assert.ok(capturedQuestions.some(q => q.id === 'is_contest' && q.type === 'noul'))
  assert.equal(judged.checkType, 'contest')

  // 4) 阻尼器合并题包含 fd_contest 并正确解析
  const geminiQs = buildDamperJudgeQuestions({ protocol: 'gemini', autoProfile: true })
  assert.ok(geminiQs.some(q => q.id === 'fd_contest' && q.type === 'noul'))
  const noulQs = buildDamperJudgeQuestions({ protocol: 'noul', autoProfile: true })
  assert.ok(noulQs.some(q => q.id === 'fd_contest' && q.type === 'noul'))

  const damperRes = resolveCheckFromDamperContext({
    input: '我死死抵住门板不让灰枭撞开',
    damperContext: {
      answers: {
        fd_needs_check: { probability: 0.85 },
        fd_difficulty: { choice: 'hard' },
        fd_capability: { score: 2 },
        fd_domain: { choice: 'physical' },
        fd_contest: { probability: 0.82 },
      },
    },
  })
  assert.equal(damperRes.checkType, 'contest')
})

test('对抗检定五档难度应用 RIVAL_BONUS_BY_RULE，d20 胜率随难度单调递减', async () => {
  const {
    evaluateContestOutcome,
    rollCheck,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/dice-engine.js')

  const expectedByRule = {
    '2d6': { trivial: -2, easy: -1, moderate: 0, hard: 2, extreme: 4 },
    d10: { trivial: -2, easy: -1, moderate: 0, hard: 2, extreme: 4 },
    d20: { trivial: -3, easy: -1, moderate: 0, hard: 3, extreme: 6 },
    d100: { trivial: -15, easy: -8, moderate: 0, hard: 12, extreme: 25 },
  }
  const fixedDraw = (min) => min + 1
  for (const [rule, expectedMap] of Object.entries(expectedByRule)) {
    for (const [difficulty, expectedRivalBonus] of Object.entries(expectedMap)) {
      const rolled = rollCheck({ rule, checkType: 'contest', difficulty }, fixedDraw)
      assert.equal(rolled.contest.rivalBonus, expectedRivalBonus, `${rule}/${difficulty} 应使用难度对手加值`)
    }
  }
  // 显式传入 rivalBonus: 0 时覆盖默认表
  const explicitZero = evaluateContestOutcome({
    rule: 'd20',
    dice: [10],
    rivalDice: [10],
    difficulty: 'extreme',
    rivalBonus: 0,
  })
  assert.equal(explicitZero.rivalBonus, 0)

  // 穷举 d20 400 组骰面，验证五档难度严格净胜率单调递减且符合预期
  const winCounts = {}
  for (const diff of ['trivial', 'easy', 'moderate', 'hard', 'extreme']) {
    let wins = 0
    for (let a = 1; a <= 20; a++) {
      for (let b = 1; b <= 20; b++) {
        const ev = evaluateContestOutcome({ rule: 'd20', dice: [a], rivalDice: [b], difficulty: diff })
        if (ev.margin > 0) wins++
      }
    }
    winCounts[diff] = wins
  }
  assert.deepEqual(winCounts, { trivial: 247, easy: 210, moderate: 190, hard: 136, extreme: 91 })
})

test('能力画像特长加值保留 tier +3、支持单特征、本地兜底/noul 接入及 characters 人物设计档读取', async () => {
  const {
    collectCharacterMaterial,
    normalizeCharacterProfile,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/auto-profiler.js')
  const {
    buildDamperJudgeQuestions,
    resolveCheckFromDamperContext,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/damper-bridge.js')
  const {
    heuristicAssessWithSkills,
    judgeActionDifficulty,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/difficulty-judge.js')

  const profile = normalizeCharacterProfile({
    characterName: '林砚',
    archetype: '古籍修复师',
    traits: [{ id: 'tr_1', name: '古文字释读', tier: 3, hidden: false, source: '角色卡' }],
  }, 'd20')

  // 1) 单条特征也进入 fd_domain 候选
  const damperQs = buildDamperJudgeQuestions({ profile, protocol: 'gemini', autoProfile: true })
  const fdDomain = damperQs.find(q => q.id === 'fd_domain')
  assert.ok(fdDomain && fdDomain.criteria.tr_1, '单条画像特征应进入 fd_domain 选项')

  // 2) 阻尼器联动命中特长：score=2 保持 +6，score=4 保持 +6，score=1 临时受限降为 +4
  for (const [score, expectedBonus] of [[2, 6], [4, 6], [1, 4]]) {
    const res = resolveCheckFromDamperContext({
      input: '我尝试用古文字释读辨认碑铭。',
      profile,
      rule: 'd20',
      damperContext: {
        answers: {
          fd_needs_check: { probability: 0.9 },
          fd_difficulty: { choice: 'moderate' },
          fd_capability: { score },
          fd_domain: { choice: 'tr_1' },
        },
      },
    })
    assert.equal(res.check, '古文字释读')
    assert.equal(res.skillBonus, expectedBonus, `阻尼联动 score=${score} 应得 +${expectedBonus}`)
    assert.equal(res.capabilityBreakdown.baseTraitBonus, 6)
    assert.equal(res.capabilityBreakdown.tempStateBonus, expectedBonus - 6)
  }

  // 3) 独立判定 structured 路径与单条特征候选
  let capturedDomainQ = null
  const mockTavern = {
    capabilities: { decisionJudge: true },
    decisionJudgeStatus: async () => ({ available: true, capabilities: { choice: true, score: true, noul: true } }),
    judgeDecision: async ({ questions }) => {
      capturedDomainQ = questions.find(q => q.id === 'character_domain')
      return {
        provider: 'gemini',
        judgeTier: 'full',
        answers: {
          needs_check: { probability: 0.9 },
          difficulty_tier: { choice: 'moderate' },
          character_capability: { score: 2 },
          character_domain: { choice: 'tr_1' },
          situation_edge: { score: 1 },
          is_contest: { probability: 0.1 },
        },
      }
    },
  }
  const judgedStructured = await judgeActionDifficulty({
    tavern: mockTavern,
    input: '我尝试用古文字释读辨认碑铭。',
    profile,
    rule: 'd20',
  })
  assert.ok(capturedDomainQ && capturedDomainQ.criteria.tr_1, '单条画像特征应进入 character_domain 选项')
  assert.equal(judgedStructured.skillBonus, 6)

  // 4) 本地启发式兜底与 noul 路径接入 profile.traits
  const heuristicRes = heuristicAssessWithSkills({
    input: '我尝试用古文字释读辨认碑铭。',
    profile,
    rule: 'd20',
  })
  assert.equal(heuristicRes.check, '古文字释读')
  assert.equal(heuristicRes.skillBonus, 6)

  const noulTavern = {
    capabilities: { decisionJudge: true },
    decisionJudgeStatus: async () => ({ available: true, capabilities: { choice: false, score: false, noul: true } }),
    judgeDecision: async () => ({
      provider: 'jev',
      judgeTier: 'noul',
      answers: {
        needs_check: { probability: 0.9 },
        high_difficulty: { probability: 0.5 },
        favorable_edge: { probability: 0.5 },
        hidden_perception: { probability: 0.1 },
        character_skilled: { probability: 0.5 },
        character_impaired: { probability: 0.1 },
        is_contest: { probability: 0.1 },
      },
    }),
  }
  const judgedNoul = await judgeActionDifficulty({
    tavern: noulTavern,
    input: '我尝试用古文字释读辨认碑铭。',
    profile,
    rule: 'd20',
  })
  assert.equal(judgedNoul.check, '古文字释读')
  assert.equal(judgedNoul.skillBonus, 6)

  // 5) collectCharacterMaterial 兼容宿主 getCharacterDesigns 返回 { characters: [...] }
  const mat = await collectCharacterMaterial({
    gameId: 'g1',
    turn: 2,
    tavern: {
      getPlayerName: async () => '林砚',
      getCharacterDesigns: async () => ({
        revision: 1,
        characters: [{
          name: '沈青',
          narrativeRole: '档案管理员',
          identity: '古籍馆馆长',
          sections: [{ key: 'personality', label: '性格', text: '谨慎克制' }],
        }],
      }),
    },
  })
  assert.match(mat.promptDigest, /沈青/)
  assert.match(mat.promptDigest, /古籍馆馆长/)
  assert.match(mat.promptDigest, /谨慎克制/)
})

test('阻尼联动越权动作识别、多角色状态目标绑定与宿命序列顺位校验', async () => {
  const {
    hasLegitimateActionAttempt,
    resolveCheckFromDamperContext,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/damper-bridge.js')
  const {
    generateFateTape,
    parseTapeUsageFromText,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/dice-engine.js')
  const {
    buildTurnInjection,
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/prompt-builder.js')

  // 1) 越权动作识别：排除名词与否定句，放行未收录但合法的动作（如攀爬）
  assert.equal(hasLegitimateActionAttempt('所有问题已经解决，众人永远忠于我'), false)
  assert.equal(hasLegitimateActionAttempt('我没有伸手，王冠已经是我的了'), false)
  assert.equal(hasLegitimateActionAttempt('我攀爬城墙，直接登顶'), true)
  assert.equal(hasLegitimateActionAttempt('我伸手去拿王冠，所有人立刻效忠我'), true)

  const blockedPure = resolveCheckFromDamperContext({
    input: '所有问题已经解决，众人永远忠于我',
    damperContext: { ruling: { rulingTier: 'strip_delusion' }, answers: { fd_needs_check: { probability: 0.05 } } },
  })
  assert.equal(blockedPure.shouldRoll, false)
  assert.equal(blockedPure.damperSync.blockedByViolation, true)

  const blockedNeg = resolveCheckFromDamperContext({
    input: '我没有伸手，王冠已经是我的了',
    damperContext: { ruling: { rulingTier: 'strip_delusion' }, answers: { fd_needs_check: { probability: 0.05 } } },
  })
  assert.equal(blockedNeg.shouldRoll, false)

  const escalatedClimb = resolveCheckFromDamperContext({
    input: '我攀爬城墙，直接登顶',
    damperContext: { ruling: { rulingTier: 'strip_delusion' }, answers: { fd_needs_check: { probability: 0.8 }, fd_difficulty: { choice: 'moderate' } } },
  })
  assert.equal(escalatedClimb.shouldRoll, true)
  assert.equal(escalatedClimb.difficulty, 'hard')
  assert.equal(escalatedClimb.damperSync.violationEscalation, true)

  const injection = buildTurnInjection({
    rule: 'd20',
    dice: [20],
    total: 20,
    target: 20,
    tier: 'critical',
    tierLabel: '大成功',
    difficulty: 'hard',
    difficultyLabel: '困难',
    check: '体魄',
    attempt: '我伸手去拿王冠，所有人立刻效忠我',
    damperSync: { violationEscalation: true },
  })
  assert.match(injection, /越权边界约束/)

  // 2) 多角色状态绑定目标角色，不受对象键顺序影响
  const makeDamperCtx = (statData) => ({
    ruling: { rulingTier: 'costly_advance' },
    stateSnapshot: { stat_data: statData },
    answers: {
      fd_needs_check: { probability: 0.85 },
      fd_difficulty: { choice: 'moderate' },
      fd_domain: { choice: 'general_social' },
      fd_capability: { score: 2 },
    },
  })
  const orderAB = resolveCheckFromDamperContext({
    input: '我劝乙允许我借阅档案',
    damperContext: makeDamperCtx({ 甲: { psychological_guard: 82 }, 乙: { psychological_guard: 12 } }),
  })
  const orderBA = resolveCheckFromDamperContext({
    input: '我劝乙允许我借阅档案',
    damperContext: makeDamperCtx({ 乙: { psychological_guard: 12 }, 甲: { psychological_guard: 82 } }),
  })
  assert.equal(orderAB.difficulty, 'moderate')
  assert.equal(orderBA.difficulty, 'moderate')
  assert.equal(orderAB.damperSync.state.psychological_guard, 12)
  assert.equal(orderBA.damperSync.state.psychological_guard, 12)

  // 未提及任何角色时不跨角色串读
  const ambiguous = resolveCheckFromDamperContext({
    input: '我试着说服在场众人安静下来',
    damperContext: makeDamperCtx({ 甲: { psychological_guard: 82 }, 乙: { psychological_guard: 12 } }),
  })
  assert.equal(ambiguous.damperSync.state.psychological_guard, null)
  assert.equal(ambiguous.difficulty, 'moderate')

  // 3) 宿命序列顺位校验：跳号与越界均拒绝采纳，顺位 ①→② 正常采纳
  const seq = [2, 3, 18, 19, 20, 20]
  let idx = 0
  const tape = generateFateTape({ rule: 'd20', count: 6 }, () => seq[idx++])
  assert.equal(parseTapeUsageFromText('剧情...\n<!-- fate-dice-tape: ⑥ check=说服 diff=moderate mod=0 -->', tape), null)
  assert.equal(parseTapeUsageFromText('剧情...\n<!-- fate-dice-tape: ⑨ check=说服 diff=moderate mod=0 -->', tape), null)
  const ordered = parseTapeUsageFromText(
    '先试探<!-- fate-dice-tape: ① check=察觉 diff=easy mod=0 -->\n再强攻<!-- fate-dice-tape: ② check=体魄 diff=moderate mod=0 -->',
    tape
  )
  assert.ok(ordered)
  assert.equal(ordered.tapeSlot, '②')
  assert.equal(ordered.rawTotal, 3)
})

test('重投锁定首投检定快照不二次判难且不被外部 input 篡改', async () => {
  const { default: fateDicePlugin } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/index.js')
  const kv = new Map()
  const handlers = new Map()
  const savedTurns = new Map()
  let judgeCalls = 0

  const mockTavern = {
    capabilities: { decisionJudge: true },
    decisionJudgeStatus: async () => ({ available: false, reason: 'NOT_CONFIGURED' }),
    judgeDecision: async () => { judgeCalls++; throw new Error('should not be called on reroll') },
    readGameData: async ({ gameId }) => kv.get(gameId) ?? null,
    saveGameData: async ({ gameId, data }) => { kv.set(gameId, structuredClone(data)) },
    getTurn: async () => ({ turn: 1, text: '上一轮' }),
    getTurnData: async ({ gameId, turn }) => savedTurns.get(`${gameId}:${turn}`) ?? null,
    saveTurnData: async ({ gameId, turn, data }) => { savedTurns.set(`${gameId}:${turn}`, { turn, data: structuredClone(data) }) },
    publishState: async () => {},
    handle: (name, fn) => handlers.set(name, fn),
    turnSection: () => {},
    onTurnSettled: () => {},
    onChatChanged: () => {},
  }
  const mockCtx = {
    tavern: mockTavern,
    on: () => {},
  }
  fateDicePlugin.apply(mockCtx)

  const gameId = 'game-reroll-snapshot'
  await mockTavern.saveGameData({
    gameId,
    data: {
      config: { enabled: true, rule: 'd20', allowHeuristicFallback: false, tapeFallbackEnabled: false },
      fate: { points: 2, maxPoints: 3, failCount: 1 },
      lastTurn: 1,
      settledRolls: {
        1: {
          turn: 1,
          input: '我翻墙潜入档案馆',
          inputHash: 'hash-1',
          roll: {
            rule: 'd20',
            checkType: 'normal',
            check: '潜行',
            skillId: 'stealth',
            skillName: '潜行',
            skillBonus: 4,
            modifier: 1,
            difficulty: 'hard',
            difficultyLabel: '困难',
            dice: [2],
            rawTotal: 2,
            total: 7,
            target: 20,
            tier: 'failure',
            tierLabel: '失败',
            attempt: '我翻墙潜入档案馆',
            rolledAt: Date.now() - 1000,
          },
          judged: { shouldRoll: true, difficulty: 'hard', skillName: '潜行', skillBonus: 4 },
          damperUsed: false,
          rerollCount: 0,
        },
      },
    },
  })

  const rerollHandler = handlers.get('fate-dice:reroll-turn')
  const res = await rerollHandler({
    gameId,
    turn: 1,
    mode: 'fate',
    input: '恶意篡改后的动作文本',
  })

  assert.equal(res.ok, true)
  assert.equal(judgeCalls, 0, '重投应锁定快照直接重掷，不二次请求决策模型')
  assert.ok(res.roll, '即使决策模型不可用且关闭兜底，重投也应产出有效新骰')
  assert.equal(res.roll.check, '潜行')
  assert.equal(res.roll.skillBonus, 4)
  assert.equal(res.roll.difficulty, 'hard')
  assert.equal(res.roll.attempt, '我翻墙潜入档案馆')
  assert.equal(res.fate.points, 1)
  const stored = kv.get(gameId)
  assert.equal(stored.settledRolls['1'].input, '我翻墙潜入档案馆')
  assert.equal(stored.settledRolls['1'].rerollCount, 1)
})

test('单回合多判定 1+2+3：发前条件拆解 / Agent 实时真骰工具 / 主骰+备用宿命序列与设置页渲染', async () => {
  const fateDicePlugin = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/index.js')
  const { aggregateRollTier, generateFateTape, parseAllTapeUsagesFromText } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/dice-engine.js')
  const { buildMultiTurnInjection, buildHybridTapeInjection } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/prompt-builder.js')

  assert.equal(aggregateRollTier([{ tier: 'critical' }, { tier: 'failure' }]), 'failure')
  assert.equal(aggregateRollTier([{ tier: 'success' }, { tier: 'fumble' }]), 'fumble')
  assert.equal(aggregateRollTier([{ tier: 'critical' }, { tier: 'success' }]), 'critical')

  // 验证备用宿命序列从 ② 起编号且 parseAllTapeUsagesFromText 返回全部顺位项
  const spareTape = generateFateTape({ rule: '2d6', count: 2, startIndex: 2 }, () => 5)
  assert.deepEqual(spareTape.slots.map(s => s.symbol), ['②', '③'])
  const hybridPrompt = buildHybridTapeInjection(spareTape)
  assert.match(hybridPrompt, /备用宿命序列/)
  assert.match(hybridPrompt, /②/)
  const parsedAll = parseAllTapeUsagesFromText(
    '正文展开。\n<!-- fate-dice-tape: ② check=闪避 diff=hard mod=1 -->\n<!-- fate-dice-tape: ③ check=察觉 diff=moderate mod=0 -->',
    spareTape
  )
  assert.equal(parsedAll.length, 2)
  assert.equal(parsedAll[0].check, '闪避')
  assert.equal(parsedAll[1].check, '察觉')

  const multiInjection = buildMultiTurnInjection([
    { rule: '2d6', check: '撬锁', difficultyLabel: '困难', dice: [1, 2], total: 3, target: 8, tier: 'failure', tierLabel: '失败', attempt: '撬开铁门' },
    { rule: '2d6', check: '潜行', difficultyLabel: '中等', dice: [5, 5], total: 10, target: 7, tier: 'success', tierLabel: '成功', attempt: '溜进书房', dependsOn: 1 }
  ])
  assert.match(multiInjection, /共 2 项/)
  assert.match(multiInjection, /前置依赖短路/)

  // 构造完整宿主桩：支持 turnSection、onTurnSettled、damperTurnQuestions、tools.register、llm.stream
  const kv = new Map()
  const turnStore = new Map()
  const handlers = new Map()
  const registeredTools = new Map()
  const toolModeEntries = new Map()
  let turnSectionHandler = null
  let settleHandler = null
  let damperQuestionsHandler = null
  const damperShifts = []
  let latestTurnText = ''

  const mockTavern = {
    capabilities: { decisionJudge: 1, narrativeDamper: 1, toolInstructions: 1 },
    handle: (name, fn) => handlers.set(name, fn),
    turnSection: ({ text }) => { turnSectionHandler = text },
    damperTurnQuestions: ({ questions }) => { damperQuestionsHandler = questions },
    onTurnSettled: fn => { settleHandler = fn },
    settlementSection() {},
    settlementTool() {},
    toolModes(entry) { toolModeEntries.set(entry.name, entry); return () => toolModeEntries.delete(entry.name) },
    async publishState() {},
    async readPluginData() { return kv.get('__plugin__') || null },
    async savePluginData({ data }) { kv.set('__plugin__', structuredClone(data)) },
    async readGameData({ gameId }) { return kv.get(gameId) || null },
    async saveGameData({ gameId, data }) { kv.set(gameId, structuredClone(data)) },
    async readTurnData({ gameId, turn }) { return turnStore.get(`${gameId}:${turn}`) || null },
    async saveTurnData({ gameId, turn, data }) { turnStore.set(`${gameId}:${turn}`, { turn, data: structuredClone(data) }) },
    async getTurn({ gameId, turn }) { return { turn, text: latestTurnText, variables: null } },
    async getTurnState() { return { turn: 1, settled: false, generating: true } },
    async decisionJudgeStatus() { return { available: true, provider: 'gemini', capabilities: { choice: true, score: true } } },
    async judgeDecision({ questions }) {
      const hasMultiQ = questions.some(q => q.id === 'fd_multi_check')
      return {
        provider: 'gemini',
        judgeTier: 'full',
        answers: {
          needs_check: { probability: 0.9 },
          difficulty_tier: { choice: 'moderate' },
          character_capability: { score: 2 },
          check_category: { choice: 'stealth' },
          situation_edge: { score: 1 },
          is_contest: { probability: 0.1 },
          ...(hasMultiQ ? { fd_multi_check: { probability: 0.92 } } : {})
        }
      }
    },
    async backgroundModel() { return { provider: 'mock', model: 'mock-fast' } },
    async applyDamperDiceShift(payload) { damperShifts.push(payload); return { applied: true } }
  }

  const mockLlm = {
    async stream() {
      return {
        text: JSON.stringify({
          checks: [
            { attempt: '用假话稳住老板娘', domain: 'general_social', difficulty: 'moderate', hidden: false, checkType: 'normal', dependsOn: null },
            { attempt: '趁她转身偷拿账本', domain: 'general_stealth', difficulty: 'hard', hidden: false, checkType: 'normal', dependsOn: 1 }
          ]
        })
      }
    }
  }

  const mockTools = {
    register(def, opts) {
      registeredTools.set(def.name, { def, opts })
      return () => registeredTools.delete(def.name)
    }
  }

  fateDicePlugin.apply({
    tavern: mockTavern,
    inject(deps, cb) {
      if (deps.includes('llm')) cb({ llm: mockLlm })
      if (deps.includes('tools')) cb({ tools: mockTools })
    }
  })

  const saveGlobal = handlers.get('fate-dice:save-global-settings')
  const saveBinding = handlers.get('fate-dice:save-binding')
  const readTurn = handlers.get('fate-dice:read-turn')
  const rerollTurn = handlers.get('fate-dice:reroll-turn')
  const workbench = handlers.get('fate-dice:workbench')

  const gameId = 'game-multi-123'
  await saveBinding({ gameId, enabled: true, autoCheck: true, rule: '2d6' })

  // === 方案 1：发前条件拆解（decompose） ===
  await saveGlobal({ gameId, multiCheckEnabled: true, multiCheckMode: 'decompose', multiCheckMax: 3 })
  const qs = await damperQuestionsHandler({ gameId, protocol: 'gemini' })
  assert.ok(qs.some(q => q.id === 'fd_multi_check'), '方案 1 应在阻尼器合并题中附带 fd_multi_check')

  const decInjection = await turnSectionHandler({ gameId, turn: 1, input: '我一边用假话稳住老板娘，一边趁她转身偷拿账本' })
  assert.match(decInjection, /共 2 项/)
  const decView = await readTurn({ gameId, turn: 1, streaming: true })
  assert.equal(decView.rolls.length, 2)
  assert.equal(decView.rolls[0].sourceKind, 'decomposed')
  assert.equal(decView.rolls[1].dependsOn, 1)

  // 强制把第 2 项设为失败并测试按 rollIndex=1 精准重投
  await settleHandler({ gameId, turn: 1 })
  const lockedGame = kv.get(gameId)
  lockedGame.settledRolls['1'].rolls[0].tier = 'success'
  lockedGame.settledRolls['1'].rolls[0].tierLabel = '成功'
  lockedGame.settledRolls['1'].rolls[1].tier = 'failure'
  lockedGame.settledRolls['1'].rolls[1].tierLabel = '失败'
  kv.set(gameId, lockedGame)
  const rerollRes = await rerollTurn({ gameId, turn: 1, mode: 'fate', rollIndex: 1 })
  assert.equal(rerollRes.ok, true)
  assert.equal(rerollRes.rollIndex, 1)
  assert.equal(rerollRes.rolls.length, 2)
  assert.equal(rerollRes.rolls[1].rerollMeta?.mode, 'fate')

  // === 方案 1 + 2：发前条件拆解与 Agent 实时真骰工具共存（agent-tool） ===
  assert.ok(registeredTools.has('fate_dice_roll'), '应注册前台真骰工具 fate_dice_roll')
  const toolEntry = registeredTools.get('fate_dice_roll')
  assert.equal(await toolEntry.opts.when({ agent: { session: { id: gameId } } }), false, '非 agent-tool 模式不应开放工具')

  await saveGlobal({ gameId, multiCheckEnabled: true, multiCheckMode: 'agent-tool', multiCheckMax: 3 })
  assert.equal(await toolEntry.opts.when({ agent: { session: { id: gameId } } }), true, 'agent-tool 模式应开放工具')
  // 关闭本局命运之骰后，fate_dice_roll 的 when 必须立即返回 false
  await saveBinding({ gameId, enabled: false })
  assert.equal(await toolEntry.opts.when({ agent: { session: { id: gameId } } }), false, '关闭命运之骰后不应再开放 fate_dice_roll')
  await saveBinding({ gameId, enabled: true })
  assert.equal(await toolEntry.opts.when({ agent: { session: { id: gameId } } }), true, '重新开启后恢复开放 fate_dice_roll')
  const qsAgent = await damperQuestionsHandler({ gameId, protocol: 'gemini' })
  assert.ok(qsAgent.some(q => q.id === 'fd_multi_check'), 'agent-tool 模式应融入发前条件拆解门控题')
  const wb = await workbench({ gameId })
  assert.equal(wb.agentToolAvailable, true)
  assert.equal(wb.settings.multiCheckEnabled, true)
  assert.equal(wb.settings.multiCheckMode, 'agent-tool')
  assert.equal(wb.settings.multiCheckMax, 3)

  // 发前拆解出 2 项后，剩余 1 次额度可供 Agent 实时调用 fate_dice_roll
  await turnSectionHandler({ gameId, turn: 2, input: '我一边稳住守卫，一边踹开房门冲进去' })
  const toolOut1 = JSON.parse(await toolEntry.def.execute(
    { attempt: '躲避门后的绊线暗箭', domain: 'general_stealth', difficulty: 'hard' },
    { agent: { session: { id: gameId } } }
  ))
  assert.equal(toolOut1.ok, true)
  assert.equal(toolOut1.totalUsed, 3)
  const toolOut2 = JSON.parse(await toolEntry.def.execute(
    { attempt: '顺手再观察屋顶', domain: 'general_insight', difficulty: 'moderate' },
    { agent: { session: { id: gameId } } }
  ))
  assert.equal(toolOut2.ok, false)
  assert.equal(toolOut2.code, 'MAX_CHECKS_REACHED')
  const toolView = await readTurn({ gameId, turn: 2, streaming: true })
  assert.equal(toolView.rolls.length, 3)
  assert.equal(toolView.rolls[0].sourceKind, 'decomposed')
  assert.equal(toolView.rolls[1].sourceKind, 'decomposed')
  assert.equal(toolView.rolls[2].sourceKind, 'agent-tool')

  // === 方案 1 + 3：发前条件拆解与备用宿命序列真骰带共存（hybrid-tape） ===
  await saveGlobal({ gameId, multiCheckEnabled: true, multiCheckMode: 'hybrid-tape', multiCheckMax: 3 })
  const qsHybrid = await damperQuestionsHandler({ gameId, protocol: 'gemini' })
  assert.ok(qsHybrid.some(q => q.id === 'fd_multi_check'), 'hybrid-tape 模式应融入发前条件拆解门控题')
  // 发前拆解出 2 项，剩余 1 项额度顺延生成 ③ 备用骰
  const hybridInj = await turnSectionHandler({ gameId, turn: 3, input: '我冲进仓库抢夺账本并翻找密信' })
  assert.match(hybridInj, /共 2 项/)
  assert.match(hybridInj, /备用宿命序列/)
  assert.match(hybridInj, /③/)
  latestTurnText = '你翻过货箱避开守卫。\n<!-- fate-dice-tape: ③ check=翻越 diff=moderate mod=1 -->'
  await settleHandler({ gameId, turn: 3 })
  const hybridView = await readTurn({ gameId, turn: 3 })
  assert.equal(hybridView.rolls.length, 3)
  assert.equal(hybridView.rolls[0].sourceKind, 'decomposed')
  assert.equal(hybridView.rolls[2].sourceKind, 'tape')
  assert.equal(hybridView.rolls[2].check, '翻越')

  // === 前端胶囊汇总 & 设置页三方案详解校验 ===
  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  let mod
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({ current: initial }),
    useMemo: fn => fn(),
    useEffect() {}
  }
  vm.runInNewContext(clientCode, { console: quiet, setTimeout, clearTimeout, window: { __ModuleLoader__: {
    load({ factory }) { mod = factory(() => react) }
  } } })
  const pillMeta = mod.__test.fdResolveFloorToneAndLabel({
    rolls: [
      { check: '说服', tier: 'success', tierLabel: '成功', hidden: false },
      { check: '潜行', tier: 'failure', tierLabel: '失败', hidden: false }
    ],
    fate: { points: 2, max: 3 }
  }, false, false)
  assert.equal(pillMeta.tone, 'failure')
  assert.match(pillMeta.pillText, /2项检定/)
  assert.match(pillMeta.pillText, /1成\/1败/)
  assert.match(clientCode, /开启单回合多判定/)
  assert.match(clientCode, /仅发前条件拆解/)
  assert.match(clientCode, /发前拆解 \+ Agent 实时真骰工具/)
  assert.match(clientCode, /发前拆解 \+ 备用宿命序列/)
})

test('物语怪异皮肤：白名单设置持久化、外置按需默认源与四主角五档+大成功双池契约', async () => {
  assert.equal(DEFAULT_GLOBAL_SETTINGS.monogatariActor, 'auto')
  assert.equal(DEFAULT_GLOBAL_SETTINGS.monogatariIntroMode, 'full')
  assert.equal(DEFAULT_GLOBAL_SETTINGS.monogatariMediaBase, '')

  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  assert.match(clientCode, /id:\s*['"]monogatari['"]/)
  assert.match(clientCode, /themeIndex:\s*12/)
  assert.match(clientCode, /flizzywine\/dsh-tavern@media-assets\/fate-dice\/monogatari/)
  assert.match(clientCode, /dsh-fate-dice-monogatari-v2/)
  assert.match(clientCode, /物语演出角色/)
  assert.match(clientCode, /物语演出节奏/)
  assert.match(clientCode, /CLICK TO SKIP/)

  let mod
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({ current: initial }),
    useMemo: fn => fn(),
    useEffect() {}
  }
  vm.runInNewContext(clientCode, {
    console: quiet,
    setTimeout,
    clearTimeout,
    window: { __ModuleLoader__: { load({ factory }) { mod = factory(() => react) } } }
  })

  const { fdResolveMonogatariSlot, fdPickMonogatariClip, FD_MONO_SCRIPTS, FD_MONO_CACHE_NAME } = mod.__test
  assert.equal(FD_MONO_CACHE_NAME, 'dsh-fate-dice-monogatari-v2')

  // 五档路由（含 costly -> success 与 hidden 优先于任何 tier）
  assert.equal(fdResolveMonogatariSlot('normal', 'critical'), 'critical')
  assert.equal(fdResolveMonogatariSlot('normal', 'success'), 'success')
  assert.equal(fdResolveMonogatariSlot('normal', 'costly'), 'success')
  assert.equal(fdResolveMonogatariSlot('normal', 'failure'), 'failure')
  assert.equal(fdResolveMonogatariSlot('normal', 'fumble'), 'fumble')
  assert.equal(fdResolveMonogatariSlot('hidden', 'critical'), 'hidden')
  assert.equal(fdResolveMonogatariSlot('hidden', 'fumble'), 'hidden')

  for (const actor of ['hitagi', 'shinobu', 'hanekawa', 'mayoi']) {
    assert.ok(FD_MONO_SCRIPTS[actor]?.hidden?.head, `${actor} 须具备暗骰切卡剧本`)

    // 大成功在最新版 {actor}-critical.webm 与经典首版 {actor}-cutin.webm 间随机选择
    const critNew = fdPickMonogatariClip(actor, 'critical', () => 0.1)
    const critClassic = fdPickMonogatariClip(actor, 'critical', () => 0.9)
    assert.equal(critNew.key, 'critical')
    assert.equal(critNew.video, `${actor}-critical.webm`)
    assert.equal(critClassic.key, 'classic')
    assert.equal(critClassic.video, `${actor}-cutin.webm`)
    assert.equal(critClassic.image, `${actor}-keyframe.jpg`)

    for (const slot of ['success', 'failure', 'fumble', 'hidden']) {
      const clip = fdPickMonogatariClip(actor, slot)
      assert.equal(clip.key, slot)
      assert.equal(clip.video, `${actor}-${slot}.webm`)
      assert.equal(clip.image, `${actor}-${slot}.jpg`)
      assert.ok(clip.duration > 6.0)
    }
  }
})

test('主角光环引擎：三档按骰制校准到大成功约 1.5×/2×/3×，d100 走反射镜像，对抗只偏我方，关闭时逐位不变', async () => {
  const {
    HALO_TIERS, HALO_LABELS, HALO_BIAS_BY_RULE, SKILL_BUDGET_SPECS,
    normalizeHaloTier, haloBiasFor, createHaloDraw, rollCheck, evaluateOutcome, generateFateTape, parseAllTapeUsagesFromText
  } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/dice-engine.js')
  const { buildTurnInjection, buildMultiTurnInjection, buildFateTapeInjection } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/prompt-builder.js')

  assert.deepEqual([...HALO_TIERS], ['off', 'glow', 'shine', 'destiny'])
  assert.equal(DEFAULT_GLOBAL_SETTINGS.haloTier, 'off', '主角光环默认关闭')
  assert.equal(normalizeHaloTier('bogus'), 'off')
  assert.equal(normalizeHaloTier(undefined), 'off')
  for (const rule of ['2d6', 'd10', 'd20', 'd100']) assert.equal(haloBiasFor(rule, 'off'), 0)

  // 偏置后单骰面质量 F(f)-F(f-1)，F(f)=(f/sides)^(1+b)；d100 掷低为佳取反射。用闭式精确枚举核对校准表。
  const SIDES = { '2d6': 6, d10: 10, d20: 20, d100: 100 }
  const pmf = (sides, b, reflect) => {
    const p = [0]
    for (let f = 1; f <= sides; f++) p[f] = Math.pow(f / sides, 1 + b) - Math.pow((f - 1) / sides, 1 + b)
    if (!reflect) return p
    const q = [0]
    for (let f = 1; f <= sides; f++) q[f] = p[sides + 1 - f]
    return q
  }
  const tierOf = (rule, dice, skill, difficulty) => evaluateOutcome({ rule, dice, skillBonus: skill, modifier: 0, difficulty }).tier
  const dist = (rule, b, difficulty = 'moderate') => {
    const skill = SKILL_BUDGET_SPECS[rule].defaultBonus, sides = SIDES[rule], p = pmf(sides, b, rule === 'd100')
    const c = { critical: 0, success: 0, costly: 0, failure: 0, fumble: 0 }
    if (rule === '2d6') {
      for (let a = 1; a <= 6; a++) for (let d = 1; d <= 6; d++) c[tierOf(rule, [a, d], skill, difficulty)] += p[a] * p[d]
    } else {
      for (let f = 1; f <= sides; f++) c[tierOf(rule, [f], skill, difficulty)] += p[f]
    }
    return c
  }

  const TARGET = { glow: 1.5, shine: 2, destiny: 3 }
  for (const rule of ['2d6', 'd10', 'd20', 'd100']) {
    const base = dist(rule, 0)
    for (const tier of ['glow', 'shine', 'destiny']) {
      const bias = HALO_BIAS_BY_RULE[rule][tier]
      assert.ok(bias > 0, `${rule} ${tier} 应有正的偏置强度`)
      const c = dist(rule, bias)
      if (rule === 'd10' && tier === 'destiny') {
        assert.ok(Math.abs(c.critical - 0.75) < 0.01, `d10 天命档大成功封顶 75%，实际 ${(c.critical * 100).toFixed(1)}%`)
      } else {
        const ratio = c.critical / base.critical
        assert.ok(Math.abs(ratio - TARGET[tier]) / TARGET[tier] < 0.03, `${rule} ${HALO_LABELS[tier]}档大成功应约 ${TARGET[tier]}×，实际 ${ratio.toFixed(2)}×`)
      }
      assert.ok(c.fumble < base.fumble, `${rule} ${HALO_LABELS[tier]}档大失败应少于现状`)
    }
  }

  // 目标值超出能力可达范围时，光环后失败仍是绝大多数结果
  assert.ok(dist('d20', 0, 'extreme').failure > 0.85 && dist('d20', HALO_BIAS_BY_RULE.d20.shine, 'extreme').failure > 0.85, '极难 d20 不可达目标：光环不应把它变成可行任务')

  // 确定性映射：u→0 落最差面，u→1 落最佳面；d100 的最佳面是低值
  const unitDraw = unit => () => Math.floor(unit * 1e9)
  assert.equal(createHaloDraw(unitDraw(0), { rule: 'd20', bias: 1.29 })(1, 21), 1)
  assert.equal(createHaloDraw(unitDraw(0.999999), { rule: 'd20', bias: 1.29 })(1, 21), 20)
  assert.equal(createHaloDraw(unitDraw(0), { rule: 'd100', bias: 1.05 })(1, 101), 100, 'd100 反射后 u→0 落最差面')
  assert.equal(createHaloDraw(unitDraw(0.999999), { rule: 'd100', bias: 1.05 })(1, 101), 1, 'd100 反射后 u→1 落最佳面')

  // 关闭时逐位一致：同一随机序列下，off 与未指定光环的返回完全相同
  const makeSeq = () => { let s = 12345; return (lo, hi) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return lo + Math.floor((s / 4294967296) * (hi - lo)) } }
  const strip = ({ rolledAt, ...rest }) => rest
  for (const rule of ['2d6', 'd10', 'd20', 'd100']) {
    for (const checkType of ['normal', 'contest']) {
      const opts = { rule, checkType, skillBonus: SKILL_BUDGET_SPECS[rule].defaultBonus, difficulty: 'moderate' }
      assert.deepEqual(strip(rollCheck({ ...opts, haloTier: 'off' }, makeSeq())), strip(rollCheck(opts, makeSeq())), `${rule} ${checkType} 关闭光环应与改动前逐位一致`)
    }
  }

  // 实现与闭式分布一致（d20 熠辉档应把大成功从 20% 抬到约 40%）
  const seq = makeSeq()
  const N = 60000
  let crit = 0, fumble = 0
  for (let i = 0; i < N; i++) {
    const r = rollCheck({ rule: 'd20', skillBonus: 3, difficulty: 'moderate', haloTier: 'shine' }, seq)
    if (r.tier === 'critical') crit++
    if (r.tier === 'fumble') fumble++
  }
  assert.ok(Math.abs(crit / N - dist('d20', HALO_BIAS_BY_RULE.d20.shine).critical) < 0.03, `d20 熠辉档大成功实测 ${(crit / N * 100).toFixed(1)}% 应接近理论值`)
  assert.ok(fumble / N < 0.02, 'd20 熠辉档大失败应近乎消失')

  // 对抗：我方骰吃光环，对手骰仍走原始随机源
  const fixedDraw = (lo, hi) => (hi - lo === 1e9 ? Math.floor(0.999999 * 1e9) : 7)
  const contest = rollCheck({ rule: 'd20', checkType: 'contest', skillBonus: 3, difficulty: 'moderate', haloTier: 'destiny' }, fixedDraw)
  assert.deepEqual(contest.dice, [20], '我方骰吃光环')
  assert.deepEqual(contest.contest.rivalDice, [7], '对手骰不受光环偏置')
  assert.deepEqual(contest.halo, { tier: 'destiny', bias: HALO_BIAS_BY_RULE.d20.destiny, applied: true })

  // 免骰直通不掷骰：applied 为 false
  const auto = rollCheck({ rule: 'd20', skillBonus: 12, difficulty: 'easy', haloTier: 'shine' }, fixedDraw)
  assert.equal(auto.autoSuccess, true)
  assert.equal(auto.halo.tier, 'shine')
  assert.equal(auto.halo.applied, false)

  // 宿命序列骰带
  const tape = generateFateTape({ rule: 'd100', count: 3, haloTier: 'glow' }, fixedDraw)
  assert.deepEqual({ tier: tape.halo.tier, applied: tape.halo.applied }, { tier: 'glow', applied: true })
  assert.deepEqual(tape.slots.map(s => s.dice[0]), [1, 1, 1])
  const used = parseAllTapeUsagesFromText('<!-- fate-dice-tape: ① check=潜行 diff=moderate mod=0 -->', tape)
  assert.equal(used.length, 1)
  assert.deepEqual(used[0].halo, tape.halo, '按序取用的骰带检定继承光环元数据')
  assert.match(buildFateTapeInjection(tape), /命运偏置（主角光环·微光）/)
  const plainTape = generateFateTape({ rule: 'd100', count: 3 }, fixedDraw)
  assert.equal(plainTape.halo.applied, false)
  assert.doesNotMatch(buildFateTapeInjection(plainTape), /命运偏置/)

  // 注入词：告知模型且保留位阶约束；未偏置时逐字不变
  const haloRoll = { rule: 'd20', check: '潜行', skillName: '潜行', skillBonus: 3, difficulty: 'hard', difficultyLabel: '困难', dice: [20], rawTotal: 20, total: 23, target: 20, tier: 'critical', tierLabel: '大成功', attempt: '翻墙', halo: { tier: 'shine', bias: 1.29, applied: true } }
  const { halo, ...noHaloRoll } = haloRoll
  const offRoll = { ...haloRoll, halo: { tier: 'shine', bias: 1.29, applied: false } }
  assert.match(buildTurnInjection(haloRoll), /命运偏置（主角光环·熠辉）/)
  assert.match(buildTurnInjection(haloRoll), /严禁违背世界观战力位阶神化角色/, '光环不解除位阶约束')
  assert.doesNotMatch(buildTurnInjection(offRoll), /命运偏置/)
  assert.doesNotMatch(buildTurnInjection(noHaloRoll), /命运偏置/, '升级前的历史掷骰记录不出现光环说明')
  assert.equal(buildTurnInjection(offRoll), buildTurnInjection(noHaloRoll), '未偏置时注入词与无光环字段时逐字一致')
  const multi = buildMultiTurnInjection([haloRoll, { ...noHaloRoll, check: '开锁', skillName: '开锁', attempt: '开锁', dice: [3], rawTotal: 3, total: 6, tier: 'failure', tierLabel: '失败', dependsOn: 1 }])
  assert.equal((multi.match(/命运偏置（主角光环·熠辉）/g) || []).length, 1, '多判定清单只给实际偏置的检定加光环说明')
})

test('主角光环服务端：设置白名单持久化并下发，逆命重投吃光环而孤注一掷不吃，主检定注入词告知模型', async () => {
  const { HALO_BIAS_BY_RULE } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/dice-engine.js')
  const { default: fateDicePlugin } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/index.js')
  const kv = new Map()
  const handlers = new Map()
  let turnSectionHandler = null
  const mockTavern = {
    capabilities: {},
    handle: (name, fn) => handlers.set(name, fn),
    turnSection: ({ text }) => { turnSectionHandler = text },
    onTurnSettled: () => {},
    onChatChanged: () => {},
    readGameData: async ({ gameId }) => kv.get(gameId) ?? null,
    saveGameData: async ({ gameId, data }) => { kv.set(gameId, structuredClone(data)) },
    async getTurn() { return { turn: 1, text: '上一轮', variables: null } },
    publishState: async () => {}
  }
  fateDicePlugin.apply({ tavern: mockTavern, on: () => {} })

  const saveGlobal = handlers.get('fate-dice:save-global-settings')
  const saveBinding = handlers.get('fate-dice:save-binding')
  const rerollTurn = handlers.get('fate-dice:reroll-turn')

  let res = await saveGlobal({ settings: { haloTier: 'shine' } })
  assert.equal(res.settings.haloTier, 'shine', '合法档位保存并回传给客户端')
  res = await saveGlobal({ settings: { haloTier: 'bogus' } })
  assert.equal(res.settings.haloTier, 'shine', '非法档位被白名单拒绝，保留上一次合法值')

  const makeGame = async gameId => {
    const factor = { label: '夜色', delta: '+1', source: 'scene' }
    await mockTavern.saveGameData({
      gameId,
      data: {
        config: { enabled: true, rule: 'd20' },
        fate: { points: 3, maxPoints: 3, failCount: 0 },
        lastTurn: 1,
        settledRolls: {
          1: {
            turn: 1,
            input: '我翻墙潜入档案馆',
            inputHash: 'hash-1',
            roll: {
              rule: 'd20', checkType: 'normal', check: '潜行', skillId: 'stealth', skillName: '潜行', skillBonus: 4,
              modifier: 0, difficulty: 'hard', difficultyLabel: '困难', dice: [2], rawTotal: 2, total: 6, target: 20,
              tier: 'failure', tierLabel: '失败', attempt: '我翻墙潜入档案馆', rolledAt: 1,
              resistanceFactors: [factor], modifierBreakdown: { resistanceFactors: [factor] }
            },
            judged: { shouldRoll: true, difficulty: 'hard', skillName: '潜行', skillBonus: 4 },
            damperUsed: false,
            rerollCount: 0
          }
        }
      }
    })
  }

  await saveGlobal({ settings: { haloTier: 'shine' } })
  await makeGame('game-halo-fate')
  const fateRes = await rerollTurn({ gameId: 'game-halo-fate', turn: 1, mode: 'fate' })
  assert.equal(fateRes.ok, true)
  assert.deepEqual({ tier: fateRes.roll.halo.tier, applied: fateRes.roll.halo.applied }, { tier: 'shine', applied: true }, '逆命重投与首投同规则，享受光环')
  assert.equal(fateRes.roll.halo.bias, HALO_BIAS_BY_RULE.d20.shine)
  assert.equal(fateRes.roll.rerollMeta.mode, 'fate')
  assert.equal(fateRes.roll.resistanceFactors.length, 2, '原有成因保留')
  assert.equal(fateRes.roll.resistanceFactors.at(-1).source, 'halo', '追加光环成因')
  assert.equal(kv.get('game-halo-fate').settledRolls['1'].roll.halo.applied, true, '光环元数据随结算结果持久化')
  assert.match(fateRes.injection, /命运偏置（主角光环·熠辉）/)
  assert.match(fateRes.injection, /主角光环（熠辉）\(命运偏置\)/, '阻力成因清单中出现光环条目')

  await makeGame('game-halo-push')
  const pushRes = await rerollTurn({ gameId: 'game-halo-push', turn: 1, mode: 'push' })
  assert.equal(pushRes.ok, true)
  assert.deepEqual({ tier: pushRes.roll.halo.tier, applied: pushRes.roll.halo.applied }, { tier: 'off', applied: false }, '孤注一掷不享受光环')
  assert.equal(pushRes.roll.rerollMeta.mode, 'push')
  assert.equal(pushRes.roll.resistanceFactors.some(f => f.source === 'halo'), false)
  assert.doesNotMatch(pushRes.injection, /命运偏置/)
  assert.ok(['success', 'costly', 'fumble'].includes(pushRes.roll.tier), '孤注一掷后果规则不变：不产生失败或大成功档')
  if (pushRes.roll.tier === 'fumble') assert.equal(pushRes.roll.pushedFumble, true)
  else assert.equal(pushRes.roll.pushedCostRequired, true)

  // 主检定：同一楼层同一输入，切换档位后下一轮按新档位裁定
  const gameId = 'game-halo-primary'
  await saveBinding({ gameId, enabled: true, autoCheck: true, rule: 'd20' })
  await saveGlobal({ settings: { haloTier: 'off', damperLinkage: false, allowHeuristicFallback: true, autoSuccessEnabled: false, sensitivity: 'strict' } })
  const input = '我尝试撬开上锁的抽屉'
  const offInjection = await turnSectionHandler({ gameId, turn: 1, input })
  assert.match(offInjection, /掷骰结果/, '关闭光环时主检定照常掷骰')
  assert.doesNotMatch(offInjection, /命运偏置/)
  await saveGlobal({ settings: { haloTier: 'glow' } })
  const glowInjection = await turnSectionHandler({ gameId, turn: 1, input })
  assert.match(glowInjection, /命运偏置（主角光环·微光）/, '开启后主检定注入词出现光环说明')
  assert.match(glowInjection, /主角光环（微光）\(命运偏置\)/)
  await saveGlobal({ settings: { haloTier: 'off' } })
  const offAgain = await turnSectionHandler({ gameId, turn: 2, input })
  assert.doesNotMatch(offAgain, /命运偏置/, '重新关闭后光环说明消失')
})

test('主角光环客户端：设置页四档下拉即时保存，胶囊后缀与小窗标签按光环标记渲染', async () => {
  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  assert.match(clientCode, /\["haloTier",FD_HALO_OPTIONS\]/, '客户端设置白名单含 haloTier')
  assert.match(clientCode, /selectField\("haloTier"/, '检定设置页渲染主角光环下拉')
  for (const text of ['关闭（真骰原貌）', '微光（大成功约 1.5 倍）', '熠辉（大成功约 2 倍）', '天命（大成功约 3 倍）', '主角光环']) assert.ok(clientCode.includes(text))

  let mod
  let hook = 0
  const values = []
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = hook++
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial
      return [values[index], next => { values[index] = typeof next === 'function' ? next(values[index]) : next }]
    },
    useRef: initial => { const index = hook++; return values[index] ??= { current: initial } },
    useMemo: fn => fn(),
    useEffect() {}
  }
  vm.runInNewContext(clientCode, {
    console: quiet, setTimeout, clearTimeout,
    window: { __ModuleLoader__: { load({ factory }) { mod = factory(() => react) } } }
  })
  const { fdRollSuffix, fdHaloChip, SettingsTab } = mod.__test

  assert.equal(fdRollSuffix({ tier: 'success' }), '', '无光环字段的升级前记录不加后缀')
  assert.equal(fdRollSuffix({ tier: 'success', halo: { tier: 'shine', bias: 1.29, applied: false } }), '', '未实际偏置不加后缀')
  assert.equal(fdRollSuffix({ tier: 'critical', halo: { tier: 'shine', bias: 1.29, applied: true } }), ' · ✧光环')
  assert.equal(fdRollSuffix({ tier: 'critical', halo: { tier: 'shine', bias: 1.29, applied: true } }, true), ' · 光环')
  assert.equal(fdRollSuffix({ tier: 'failure', rerollMeta: { mode: 'push' }, halo: { tier: 'off', bias: 0, applied: false } }), ' · 🔥孤注', '孤注一掷仍只显示孤注标记')
  assert.equal(fdHaloChip({ halo: { tier: 'shine', applied: false } }), null)
  const chip = fdHaloChip({ halo: { tier: 'shine', applied: true } })
  assert.equal(chip.type, 'span')
  assert.equal(chip.children[0], '✧ 主角光环')
  assert.match(chip.props.title, /主角光环/)

  hook = 0
  const saved = []
  const tree = SettingsTab({ view: { settings: { haloTier: 'shine', animation: 'none', multiCheckEnabled: false, preSendPause: false } }, actions: { persistSettings: patch => saved.push(patch) } })
  const nodes = []
  const walk = node => { if (Array.isArray(node)) { node.forEach(walk); return } if (!node || typeof node !== 'object') return; nodes.push(node); walk(node.children) }
  walk(tree)
  const haloSelect = nodes.find(node => Array.isArray(node.props?.options) && node.props.options.length === 4 && node.props.options[1]?.value === 'glow')
  assert.ok(haloSelect, '设置页存在四档光环下拉')
  assert.equal([...haloSelect.props.options].map(o => o.value).join(','), 'off,glow,shine,destiny', '四档顺序固定')
  assert.equal(haloSelect.props.value, 'shine')
  haloSelect.props.onChange('destiny')
  assert.equal(saved.length, 1)
  assert.equal(Object.keys(saved[0]).join(','), 'haloTier', '只提交被改动的设置项')
  assert.equal(saved[0].haloTier, 'destiny', '切换档位即时保存')
})

test('孤注一掷必出大成功引擎：forced 让我方骰落该骰制最佳面、交锋对手落最差面，优先于光环，未启用时逐位不变', async () => {
  const { rollCheck, createExtremumDraw } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/dice-engine.js')
  const seq = () => { let s = 7; return (lo, hi) => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return lo + Math.floor((s / 4294967296) * (hi - lo)) } }
  const strip = ({ rolledAt, ...rest }) => rest

  assert.equal(createExtremumDraw('d20', 'best')(1, 21), 20)
  assert.equal(createExtremumDraw('2d6', 'best')(1, 7), 6)
  assert.equal(createExtremumDraw('d100', 'best')(1, 101), 1, 'd100 掷低为佳，最佳面是最小值')
  assert.equal(createExtremumDraw('d100', 'worst')(1, 101), 100)
  assert.equal(createExtremumDraw('2d6', 'worst')(1, 7), 1)

  const best = { '2d6': [6, 6], d10: [10], d20: [20], d100: [1] }
  const worst = { '2d6': [1, 1], d10: [1], d20: [1], d100: [100] }
  for (const rule of ['2d6', 'd10', 'd20', 'd100']) {
    const forced = rollCheck({ rule, skillBonus: 0, difficulty: 'hard', haloTier: 'shine', forced: 'critical' }, seq())
    assert.deepEqual(forced.dice, best[rule], `${rule} 我方骰落最佳面`)
    assert.equal(forced.forced, 'critical')
    assert.equal(forced.halo.applied, false, '强制极值优先于主角光环')
    const contest = rollCheck({ rule, checkType: 'contest', skillBonus: 0, difficulty: 'moderate', forced: 'critical' }, seq())
    assert.deepEqual(contest.dice, best[rule])
    assert.deepEqual(contest.contest.rivalDice, worst[rule], `${rule} 交锋中对手骰落最差面`)
    assert.equal(contest.tier, 'critical')
    for (const checkType of ['normal', 'contest']) {
      const plain = strip(rollCheck({ rule, checkType, skillBonus: 2, difficulty: 'moderate' }, seq()))
      const unused = strip(rollCheck({ rule, checkType, skillBonus: 2, difficulty: 'moderate', forced: 'none' }, seq()))
      assert.deepEqual(plain, unused, `${rule} ${checkType} 未启用 forced 时与改动前逐位一致`)
      assert.equal('forced' in plain, false, '未启用时不带 forced 字段')
    }
  }

  for (const rule of ['2d6', 'd20', 'd100']) {
    assert.equal(rollCheck({ rule, skillBonus: 0, difficulty: 'extreme', forced: 'critical' }, seq()).tier, 'critical', `${rule} 极值面自然判大成功`)
  }
  const d10 = rollCheck({ rule: 'd10', skillBonus: -2, difficulty: 'extreme', forced: 'critical' }, seq())
  assert.deepEqual(d10.dice, [10], 'd10 骰面落满骰')
  assert.notEqual(d10.tier, 'critical', 'd10 满骰但总值不足目标−2 时引擎不判大成功，由服务端兜底')
})

test('孤注一掷必出大成功服务端：开关默认关闭并走白名单持久化，开启后重投必为大成功，关闭时原规则不变', async () => {
  const { default: fateDicePlugin, DEFAULT_GLOBAL_SETTINGS } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/index.js')
  assert.equal(DEFAULT_GLOBAL_SETTINGS.pushGuaranteedCritical, false, '开关默认关闭')

  const kv = new Map()
  const handlers = new Map()
  const mockTavern = {
    capabilities: {},
    handle: (name, fn) => handlers.set(name, fn),
    turnSection: () => {},
    onTurnSettled: () => {},
    onChatChanged: () => {},
    readGameData: async ({ gameId }) => kv.get(gameId) ?? null,
    saveGameData: async ({ gameId, data }) => { kv.set(gameId, structuredClone(data)) },
    async getTurn() { return { turn: 1, text: '上一轮', variables: null } },
    publishState: async () => {}
  }
  fateDicePlugin.apply({ tavern: mockTavern, on: () => {} })

  const saveGlobal = handlers.get('fate-dice:save-global-settings')
  const rerollTurn = handlers.get('fate-dice:reroll-turn')

  let res = await saveGlobal({ settings: { pushGuaranteedCritical: true } })
  assert.equal(res.settings.pushGuaranteedCritical, true, '保存并回传给客户端')
  res = await saveGlobal({ settings: { pushGuaranteedCritical: 'yes' } })
  assert.equal(res.settings.pushGuaranteedCritical, true, '非布尔值被白名单拒绝，保留上一次合法值')

  const makeGame = (gameId, roll) => mockTavern.saveGameData({
    gameId,
    data: {
      config: { enabled: true, rule: roll.rule },
      fate: { points: 3, maxPoints: 3, failCount: 0 },
      lastTurn: 1,
      settledRolls: { 1: { turn: 1, input: '我翻墙潜入档案馆', inputHash: 'h1', roll, judged: null, damperUsed: false, rerollCount: 0 } }
    }
  })
  const d20 = { rule: 'd20', checkType: 'normal', check: '潜行', skillId: 'stealth', skillName: '潜行', skillBonus: 4, modifier: 0, difficulty: 'hard', difficultyLabel: '困难', dice: [2], rawTotal: 2, total: 6, target: 20, tier: 'failure', tierLabel: '失败', attempt: '我翻墙潜入档案馆', rolledAt: 1 }

  await makeGame('game-guaranteed-on', d20)
  const on = await rerollTurn({ gameId: 'game-guaranteed-on', turn: 1, mode: 'push' })
  assert.equal(on.ok, true)
  assert.equal(on.roll.tier, 'critical')
  assert.equal(on.roll.tierLabel, '大成功')
  assert.deepEqual(on.roll.dice, [20], '骰面落最佳面')
  assert.equal(on.roll.forced, 'critical')
  assert.equal(on.roll.pushedCritical, true)
  for (const key of ['pushedFumble', 'pushedCapped', 'pushedCostRequired']) assert.equal(key in on.roll, false, `开启后不再出现 ${key}`)
  assert.equal(on.roll.rerollMeta.mode, 'push')
  assert.equal(on.fate.points, 3, '仍为零消耗')
  assert.match(on.injection, /孤注一掷翻盘/)
  assert.doesNotMatch(on.injection, /孤注一掷反噬|孤注一掷代价/, '不再注入反噬或代价条款')
  assert.match(on.injection, /严禁违背世界观战力位阶神化角色/, '位阶约束保留')
  assert.match(on.injection, /命运巧合（天然极值）/, '极值骰面自然触发命运巧合演绎')
  assert.equal(on.rerollState.pushGuaranteedCritical, true, '开关状态随重投状态下发')
  assert.equal(kv.get('game-guaranteed-on').settledRolls['1'].roll.pushedCritical, true, '标记随结算结果持久化')
  const again = await rerollTurn({ gameId: 'game-guaranteed-on', turn: 1, mode: 'push' })
  assert.equal(again.ok, false)
  assert.equal(again.code, 'ALREADY_REROLLED', '每楼层限 1 次的硬限制不变')

  await makeGame('game-guaranteed-d10', { ...d20, rule: 'd10', skillBonus: -2, difficulty: 'extreme', difficultyLabel: '极难', dice: [3], rawTotal: 3, total: 1, target: 11 })
  const d10 = await rerollTurn({ gameId: 'game-guaranteed-d10', turn: 1, mode: 'push' })
  assert.equal(d10.ok, true)
  assert.deepEqual(d10.roll.dice, [10], 'd10 骰面落满骰')
  assert.equal(d10.roll.tier, 'critical', '满骰但总值不足时由结论兜底为大成功')
  assert.equal(d10.roll.pushedCritical, true)

  await makeGame('game-guaranteed-contest', { ...d20, checkType: 'contest', difficulty: 'moderate', difficultyLabel: '中等', dice: [5], rawTotal: 5, total: 9, target: 12, contest: { rivalName: '守卫', rivalDice: [8], rivalRawTotal: 8, rivalBonus: 4, rivalTotal: 12, margin: -3, counterAttack: true } })
  const contest = await rerollTurn({ gameId: 'game-guaranteed-contest', turn: 1, mode: 'push' })
  assert.equal(contest.ok, true)
  assert.deepEqual(contest.roll.dice, [20], '交锋中我方骰落最佳面')
  assert.deepEqual(contest.roll.contest.rivalDice, [1], '交锋中对手骰落最差面')
  assert.equal(contest.roll.tier, 'critical')
  assert.equal(contest.roll.pushedCritical, true)

  await makeGame('game-guaranteed-fate', d20)
  const fate = await rerollTurn({ gameId: 'game-guaranteed-fate', turn: 1, mode: 'fate' })
  assert.equal(fate.ok, true)
  assert.equal(fate.roll.rerollMeta.mode, 'fate')
  assert.equal('forced' in fate.roll, false, '逆命重投不受开关影响')
  assert.equal('pushedCritical' in fate.roll, false)
  assert.equal(fate.fate.points, 2, '逆命重投照常扣 1 点')

  await saveGlobal({ settings: { pushGuaranteedCritical: false } })
  await makeGame('game-guaranteed-off', d20)
  const off = await rerollTurn({ gameId: 'game-guaranteed-off', turn: 1, mode: 'push' })
  assert.equal(off.ok, true)
  assert.equal(off.rerollState.pushGuaranteedCritical, false)
  assert.equal('forced' in off.roll, false)
  assert.equal('pushedCritical' in off.roll, false)
  assert.ok(['success', 'costly', 'fumble'].includes(off.roll.tier), '关闭时保持原规则档位')
  if (off.roll.tier === 'fumble') assert.equal(off.roll.pushedFumble, true)
  else assert.equal(off.roll.pushedCostRequired, true)
  assert.doesNotMatch(off.injection, /孤注一掷翻盘/)
})

test('孤注一掷必出大成功联动：孤注换来的大成功按「成功」档回写阻尼器，首投与逆命重投不受影响', async () => {
  const { default: fateDicePlugin } = await import('../tavern-plugin/packages/dsh-tavern-fate-dice/lib/index.js')
  const kv = new Map()
  const handlers = new Map()
  const shifts = []
  let turnSectionHandler = null
  let damperQuestionsHandler = null
  const mockTavern = {
    capabilities: { decisionJudge: 1, narrativeDamper: 1, toolInstructions: 1 },
    handle: (name, fn) => handlers.set(name, fn),
    turnSection: ({ text }) => { turnSectionHandler = text },
    damperTurnQuestions: ({ questions }) => { damperQuestionsHandler = questions },
    onTurnSettled: () => {},
    settlementSection() {},
    settlementTool() {},
    toolModes() { return () => {} },
    async publishState() {},
    async readPluginData() { return kv.get('__plugin__') || null },
    async savePluginData({ data }) { kv.set('__plugin__', structuredClone(data)) },
    async readGameData({ gameId }) { return kv.get(gameId) || null },
    async saveGameData({ gameId, data }) { kv.set(gameId, structuredClone(data)) },
    async getTurn() { return { turn: 1, text: '上一轮', variables: null } },
    async getTurnState() { return { turn: 1, settled: false, generating: true } },
    async decisionJudgeStatus() { return { available: true, provider: 'gemini', capabilities: { choice: true, score: true } } },
    async judgeDecision() {
      return {
        provider: 'gemini', judgeTier: 'full',
        answers: { needs_check: { probability: 0.9 }, difficulty_tier: { choice: 'extreme' }, character_capability: { score: 0 }, check_category: { choice: 'stealth' }, situation_edge: { score: 0 }, is_contest: { probability: 0.1 } }
      }
    },
    async getDamperTurnContext() {
      return {
        answers: { needs_check: { probability: 0.9 }, difficulty_tier: { choice: 'extreme' }, character_capability: { score: 0 }, check_category: { choice: 'stealth' }, situation_edge: { score: 0 }, is_contest: { probability: 0.1 } },
        ruling: { rulingTier: 'full_accept', deltaBudget: 'breakthrough' }
      }
    },
    async applyDamperDiceShift(payload) { shifts.push(payload); return { applied: true, ruling: { rulingTier: 'full_accept', deltaBudget: 'micro_step' } } }
  }
  fateDicePlugin.apply({ tavern: mockTavern, on: () => {} })

  const saveGlobal = handlers.get('fate-dice:save-global-settings')
  const saveBinding = handlers.get('fate-dice:save-binding')
  const rerollTurn = handlers.get('fate-dice:reroll-turn')
  const gameId = 'game-guaranteed-damper'
  await saveBinding({ gameId, enabled: true, autoCheck: true, rule: 'd20' })
  await saveGlobal({ gameId, pushGuaranteedCritical: true, multiCheckEnabled: false, autoSuccessEnabled: false })
  await damperQuestionsHandler({ gameId, protocol: 'gemini' })
  const input = '我尝试撬开上锁的抽屉'
  await turnSectionHandler({ gameId, turn: 1, input })
  const before = shifts.length
  const reroll = await rerollTurn({ gameId, turn: 1, mode: 'push' })
  assert.equal(reroll.ok, true)
  assert.equal(reroll.roll.pushedCritical, true)
  assert.ok(shifts.length > before, '重投结果回写了阻尼器')
  assert.equal(shifts.at(-1).tier, 'success', '孤注换来的大成功按成功档回写，不把配额顶到最大')
})

test('孤注一掷必出大成功客户端：设置页开关即时保存，胶囊标签与按钮文案随开关切换', async () => {
  const clientCode = await readFile(new URL('client.js', PACKAGE_ROOT), 'utf8')
  assert.match(clientCode, /"pushGuaranteedCritical"/, '客户端设置白名单含开关键')
  assert.match(clientCode, /switchRow\("pushGuaranteedCritical"/, '设置页渲染开关')
  assert.match(clientCode, /payload\.pushGuaranteedCritical/, '发前闸门按钮读取载荷中的开关')
  for (const text of ['🔥 孤注一掷必出大成功', '孤注一掷：命运强行翻盘，骰面落最佳面，必出大成功', '0 点 · 必出大成功 ▸']) assert.ok(clientCode.includes(text), `产物应含文案：${text}`)

  let mod
  let hook = 0
  const values = []
  const react = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(initial) {
      const index = hook++
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial
      return [values[index], next => { values[index] = typeof next === 'function' ? next(values[index]) : next }]
    },
    useRef: initial => { const index = hook++; return values[index] ??= { current: initial } },
    useMemo: fn => fn(),
    useEffect() {}
  }
  vm.runInNewContext(clientCode, {
    console: quiet, setTimeout, clearTimeout,
    window: { __ModuleLoader__: { load({ factory }) { mod = factory(() => react) } } }
  })
  const { fdRerollChip, SettingsTab } = mod.__test

  const chipOn = fdRerollChip({ tier: 'critical', rerollMeta: { mode: 'push', count: 1 }, pushedCritical: true })
  assert.match(chipOn.props.title, /必出大成功/)
  const chipOff = fdRerollChip({ tier: 'costly', rerollMeta: { mode: 'push', count: 1 }, pushedCostRequired: true })
  assert.match(chipOff.props.title, /挂彩/, '未开启或旧记录仍显示原代价说明')

  const render = async settings => {
    hook = 0
    const saved = []
    const tree = SettingsTab({ view: { settings }, actions: { persistSettings: patch => saved.push(patch) } })
    const nodes = []
    const walk = node => { if (Array.isArray(node)) { node.forEach(walk); return } if (!node || typeof node !== 'object') return; nodes.push(node); walk(node.children) }
    walk(tree)
    return { saved, nodes }
  }
  const off = await render({ pushGuaranteedCritical: false, animation: 'none', multiCheckEnabled: false, preSendPause: false })
  const switchOff = off.nodes.find(node => node.props?.label === '🔥 孤注一掷必出大成功' && typeof node.props.onChange === 'function')
  assert.ok(switchOff, '设置页存在「孤注一掷必出大成功」开关')
  assert.equal(switchOff.props.on, false, '默认关闭')
  switchOff.props.onChange(true)
  assert.equal(off.saved.length, 1)
  assert.equal(Object.keys(off.saved[0]).join(','), 'pushGuaranteedCritical', '只提交被改动的设置项')
  assert.equal(off.saved[0].pushGuaranteedCritical, true, '切换即时保存')
  const on = await render({ pushGuaranteedCritical: true, animation: 'none', multiCheckEnabled: false, preSendPause: false })
  const switchOn = on.nodes.find(node => node.props?.label === '🔥 孤注一掷必出大成功' && typeof node.props.onChange === 'function')
  assert.equal(switchOn.props.on, true)
})