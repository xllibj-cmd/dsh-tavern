import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createDialogueOutbox } from '../tavern-plugin/src/client/modules/dialogue-outbox.js'

const source = readFileSync(new URL('../tavern-plugin/src/client/main.js', import.meta.url), 'utf8')
const wrapper = source.slice(source.indexOf('        const dialogueTargets ='), source.indexOf('		function rawRpc('))

function fixture({ storage = new Map(), submit, query, conversation } = {}) {
  const calls = []
  let sequence = 0
  let identity = ''
  const rawRpc = async (method, args = {}, id = '') => {
    calls.push({ method, args, id })
    if (method === 'getMobileCapabilities') return { capabilities: { mode: 'harmonyos-basic' } }
    if (method === 'getMobileGuidance') {
      return { library: { version: 0, items: [] }, profiles: { version: 0, profileId: 'default', profiles: [] }, conversation }
    }
    if (method === 'submitMobileGuidance') return submit(args.request, id)
    if (method === 'queryMobileGuidance') return query(args, id)
    throw new Error('unexpected RPC ' + method)
  }
  const context = { Map, Promise, JSON, Error, createDialogueOutbox, rawRpc,
    crypto: { randomUUID: () => 'guidance-' + ++sequence },
    localStorage: { get length() { return storage.size }, key: index => [...storage.keys()][index], getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) } }
  const api = vm.runInNewContext(wrapper + String.fromCharCode(10) + '({rpc,recoverMobileConversationGuide});', context)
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

test('after reload a planned Guide is queryable and an explicit retry uses its exact original payload and ID', async () => {
  const storage = new Map(), conversation = {sessionId:'game',chatId:'chat-1',version:7}
  const sent = []
  const submit = request => {
    sent.push(request)
    if (sent.length === 1) throw new Error('response lost')
    return {requestId:request.requestId,status:'completed',result:{guides:[]}}
  }
  const query = ({requestId}) => ({requestId,status:'planned'})
  const args = {id:'guide-one',text:'新文本',expectedText:'旧文本'}
  await assert.rejects(fixture({storage,conversation,submit,query}).rpc('updateMobileGuide',args,'game'),/response lost/)
  const restored = fixture({storage,conversation,submit,query})
  const pending = await restored.recoverMobileConversationGuide('game')
  assert.equal(pending.status,'planned')
  assert.equal(sent.length,1)
  assert.equal(await restored.recoverMobileConversationGuide('game','wrong-id'),null)
  assert.equal(sent.length,1)
  assert.equal((await restored.recoverMobileConversationGuide('game',pending.record.requestId)).status,'completed')
  assert.deepEqual(sent[1],sent[0])
  assert.equal(storage.size,0)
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
