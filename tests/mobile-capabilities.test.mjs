import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileCapabilities } from '../tavern-plugin/lib/domain/mobile-capabilities.js'

test('desktop remains unrestricted; only the explicit basic profile enables restrictions', () => {
  const desktop = createMobileCapabilities()
  assert.equal(desktop.declaration.restricted, false)
  desktop.assertContent({ extensions: { anything: '<script>run()</script>' } })
  for (const mode of [null, false, '', 'harmonyos', {}, true]) {
    assert.throws(() => createMobileCapabilities(mode), { code: 'TAVERN_MOBILE_MODE_UNKNOWN' })
  }
  const basic = createMobileCapabilities('harmonyos-basic')
  assert.equal(basic.declaration.restricted, true)
  assert.equal(basic.declaration.javascript, false)
  assert.ok(Object.isFrozen(basic.declaration))
})

test('basic accepts static JSON without mutation and rejects active or unknown material even disabled', () => {
  const basic = createMobileCapabilities('harmonyos-basic')
  const plain = { spec: 'chara_card_v3', data: { name: '普通角色', first_mes: '你好，{{user}}。',
    extensions: {}, character_book: { entries: [{ keys: ['城门'], content: '日落关闭', extensions: { position: 0 } }] } } }
  const before = structuredClone(plain)
  basic.assertContent(plain)
  assert.deepEqual(plain, before)
  for (const unsafe of [
    { extensions: { regex_scripts: [{ disabled: true }] } }, { extensions: { tavern_helper: { scripts: [{ enabled: false }] } } },
    { extensions: { unknown: { nested: true } } }, { data: { extensions: { mvu: {} } } },
    { content: '<% print(1) %>' }, { content: '<script src="https://invalid/active.js"></script>' },
    { content: '<img src=x onerror = "run()">' }, { content: '[link](javascript:run())' },
    { content: '[GENERATE:BEFORE]' }, { content: '@@preprocessing' },
    { content: '```js\nrun()\n```' }, { mvu: { enabled: true } }, { regexScripts: [{ enabled: false }] }
  ]) {
    const original = structuredClone(unsafe)
    assert.throws(() => basic.assertContent(unsafe), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
    assert.deepEqual(unsafe, original)
  }
})

test('basic accepts ordinary prompt markup, macros and static V3 metadata without enabling execution', () => {
  const basic = createMobileCapabilities('harmonyos-basic')
  const card = {
    spec: 'chara_card_v3',
    spec_version: '3.0',
    data: {
      name: '静态复杂卡',
      description: '<WritingDirectives>保持文风</WritingDirectives>{{user}} 是旅人。',
      first_mes: '<START>城门在暮色中关闭。',
      system_prompt: '<V27_Narrative_and_Style_Rules>{{char}} 保持克制。</V27_Narrative_and_Style_Rules>',
      post_history_instructions: '<FINAL_GATE>只输出正文</FINAL_GATE>',
      mes_example: '<START>{{user}}: 城门关了吗？\n{{char}}: 日落后关闭。',
      extensions: {
        talkativeness: '0.5',
        fav: false,
        world: '静态世界',
        depth_prompt: { prompt: '保持叙述连贯', depth: 4, role: 'system' }
      },
      character_book: {
        entries: [{
          keys: ['城门'],
          content: '<sound_effect_library>远处传来号角</sound_effect_library>',
          constant: true,
          selective: false,
          insertion_order: 3,
          enabled: true,
          extensions: {
            position: 4,
            depth: 3,
            role: 0,
            probability: 80,
            useProbability: true,
            displayIndex: 2,
            selectiveLogic: 0,
            group: '',
            groupOverride: false,
            groupWeight: 100,
            useGroupScoring: false,
            vectorized: false,
            scanDepth: null,
            caseSensitive: null,
            matchWholeWords: null,
            excludeRecursion: false,
            preventRecursion: false,
            delayUntilRecursion: false,
            automationId: '',
            sticky: 0,
            cooldown: 0,
            delay: 0,
            triggers: []
          }
        }]
      }
    }
  }
  const before = structuredClone(card)
  basic.assertContent(card)
  assert.deepEqual(card, before)
  assert.throws(() => basic.assertContent({ data: { extensions: { depth_prompt: { prompt: '<script>run()</script>' } } } }), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  assert.throws(() => basic.assertContent({ character_book: { entries: [{ extensions: { triggers: [{ type: 'automation' }] } }] } }), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  assert.throws(() => basic.assertContent({ data: { extensions: { future: true } } }), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
})

test('basic template facade never evaluates templates on later turns', async () => {
  const runtime = createMobileCapabilities('harmonyos-basic').createStaticTemplateRuntime()
  const session = runtime.forSession('s')
  assert.deepEqual(await session.projectRequestProjection({ messages: [{ role: 'user', content: '继续' }] }),
    { messages: [{ role: 'user', content: '继续' }] })
  const input = await session.renderInput('继续', { scopes: { global: {}, local: {} } })
  assert.equal(input.message.mes, '继续')
  const prose = '<% run() %><b>bold</b>'
  assert.equal((await session.renderInput(prose, { scopes: { global: {}, local: {} } })).message.mes, prose)
  assert.equal((await session.projectRequestProjection({ system: 'static', messages: [{ role: 'user', content: prose }] })).messages[0].content, prose)
  await assert.rejects(session.projectRequestProjection({ system: '<%= globalThis.run() %>' }), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  await assert.rejects(session.command('/ejs run()'), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  await assert.rejects(session.initializeVariables([]), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
})

test('basic accepts only canonical empty export containers and inert worldbook defaults', () => {
  const basic = createMobileCapabilities('harmonyos-basic')
  const card = { data: { extensions: { regex_scripts: [], TavernHelper_scripts: [],
    tavern_helper: { scripts: [], variables: {} } }, character_book: { entries: [
      { content: '静态设定', extensions: { outlet_name: '', ignore_budget: false } }
    ] } } }
  const before = structuredClone(card)
  basic.assertContent(card)
  assert.deepEqual(card, before)
  for (const extensions of [
    { regex_scripts: [{ disabled: true }] }, { TavernHelper_scripts: [{ enabled: false }] },
    { tavern_helper: { scripts: [], variables: { score: 0 } } },
    { tavern_helper: { scripts: [], variables: {}, unknown: true } },
    { tavern_helper: { scripts: 'not-an-array', variables: {} } },
    { tavern_helper: {} }
  ]) assert.throws(() => basic.assertContent({ data: { extensions } }), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  for (const extensions of [{ outlet_name: 'active' }, { ignore_budget: true }]) {
    assert.throws(() => basic.assertContent({ character_book: { entries: [{ extensions }] } }), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  }
})

test('basic reports execution extensions with field paths instead of generic unknown extension', () => {
  const basic = createMobileCapabilities('harmonyos-basic')
  for (const key of ['regex_scripts', 'TavernHelper_scripts', 'tavern_helper']) {
    const value = key === 'tavern_helper' ? { scripts: [{ enabled: true }], variables: {} } : [{ enabled: true }]
    assert.throws(() => basic.assertContent({ data: { extensions: { [key]: value } } }), error =>
      error.code === 'TAVERN_MOBILE_CAPABILITY_DENIED' &&
      error.capability === 'execution-extension' && error.fieldPath === '$.data.extensions.' + key &&
      error.message.includes(key) && !error.message.includes('未知或非静态扩展'))
  }
})
