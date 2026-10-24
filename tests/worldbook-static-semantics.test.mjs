import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectWorldBookDocument } from '../tavern-plugin/lib/domain/worldbook-resource.js'
import { prepareWorldBookRecall } from '../tavern-plugin/lib/domain/worldbook-recall.js'

function embeddedBook(entries) {
  return { view: inspectWorldBookDocument({ spec: 'chara_card_v3', data: { character_book: { entries } } }) }
}

test('V3 embedded worldbook keeps static placement, probability and alias settings', () => {
  const entry = {
    keys: ['城门'],
    secondary_keys: ['暮色'],
    content: '城门日落后关闭',
    constant: false,
    selective: false,
    insertion_order: 7,
    enabled: true,
    extensions: {
      position: 4,
      depth: 3,
      role: 2,
      probability: 80,
      useProbability: true,
      displayIndex: 5,
      selectiveLogic: 0,
      scanDepth: null,
      group: 'scene',
      groupOverride: false,
      groupWeight: 100,
      useGroupScoring: false,
      vectorized: false,
      excludeRecursion: false,
      preventRecursion: false,
      delayUntilRecursion: false,
      automationId: '',
      sticky: 0,
      cooldown: 0,
      delay: 0,
      triggers: []
    }
  }
  const view = inspectWorldBookDocument({ spec: 'chara_card_v3', data: { character_book: { entries: [entry] } } })
  assert.equal(view.format, 'card-embedded')
  assert.equal(view.entries[0].position, '4')
  assert.equal(view.entries[0].depth, 3)
  assert.equal(view.entries[0].role, 2)
  assert.equal(view.entries[0].probability, 80)
  assert.equal(view.entries[0].probabilityEnabled, true)
  assert.equal(view.entries[0].displayIndex, 5)
  assert.equal(view.entries[0].group, 'scene')
  assert.equal(view.entries[0].useGroupScoring, false)
  assert.equal(view.entries[0].vectorized, false)
  assert.deepEqual(view.entries[0].rawEntry.extensions, entry.extensions)
})

test('static recall honors constants, keywords, order and SillyTavern probability rolls', () => {
  const entries = [
    { keys: [], content: '常驻规则', constant: true, insertion_order: 20, extensions: { position: 0, probability: 100, useProbability: true } },
    { keys: ['城门'], content: '城门规则', insertion_order: 9, extensions: { position: 0, probability: 100, useProbability: true } },
    { keys: ['号角'], content: '号角规则', insertion_order: 8, extensions: { position: 4, depth: 3, role: 0, probability: 80, useProbability: true } },
    { keys: ['禁卫'], content: '禁卫规则', insertion_order: 7, extensions: { position: 3, probability: 30, useProbability: true } },
    { keys: ['静默'], content: '静默规则', insertion_order: 6, extensions: { position: 0, probability: 0, useProbability: false } }
  ]
  const result = prepareWorldBookRecall({
    worldBook: embeddedBook(entries),
    chat: { messages: [] },
    userText: '城门、号角、禁卫与静默',
    turn: 2,
    random: () => 0.5
  })
  assert.deepEqual(result.refs, ['entry:4', 'entry:1', 'entry:2'])
  assert.deepEqual(result.entries.map(entry => entry.ref), ['entry:0', 'entry:1', 'entry:2', 'entry:4'])
  assert.equal(result.diagnostics.find(item => item.ref === 'entry:3').reason, 'probability')
  assert.equal(result.diagnostics.find(item => item.ref === 'entry:4').reason, 'selected')
  assert.equal(result.entries.find(item => item.ref === 'entry:2').depth, 3)
  assert.equal(result.diagnostics.find(item => item.ref === 'entry:2').placement, '4:3:0')
})
