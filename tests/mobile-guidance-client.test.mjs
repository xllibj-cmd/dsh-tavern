import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createDialogueOutbox } from '../tavern-plugin/src/client/modules/dialogue-outbox.js'

const source = readFileSync(new URL('../tavern-plugin/src/client/main.js', import.meta.url), 'utf8')
const wrapper = source.slice(source.indexOf('        const dialogueTargets ='), source.indexOf('		function rawRpc('))

function fixture({ storage = new Map(), submit, query } = {}) {
  const calls = []
  let sequence = 0
  let identity = ''
  const rawRpc = async (method, args = {}, id = '') => {
    calls.push({ method, args, id })
    if (method === 'getMobileCapabilities') return { capabilities: { mode: 'harmonyos-basic' } }
    if (method === 'getMobileGuidance') {
      return { library: { version: 0, items: [] }, profiles: { version: 0, profileId: 'default', profiles: [] } }
    }
    if (method === 'submitMobileGuidance') return submit(args.request, id)
    if (method === 'queryMobileGuidance') return query(args, id)
    throw new Error('unexpected RPC ' + method)
  }
  const context = { Map, Promise, JSON, Error, createDialogueOutbox, rawRpc,
    crypto: { randomUUID: () => 'guidance-' + ++sequence },
    localStorage: { get length() { return storage.size }, key: index => [...storage.keys()][index], getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) } }
  const api = vm.runInNewContext(wrapper + String.fromCharCode(10) + '({rpc});', context)
  return { ...api, calls, storage, identity: () => identity, setId(value) { identity = value } }
}

test('global profile operations use global state and omit undefined JSON fields', async () => {
  let submitted
  const client = fixture({ submit: request => { submitted = request; return { requestId: request.requestId, status: 'completed', result: { userProfile: { profileId: 'created' } } } } })
  const result = await client.rpc('manageUserPreferenceProfile', { action: 'create', name: '手机偏好' }, 'profiles')
  assert.equal(result.userProfile.profileId, 'created')
  assert.equal(submitted.kind, 'profile.manage')
  assert.deepEqual(Object.keys(submitted.payload).sort(), ['action', 'name'])
  assert.deepEqual(JSON.stringify(client.calls.find(call => call.method === 'getMobileGuidance').args), '{}')
})

test('lost Guide/profile response is recovered by querying the original identity, never a second request', async () => {
  const storage = new Map()
  let identity = '', sends = 0, queries = 0
  const make = outcome => fixture({
    storage,
    submit: request => {
      sends += outcome === 'lost' ? 1 : 0
      if (outcome === 'lost') { identity = request.requestId; throw new Error('response lost') }
      assert.equal(request.requestId, identity)
      return { requestId: identity, status: 'completed', result: { userProfile: { profileId: 'created' } } }
    },
    query: request => { queries += 1; return { requestId: request.requestId, status: 'completed', result: { userProfile: { profileId: 'created' } } } }
  })
  await assert.rejects(make('lost').rpc('manageUserPreferenceProfile', { action: 'create', name: '手机偏好' }, 'profiles'), /response lost/)
  const recovered = await make('recovered').rpc('manageUserPreferenceProfile', { action: 'create', name: '手机偏好' }, 'profiles')
  assert.equal(recovered.userProfile.profileId, 'created')
  assert.equal(sends, 1)
  assert.equal(queries, 1)
  assert.equal(storage.size, 0)
})
