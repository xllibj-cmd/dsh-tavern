import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyGenerationConfig,
  normalizeGenerationSettings,
  readGenerationSettings,
  validateGenerationOverride
} from '../tavern-plugin/lib/domain/mobile-generation-settings.js'

const catalog = [{ provider: 'p', models: [{ id: 'm' }, { id: 'reasoning' }] }]
const info = (_provider, model) => model === 'reasoning'
  ? { context: { contextWindow: 2000 }, reasoning: { efforts: [{ id: 'high' }] } }
  : { context: { contextWindow: 1000 } }
const validate = value => validateGenerationOverride({ value, catalog, resolveModelInfo: info })

test('生成设置只接受模型、已声明推理强度和窗口内输出长度', async () => {
  assert.equal((await validate({ provider: 'p', model: 'reasoning', reasoningEffort: 'high' })).reasoningEffort, 'high')
  await assert.rejects(validate({ provider: 'p', model: 'm', temperature: 1 }), { code: 'MOBILE_GENERATION_SETTINGS_INVALID' })
  assert.deepEqual(await validate({ provider: 'p', model: 'm', maxTokens: 1000 }), { provider: 'p', model: 'm', maxTokens: 1000 })
  await assert.rejects(validate({ provider: 'p', model: 'missing' }), { code: 'MOBILE_GENERATION_MODEL_UNAVAILABLE' })
  await assert.rejects(validate({ provider: 'p', model: 'reasoning', reasoningEffort: 'low' }), { code: 'MOBILE_GENERATION_SETTINGS_INVALID' })
  await assert.rejects(validate({ provider: 'p', model: 'm', maxTokens: 1001 }), { code: 'MOBILE_GENERATION_SETTINGS_INVALID' })
  await assert.rejects(validate({ provider: 'p', model: 'm', maxTokens: 0 }), { code: 'MOBILE_GENERATION_SETTINGS_INVALID' })
})

test('候选默认继承前台；已有后台配置的旧局保持原有配置', () => {
  const foreground = { provider: 'front', model: 'main', reasoningEffort: 'high' }
  const legacy = { provider: 'background', model: 'old' }
  const inherited = readGenerationSettings({ chat: { mobileGenerationSettings: { schema: 1, foreground, candidate: 'inherit' } }, defaultSelection: { provider: 'default', model: 'main' } })
  assert.equal(inherited.candidate.mode, 'inherit')
  assert.equal(inherited.candidate.effective.provider, 'front')
  const oldGame = readGenerationSettings({ chat: {}, defaultSelection: { provider: 'default', model: 'main' }, legacyCandidate: legacy })
  assert.equal(oldGame.candidate.mode, 'legacy')
  assert.equal(oldGame.candidate.effective.provider, 'background')
  assert.equal(oldGame.foreground.effective.provider, 'default')
})

test('前台请求覆盖会替换模型参数；清除覆盖时恢复继承值', () => {
  const base = { provider: 'base', model: 'base', reasoningEffort: 'low', maxTokens: 512, temperature: 0.7 }
  assert.strictEqual(applyGenerationConfig(base, null), base)
  assert.deepEqual(applyGenerationConfig(base, { provider: 'p', model: 'm', maxTokens: 128 }), { provider: 'p', model: 'm', temperature: 0.7, maxTokens: 128 })
  assert.deepEqual(applyGenerationConfig(base, { provider: 'p', model: 'm' }), { provider: 'p', model: 'm', temperature: 0.7 })
  assert.throws(() => normalizeGenerationSettings({ schema: 2 }), { code: 'MOBILE_GENERATION_SETTINGS_INVALID' })
  assert.throws(() => normalizeGenerationSettings({ schema: 1, foreground: { provider: 'x' } }), { code: 'MOBILE_GENERATION_SETTINGS_INVALID' })
})

test('覆盖后清除可恢复独立继承路由，不从覆盖后的请求头反推默认值', () => {
  const base = { provider: 'p', model: 'm', maxTokens: 400 }
  const nativeHeader = { provider: 'p', model: 'reasoning', reasoningEffort: 'high', maxTokens: 800 }
  const stored = normalizeGenerationSettings({ schema: 1, foreground: null, candidate: 'inherit', foregroundBase: base })
  const view = readGenerationSettings({ chat: { mobileGenerationSettings: stored }, defaultSelection: nativeHeader })
  assert.deepEqual(view.foreground.effective, base)
  assert.deepEqual(view.candidate.effective, base)
  assert.deepEqual(applyGenerationConfig(nativeHeader, stored.foregroundBase), base)
})

test('压缩压力与本局实际请求使用同一模型及输出预算', async () => {
  const { measureForegroundPressure } = await import('../tavern-plugin/lib/domain/foreground-context-pressure.js')
  const calls = []
  const pressure = await measureForegroundPressure({
    agent: { session: { requestHeader: () => ({ config: { provider: 'p', model: 'large', maxTokens: 500 } }) } },
    llm: { resolveModelInfo: async (provider, model) => { calls.push([provider, model]); return { context: { contextWindow: model === 'small' ? 1000 : 10000 }, defaultMaxTokens: 200 } } },
    meter: { measure: () => ({ totalTokens: 2000 }) },
    generationOverride: { provider: 'p', model: 'small', maxTokens: 100 }
  })
  assert.deepEqual(calls, [['p', 'small']])
  assert.deepEqual(pressure, { percent: 200, budgetPercent: 210 })
})
