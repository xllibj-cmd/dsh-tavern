import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProfileDataStore } from '../tavern-plugin/lib/profile-data-store.js'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createMobileGuidance } from '../tavern-plugin/lib/domain/mobile-guidance.js'

async function fixture(t, infer = async () => ({ questions: ['节奏偏好？'] })) {
 const root = await mkdtemp(join(tmpdir(),'mobile-guidance-'))
 const store = createProfileDataStore({dataRoot:root})
 const db = createChatPersistence({store:createChatJournalStore({dataRoot:root})})
 await db.write({id:'c',sessionId:'s',mode:'story',messages:[],cardContextSnapshot:'CARD',cardContextRevision:1})
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true})})
 const chats={forSession:async id=>id==='s'?db.read('c'):null,update:(...args)=>db.update(...args)}
 const make=()=>createMobileGuidance({store,chats,infer,exclusive:async(_session,work)=>work()})
 const request=(requestId,kind,scope,version,payload={},id)=>({requestId,kind,target:{scope,version,...(scope==='conversation'?{sessionId:'s',chatId:'c'}:{}),...(id?{id}:{})},payload})
 return {store,db,make,request,service:make()}
}
test('disk-backed conversation writes persist effects+receipts together and survive lost reply/restart; conflicts reject',async t=>{
 const h=await fixture(t), version=(await h.db.read('c'))._storageRevision
 const req=h.request('guide-1','guide.add','conversation',version,{text:'慢热但推进'})
 const first=await h.service.commit(req)
 assert.equal(first.status,'completed')
 assert.equal((await h.db.read('c')).guides.length,1)
 const again=await h.make().commit(req)
 assert.deepEqual(again,first)
 assert.equal((await h.db.read('c')).guides.length,1)
 await assert.rejects(h.service.commit({...req,payload:{text:'不同'}}),{code:'MOBILE_GUIDANCE_CONFLICT'})
 await assert.rejects(h.service.commit({...req,requestId:'stale'}),{code:'MOBILE_GUIDANCE_STALE'})
 assert.equal((await h.service.query('stale')).status,'failed')
})
test('library and multiple profiles are manually editable with target versions; per-chat snapshots never track global edits',async t=>{
 const h=await fixture(t)
 let result=await h.service.commit(h.request('p-create','profile.manage','profiles',0,{action:'create',name:'慢热',content:'不要跳跃时间'}))
 const state=await h.service.read({sessionId:'s'}), id=state.profiles.profileId
 assert.ok(id)
 await h.service.commit(h.request('snapshot','preference.snapshot','conversation',state.conversation.version,{action:'select',profileId:id,profilesVersion:state.profiles.version}))
 const saved=await h.db.read('c')
 assert.equal(saved.userProfileEnabled,true)
 assert.match(saved.userProfileContextSnapshot,/不要跳跃时间/)
 const after=await h.service.read({sessionId:'s'})
 await h.service.commit(h.request('p-save','profile.save','profiles',after.profiles.version,{profileId:id,content:'全局后来修改'}))
 assert.equal((await h.db.read('c')).userProfileContextSnapshot,saved.userProfileContextSnapshot)
 result=await h.service.commit(h.request('lib','library.save','library',0,{name:'指导',guides:['勿复述']}))
 assert.equal(result.result.item.guides[0],'勿复述')
 const latest=await h.service.read({sessionId:'s'})
 await h.service.commit(h.request('off','preference.snapshot','conversation',latest.conversation.version,{action:'disable'}))
 assert.equal((await h.db.read('c')).userProfileEnabled,false)
 const off=await h.service.read({sessionId:'s'})
 await h.service.commit(h.request('on','preference.snapshot','conversation',off.conversation.version,{action:'enable'}))
 assert.equal((await h.db.read('c')).userProfileContextSnapshot,saved.userProfileContextSnapshot)
})
test('restricted interview bounds questions, supports skip/stop/continue, and requires explicit exact-draft confirmation',async t=>{
 let calls=0
 const h=await fixture(t,async request=>{calls++;assert.equal(Object.hasOwn(request,'tools'),false);return request.mode==='questions'?{questions:['节奏？','视角？']}:{name:'访谈偏好',summary:'喜欢慢热',injectionText:'慢热且持续推进'}})
 const start=await h.service.commit(h.request('i-start','interview.start','interview',0,{}))
 const id=start.result.interview.id
 let record=await h.service.readInterview(id)
 assert.equal(calls,0)
 await h.service.commit(h.request('i-next','interview.next','interview',record.version,{},id))
 record=await h.service.readInterview(id);assert.equal(record.questions.length,2)
 await h.service.commit(h.request('i-answer','interview.answer','interview',record.version,{answers:[{questionId:record.questions[0].id,answer:'慢热'}],skip:true},id))
 record=await h.service.readInterview(id)
 await h.service.commit(h.request('i-stop','interview.stop','interview',record.version,{},id))
 record=await h.service.readInterview(id)
 assert.equal(record.phase,'paused')
 await assert.rejects(h.service.commit(h.request('i-blocked','interview.next','interview',record.version,{},id)))
 await h.service.commit(h.request('i-resume','interview.continue','interview',record.version,{},id))
 record=await h.service.readInterview(id)
 await h.service.commit(h.request('i-draft','interview.draft','interview',record.version,{},id))
 record=await h.service.readInterview(id)
 assert.equal(record.phase,'draft')
 await h.service.commit(h.request('i-continue','interview.continue','interview',record.version,{},id))
 record=await h.service.readInterview(id)
 assert.equal(record.phase,'active')
 assert.equal(Object.hasOwn(record,'draft'),false)
 await h.service.commit(h.request('i-draft-again','interview.draft','interview',record.version,{},id))
 record=await h.service.readInterview(id)
 assert.equal(record.phase,'draft')
 assert.equal((await h.service.read({})).profiles.hasConfirmed,false)
 await assert.rejects(h.service.commit(h.request('i-no-consent','interview.confirm','interview',record.version,{},id)))
 const profilesVersion=(await h.service.read({})).profiles.version
 const confirm=h.request('i-confirm','interview.confirm','interview',record.version,{confirmation:'确认保存用户画像',profilesVersion},id)
 const confirmed=await h.service.commit(confirm)
 assert.equal(confirmed.status,'completed')
 assert.equal((await h.service.readInterview(id)).phase,'completed')
 assert.equal((await h.service.read({})).profiles.hasConfirmed,true)
 assert.deepEqual(await h.make().commit(confirm),confirmed)
 assert.equal(calls,3)
})
test('oversized/unsafe interview output never saves a profile or dispatches tools',async t=>{
 const h=await fixture(t,async()=>({questions:['1','2','3','4'],tools:[{name:'execute'}]}))
 const created=await h.service.commit(h.request('start','interview.start','interview',0))
 const id=created.result.interview.id, version=created.result.interview.version
 await assert.rejects(h.service.commit(h.request('next','interview.next','interview',version,{},id)))
 assert.equal((await h.service.read({})).profiles.hasConfirmed,false)
})
