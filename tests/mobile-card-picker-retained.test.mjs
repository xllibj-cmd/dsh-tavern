import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parse } from 'acorn'

const sidebar = await readFile(new URL('../tavern-plugin/src/client/features/sidebar.js', import.meta.url), 'utf8')
const organization = await readFile(new URL('../tavern-plugin/src/client/card-organization.js', import.meta.url), 'utf8')
function find(node, predicate) {
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      const match = find(child, predicate)
      if (match) return match
    }
  }
  return null
}
const sidebarAst = parse(sidebar, { ecmaVersion: 'latest' })
const picker = find(sidebarAst, node => node.type === 'FunctionDeclaration' && node.id.name === 'TavernSidebar')
const call = find(picker, node => node.type === 'CallExpression' && node.callee.name === 'useCardOrganization')

test('play picker organization consumes batch-retained rows, not only refreshed server cards', () => {
  assert.ok(call)
  assert.equal(sidebar.slice(call.arguments[0].start, call.arguments[0].end), 'cardBatch.cards')
  assert.match(sidebar, /place: "play", cards: organization\.visible, batch: cardBatch/)
  assert.match(sidebar, /organization\.renderCards\(function \(card\)/)
})

test('lost-delete refresh leaves the retained picker row filterable and renderable', () => {
  const filterNode = find(parse(organization, { ecmaVersion: 'latest' }), node => node.type === 'FunctionDeclaration' && node.id.name === 'filterOrganizedCards')
  const filter = new Function(organization.slice(filterNode.start, filterNode.end) + '; return filterOrganizedCards;')()
  const retained = { path: 'cards/lost.json', name: '待确认人物', group: '失败待确认', starred: true }
  const cardBatch = { cards: [retained], paths: [retained.path] }
  // Execute the actual sidebar call-site expression. The remote list is now empty
  // after a committed delete whose response was lost; batch state owns its row.
  const invoke = new Function('useCardOrganization', 'cards', 'cardBatch', 'busy', 'refresh', 'setError',
    'return ' + sidebar.slice(call.start, call.end))
  for (const filterValue of ['*', 'favorites', 'group:失败待确认']) {
    const result = invoke(rows => {
      const visible = filter(rows, filterValue, '待确认')
      return { visible, renderCards: render => visible.map(render) }
    }, [], cardBatch, false, () => {}, () => {})
    assert.deepEqual(result.visible, [retained], 'retained failure remains visible after remote list becomes empty')
    assert.deepEqual(result.renderCards(card => ({ path: card.path, checked: cardBatch.paths.includes(card.path) })),
      [{ path: retained.path, checked: true }])
  }
})
