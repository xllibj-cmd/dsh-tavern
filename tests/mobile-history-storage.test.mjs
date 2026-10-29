import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createMobileHistoryStorage } from '../tavern-plugin/lib/domain/mobile-history-storage.js'

test('真实分页存储：搜索/位置持久化不改Chat，拒绝串局和过期游标', async t => {
 const root = await mkdtemp(path.join(tmpdir(), 'v30-history-storage-'))
 t.after(() => rm(root, { recursive: true, force: true }))
 const persistence = createChatPersistence({ store: createChatJournalStore({ dataRoot: root, newConversations: true }) })
 await persistence.write({ id: 'chat', sessionId: 'session', mode: 'story', messages: Array.from({ length: 600 }, (_, i) => ({ id: 'm'+i, role: i%2?'assistant':'user', turn: Math.floor(i/2)+1, text: '城门 CAFÉ 第'+i+'条 😀' })) })
 const sidecar = new Map(), links = async () => ({ session: 'chat', wrong: 'chat' })
 const store = { readJson: async key => sidecar.get(key), updateJson: async (key, fn) => { const next=fn(sidecar.get(key));sidecar.set(key,next);return next } }
 const api = createMobileHistoryStorage({ links, persistence, store })
 const before = await persistence.version('chat')
 const page = await api.page({ sessionId: 'session' })
 assert.equal(page.rows.length, 30)
 assert.ok(page.next)
 assert.equal((await api.search({ sessionId: 'session', query: 'café' })).matches.length,20)
 await api.savePosition({ sessionId: 'session', index: 2, messageId: 'm2', offset: 1 })
 const recreated = createMobileHistoryStorage({ links, persistence, store })
 assert.equal((await recreated.position({ sessionId: 'session' })).messageId, 'm2')
 assert.equal(await persistence.version('chat'), before)
 await assert.rejects(api.page({ sessionId: 'wrong' }), { code: 'MOBILE_HISTORY_SESSION' })
 await persistence.update('chat', chat => {chat.messages[0].text='改写';return chat})
 await assert.rejects(api.page({ sessionId: 'session', cursor: page.next }), { code: 'MOBILE_HISTORY_STALE' })
})
test('适配器禁止旧格式隐式全量回退、不读取未展示扩展或旧swipe', async()=>{
 const row={id:'m',role:'assistant',turn:1,text:'当前正文'}
 Object.defineProperty(row,'swipes',{get(){assert.fail('must not read old swipes')}})
 const persistence={version:async()=> 'native:v1',readSlice:async(_id,indices)=>({denseMessages:true,messageCount:1,chat:{id:'chat',sessionId:'s',mode:'story',messages:indices.length?[row]:[]}})}
 persistence.readHistoryTextSlice=async()=>({denseMessages:true,chat:{sessionId:'s',messages:[row]}})
 const deps={links:async()=>({s:'chat'}),persistence,store:{readJson:async()=>null,updateJson:async()=>{}}}
 assert.equal((await createMobileHistoryStorage(deps).page({sessionId:'s'})).rows[0].text,'当前正文')
 persistence.readSlice=async()=>({denseMessages:false,chat:{}})
 await assert.rejects(createMobileHistoryStorage(deps).page({sessionId:'s'}),{code:'MOBILE_HISTORY_MIGRATION_REQUIRED'})
})
test('冷读取正文不加载大变量、旧swipe或隐藏执行数据',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'v30-history-io-'))
 t.after(()=>rm(root,{recursive:true,force:true}))
 const make=onNativeIO=>createChatPersistence({store:createChatJournalStore({dataRoot:root,newConversations:true,onNativeIO})})
 await make().write({id:'chat',sessionId:'s',mode:'story',messages:[{id:'m',role:'assistant',turn:1,text:'当前正文',variables:[{unused:'V'.repeat(500000)}],swipes:['OLD'.repeat(200000)],providerMetadata:{unused:'P'.repeat(500000)}}]})
 const io=[],cold=make(event=>io.push(event))
 const service=createMobileHistoryStorage({links:async()=>({s:'chat'}),persistence:cold,store:{readJson:async()=>null,updateJson:async()=>{}}})
 assert.equal((await service.page({sessionId:'s'})).rows[0].text,'当前正文')
 assert.ok(io.filter(e=>e.kind==='read').every(e=>e.bytes<65536),'must not materialize unselected large siblings')
})

test('旧格式在读取正文之前即拒绝，不触发readSlice兼容全量路径',async()=>{
 const service=createMobileHistoryStorage({links:async()=>({s:'chat'}),persistence:{version:async()=> 'legacy:1',readSlice:async()=>assert.fail('legacy full reader must not run')},store:{}})
 await assert.rejects(service.page({sessionId:'s'}),{code:'MOBILE_HISTORY_MIGRATION_REQUIRED'})
})
