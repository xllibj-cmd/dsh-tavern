import { createHash, randomUUID } from 'node:crypto'
import { createGuideLibrary } from './guide-library.js'
import { createUserPreferenceProfile } from './user-preference-profile.js'
import { appendGuides, normalizeGuideText } from './guide-content.js'
import { sanitizeAgentProjectionText } from './runtime-content-projection.js'
import { createMobileCapabilities } from './mobile-capabilities.js'

const LIBRARY = 'temporary-guide-library.json', PROFILES = 'user-preference-profile.json'
const clone = value => structuredClone(value)
const error = code => Object.assign(new Error(code), { code })
const invalid = () => { throw error('MOBILE_GUIDANCE_INVALID') }
const staticCapabilities = createMobileCapabilities('harmonyos-basic')
function checkScriptGuides(mode, guides) {
 if (mode !== 'script') return
 try { staticCapabilities.assertContent(guides) }
 catch { throw error('MOBILE_GUIDANCE_STATIC_ONLY') }
}
function text(value, limit = 3000) { if (typeof value !== 'string' || !value.trim() || value.length > limit) invalid(); return value.trim() }
function identity(value) { if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) invalid(); return value }
function integer(value) { if (!Number.isSafeInteger(value) || value < 0) invalid(); return value }
function json(value, depth = 0) {
 if (depth > 16) invalid()
 if (value === null || typeof value === 'boolean' || typeof value === 'string' && value.length <= 16000 || typeof value === 'number' && Number.isFinite(value)) return value
 if (Array.isArray(value)) { if (value.length > 200) invalid(); return value.map(item => json(item, depth + 1)) }
 if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid()
 const result = {}
 for (const key of Object.keys(value).sort()) {
  if (['__proto__','constructor','prototype'].includes(key)) invalid()
  const descriptor = Object.getOwnPropertyDescriptor(value,key)
  if (!Object.hasOwn(descriptor,'value')) invalid()
  result[key] = json(descriptor.value, depth + 1)
 }
 return result
}
function keys(value, names) { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !names.includes(key))) invalid() }
const scopeFor = kind => kind.startsWith('guide.') || kind === 'preference.snapshot' ? 'conversation' :
 kind.startsWith('library.') ? 'library' : kind.startsWith('profile.') ? 'profiles' : kind.startsWith('interview.') ? 'interview' : invalid()
const KINDS = new Set(['guide.add','guide.update','guide.remove','guide.load','library.save','library.update','library.delete',
 'profile.manage','profile.save','profile.update','profile.default','preference.snapshot',
 'interview.start','interview.next','interview.answer','interview.stop','interview.continue','interview.draft','interview.confirm'])
function requestOf(raw) {
 const request = json(raw); keys(request,['requestId','kind','target','payload'])
 identity(request.requestId); if (!KINDS.has(request.kind)) invalid()
 keys(request.target,['scope','version','sessionId','chatId','id'])
 if (request.target.scope !== scopeFor(request.kind)) invalid()
 integer(request.target.version)
 if (request.target.scope === 'conversation') { identity(request.target.sessionId); identity(request.target.chatId) }
 if (request.target.scope === 'interview' && request.kind !== 'interview.start') identity(request.target.id)
 request.payload ??= {}; keys(request.payload,Object.keys(request.payload))
 if (JSON.stringify(request).length > 64000) invalid()
 return json(request)
}
function hashOf(request) { return createHash('sha256').update(JSON.stringify(request)).digest('hex') }
const journalPath = id => 'mobile-guidance-commands/' + identity(id) + '.json'
const interviewPath = id => 'mobile-preference-interviews/' + identity(id) + '.json'
function targetPath(plan) { return plan.request.target.scope === 'library' ? LIBRARY : plan.request.target.scope === 'profiles' ? PROFILES : interviewPath(plan.interviewId || plan.request.target.id) }
function receipt(doc, plan) {
 const found = doc?.mobileGuidanceReceipts?.[plan.request.requestId]
 if (found && found.hash !== plan.hash) throw error('MOBILE_GUIDANCE_CONFLICT')
 return found?.response
}
function versionOf(doc, scope) { return scope === 'interview' ? doc?.version || 0 : doc?.mobileGuidanceVersion || 0 }
function shadowStore(raw) {
 let value = clone(raw)
 return { readJson: async () => clone(value), updateJson: async (_path, mutate) => { value = await mutate(clone(value)); return clone(value) }, value: () => value }
}
function publicInterview(doc) { if (!doc) return null; const { mobileGuidanceReceipts, busyRequestId, ...rest } = doc; return clone(rest) }

/** One reviewed phone command surface. Effects+receipts share their target's
 * atomic document/Chat commit. Global intent binds request identity across targets.
 * AI attempts are durably marked before calling infer and NEVER replay on restart.
 * No Agent, tool registry, caller path, callback or auth data is accepted.
 */
export function createMobileGuidance({ store, chats, infer, exclusive = async (_session, work) => work(), now = Date.now }) {
 const live = new Map(), controllers = new Map()
 let closed = false, closing
 const assertOpen = () => { if (closed) throw error('MOBILE_GUIDANCE_CLOSED') }
 async function sourceChat(target) {
  const chat = await chats.forSession(target.sessionId)
  if (!chat || chat.id !== target.chatId || chat.sessionId !== target.sessionId || !['story', 'script'].includes(chat.mode)) throw error('MOBILE_GUIDANCE_TARGET')
  return chat
 }
 async function targetReceipt(plan) {
  const doc = plan.request.target.scope === 'conversation' ? await sourceChat(plan.request.target) : await store.readJson(targetPath(plan))
  return receipt(doc,plan)
 }
 function response(plan, result, version) { return { requestId:plan.request.requestId,status:'completed',targetVersion:version,result:clone(result) } }
 async function atomic(plan, mutate, path = targetPath(plan), scope = plan.request.target.scope, expected = plan.request.target.version) {
  let result
  await store.updateJson(path, async raw => {
   result = receipt(raw,plan); if (result) return undefined
   if (versionOf(raw,scope) !== expected) throw error('MOBILE_GUIDANCE_STALE')
   const changed = await mutate(clone(raw))
   const doc = changed.doc
   const version = expected + 1
   if (scope === 'interview') doc.version = version; else doc.mobileGuidanceVersion = version
   result = response(plan,changed.result,version)
   if (result.result.interview) result.result.interview.version = version
   doc.mobileGuidanceReceipts = { ...raw?.mobileGuidanceReceipts, [plan.request.requestId]:{hash:plan.hash,response:result} }
   return doc
  })
  return result
 }
 async function mutateGlobal(plan, path, scope, payload, expected) {
  return atomic(plan,async raw => {
   const local = shadowStore(raw), library = createGuideLibrary({store:local,now}), profiles = createUserPreferenceProfile({store:local,now})
   let result
   const kind = plan.request.kind
   if (kind === 'library.save') { keys(payload,['name','guides']); result = {item:await library.save(payload.name,payload.guides.map(text=>({text})))} }
   else if (kind === 'library.update') { keys(payload,['id','expected','name','guides']); result = {item:await library.update(payload)} }
   else if (kind === 'library.delete') { keys(payload,['id','expected']); await library.remove(payload); result = {removed:true} }
   else if (kind === 'profile.manage') { keys(payload,['action','profileId','name','content']); result = {userProfile:await profiles.manage(payload)} }
   else if (kind === 'profile.save') { keys(payload,['profileId','content']); result = {userProfile:await profiles.save(payload)} }
   else if (kind === 'profile.update') { keys(payload,['profileId','expectedRevision','summary','injectionText']); result = {userProfile:await profiles.updateConfirmed(payload)} }
   else if (kind === 'profile.default') { keys(payload,['profileId','enabled']); if (typeof payload.enabled !== 'boolean') invalid(); result = {userProfile:await profiles.setDefaultEnabled(payload.enabled,payload.profileId)} }
   else if (kind === 'interview.confirm') {
    if (payload.purpose === 'guide') result = {item:await library.save(payload.draft.name,payload.draft.guides.map(text=>({text})))}
    else {
     const created = await profiles.manage({action:'create',name:payload.draft.name})
     result = {userProfile:await profiles.save({profileId:created.profileId,summary:payload.draft.summary,injectionText:payload.draft.injectionText})}
    }
   } else invalid()
   return {doc:local.value(),result}
  },path,scope,expected)
 }
 async function conversation(plan) {
  const { target, kind, payload } = plan.request
  await sourceChat(target)
  let result
  await chats.update(target.chatId,async current => {
   if (current.sessionId !== target.sessionId || !(current.mode === 'story' || current.mode === 'script' && kind.startsWith('guide.'))) throw error('MOBILE_GUIDANCE_TARGET')
   result = receipt(current,plan); if (result) return undefined
   if (current._storageRevision !== target.version) throw error('MOBILE_GUIDANCE_STALE')
   let value
   const guides = current.guides || []
   if (kind === 'guide.add') {
    keys(payload,['text'])
    checkScriptGuides(current.mode,payload.text)
    current.guides = appendGuides(guides,[payload.text],{now:now()}); value = {guides:current.guides}
   }
   else if (kind === 'guide.remove' || kind === 'guide.update') {
    keys(payload,kind === 'guide.remove'?['id','expectedText']:['id','text','expectedText'])
    // Save archives permit a bounded opaque Guide ID; it is only compared,
    // never used as a storage path or as a property name.
    const { id } = payload
    if (typeof id !== 'string' || !id || id.length > 160) invalid()
    const matches = guides.filter(item=>item.id===id)
    if (kind === 'guide.update' || Object.hasOwn(payload,'expectedText')) {
     text(payload.expectedText,2000)
     if (matches.length !== 1 || matches[0].text !== payload.expectedText) throw error('MOBILE_GUIDANCE_STALE')
    } else if (matches.length !== 1) throw error('MOBILE_GUIDANCE_TARGET')
    if (kind === 'guide.update') checkScriptGuides(current.mode,payload.text)
    current.guides = kind === 'guide.remove' ? guides.filter(item=>item.id!==id) : guides.map(item=>item.id===id?{...item,text:normalizeGuideText(payload.text)}:item)
    value = {guides:current.guides}
   } else if (kind === 'guide.load') {
    keys(payload,['id','libraryVersion','expected'])
    const raw = await store.readJson(LIBRARY)
    if (versionOf(raw,'library') !== integer(payload.libraryVersion)) throw error('MOBILE_GUIDANCE_STALE')
    const item = await createGuideLibrary({store:shadowStore(raw)}).get(payload.id)
    if (Object.hasOwn(payload,'expected')) {
     keys(payload.expected,['name','guides'])
     if (payload.expected.name !== item.name || JSON.stringify(payload.expected.guides) !== JSON.stringify(item.guides))
      throw error('MOBILE_GUIDANCE_STALE')
    }
    checkScriptGuides(current.mode,item.guides)
    current.guides = appendGuides(guides,item.guides,{deduplicate:true,now:now()}); value = {guides:current.guides}
   } else if (kind === 'preference.snapshot') {
    keys(payload,['action','profileId','profilesVersion'])
    if (!['enable','disable','select','refresh'].includes(payload.action)) invalid()
    const enabled = payload.action !== 'disable'
    let snapshot = {profileId:current.userProfileId || '',revision:current.userProfileRevision || 0,text:current.userProfileContextSnapshot || ''}
    if (payload.action === 'select' || payload.action === 'refresh') {
     const raw = await store.readJson(PROFILES)
     if (versionOf(raw,'profiles') !== integer(payload.profilesVersion)) throw error('MOBILE_GUIDANCE_STALE')
     const profiles = createUserPreferenceProfile({store:shadowStore(raw),now})
     snapshot = await profiles.stableContext(payload.profileId || current.userProfileId)
     if (!snapshot) throw error('MOBILE_GUIDANCE_TARGET')
    }
    if (enabled && !snapshot.text) throw error('MOBILE_GUIDANCE_TARGET')
    let base = current.cardContextSnapshot || ''
    if (!base) throw error('MOBILE_GUIDANCE_TARGET')
    if (current.userProfileEnabled && current.userProfileContextSnapshot) {
     const previous = sanitizeAgentProjectionText(current.userProfileContextSnapshot)
     if (base === previous) base = ''
     else if (base.startsWith(previous+'\n\n')) base = base.slice(previous.length+2)
     else throw error('MOBILE_GUIDANCE_STALE')
    }
    Object.assign(current,{userProfileEnabled:enabled,userProfileId:snapshot.profileId,userProfileRevision:snapshot.revision,
     userProfileContextSnapshot:snapshot.text,
     cardContextSnapshot:sanitizeAgentProjectionText([enabled?snapshot.text:'',base].filter(Boolean).join('\n\n')),
     cardContextRevision:(current.cardContextRevision || 0)+1})
    value = {currentConversation:{enabled,profileId:snapshot.profileId,revision:snapshot.revision,content:enabled?snapshot.text:''}}
   } else invalid()
   result = response(plan,value,target.version+1)
   current.mobileGuidanceReceipts = {...current.mobileGuidanceReceipts,[plan.request.requestId]:{hash:plan.hash,response:result}}
   return current
  },{source:'mobile-guidance.command'})
  return result
 }
 async function readInterview(id) {
  assertOpen()
  const doc = await store.readJson(interviewPath(id))
  if (doc && (doc.schema !== 1 || doc.id !== id || !Array.isArray(doc.answers) || !Array.isArray(doc.questions) || !Number.isSafeInteger(doc.version))) throw error('MOBILE_GUIDANCE_RECORD')
  return publicInterview(doc)
 }
 async function interview(plan) {
  const { kind, payload, target } = plan.request
  const path = targetPath(plan)
  const prior = await store.readJson(path)
  if (kind === 'interview.next' || kind === 'interview.draft') {
   keys(payload,[])
   if (!prior || prior.phase !== 'active' || prior.questions.length && kind === 'interview.next' || prior.round >= 20) throw error('MOBILE_GUIDANCE_PHASE')
   const controller = new AbortController(); controllers.set(plan.interviewId || target.id,controller)
   await store.updateJson(path,doc=>{
    if (doc.version !== target.version) throw error('MOBILE_GUIDANCE_STALE')
    if (doc.busyRequestId) throw error('MOBILE_GUIDANCE_BUSY')
    return {...doc,busyRequestId:plan.request.requestId}
   })
   try {
    const mode = kind === 'interview.next' ? 'questions' : 'draft'
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(60000)])
    let rejectAbort
    const aborted = new Promise((_,reject)=>{rejectAbort=()=>reject(error('MOBILE_GUIDANCE_INTERRUPTED'));signal.addEventListener('abort',rejectAbort,{once:true})})
    let output
    try { output = await Promise.race([Promise.resolve().then(()=>infer({mode,purpose:prior.purpose,answers:clone(prior.answers),signal})),aborted]) }
    finally { signal.removeEventListener('abort',rejectAbort) }
    signal.throwIfAborted()
    if (typeof output === 'string') { if (output.length>20000) invalid(); try {output=JSON.parse(output)} catch {invalid()} }
    output = json(output)
    if (mode === 'questions') {
     keys(output,['questions'])
     if (!Array.isArray(output.questions) || !output.questions.length || output.questions.length>3) invalid()
     output.questions=output.questions.map(question=>text(question,600))
    } else if (prior.purpose === 'guide') {
     keys(output,['name','guides']); text(output.name,80)
     if (!Array.isArray(output.guides) || !output.guides.length || output.guides.length>20) invalid()
     output.guides=output.guides.map(normalizeGuideText)
    } else {keys(output,['name','summary','injectionText']);text(output.name,80);text(output.summary,12000);text(output.injectionText,3000)}
    return await atomic(plan,doc=>{
     if (doc.busyRequestId !== plan.request.requestId || doc.phase !== 'active') throw error('MOBILE_GUIDANCE_INTERRUPTED')
     delete doc.busyRequestId
     if (mode === 'questions') { doc.round++;doc.questions=output.questions.map((text,index)=>({id:'q-'+doc.round+'-'+index,text})) }
     else {doc.phase='draft';doc.draft=output}
     return {doc,result:{interview:publicInterview(doc)}}
    })
   } finally {
    controllers.delete(plan.interviewId || target.id)
    await store.updateJson(path,doc=>doc?.busyRequestId===plan.request.requestId?(({busyRequestId,...rest})=>rest)(doc):undefined)
   }
  }
  if (kind === 'interview.confirm') {
   keys(payload,['confirmation','profilesVersion','libraryVersion'])
   if (!prior || prior.phase !== 'draft' || payload.confirmation !== '确认保存用户画像') throw error('MOBILE_GUIDANCE_CONFIRM')
   if (prior.version !== target.version) throw error('MOBILE_GUIDANCE_STALE')
   const scope = prior.purpose === 'guide'?'library':'profiles'
   const saved = await mutateGlobal(plan,scope==='library'?LIBRARY:PROFILES,scope,{purpose:prior.purpose,draft:prior.draft},
    integer(scope==='library'?payload.libraryVersion:payload.profilesVersion))
   return atomic(plan,doc=>{doc.phase='completed';doc.saved=saved.result;return{doc,result:{interview:publicInterview(doc),...saved.result}}})
  }
  return atomic(plan,doc=>{
   if (kind === 'interview.start') {
    keys(payload,['purpose'])
    if (doc || ![undefined,'preference','guide'].includes(payload.purpose)) invalid()
    doc={schema:1,id:plan.interviewId,version:0,purpose:payload.purpose || 'preference',phase:'active',round:0,questions:[],answers:[],draft:null}
   } else {
    if (!doc || doc.busyRequestId && kind !== 'interview.stop') throw error('MOBILE_GUIDANCE_BUSY')
    if (kind === 'interview.stop') {keys(payload,[]);if (doc.phase==='completed') throw error('MOBILE_GUIDANCE_PHASE');doc.phase='paused';delete doc.busyRequestId}
    else if (kind === 'interview.continue') {
      keys(payload,[])
      if(!['paused','draft'].includes(doc.phase))throw error('MOBILE_GUIDANCE_PHASE')
      const wasDraft = doc.phase === 'draft'
      doc.phase='active'
      if(wasDraft) delete doc.draft
    }
    else if (kind === 'interview.answer') {
     keys(payload,['answers','skip']);if(doc.phase!=='active' || !doc.questions.length)throw error('MOBILE_GUIDANCE_PHASE')
     if (!Array.isArray(payload.answers) || payload.answers.length>3 || doc.answers.length+doc.questions.length>60) invalid()
     const answers = new Map()
     for(const answer of payload.answers){keys(answer,['questionId','answer']);identity(answer.questionId);if(answers.has(answer.questionId) || !doc.questions.some(q=>q.id===answer.questionId))invalid();answers.set(answer.questionId,text(answer.answer,3000))}
     if(payload.skip!==true && answers.size!==doc.questions.length)invalid()
     doc.answers.push(...doc.questions.map(question=>({question:question.text,answer:answers.get(question.id)||'',skipped:!answers.has(question.id)})))
     doc.questions=[]
    } else invalid()
   }
   return {doc,result:{interview:publicInterview(doc)}}
  })
 }
 async function cleanInterrupted(plan) {
  if (plan.request.target.scope !== 'interview') return
  await store.updateJson(targetPath(plan),doc=>doc?.busyRequestId===plan.request.requestId?{...doc,busyRequestId:undefined,phase:'paused',version:doc.version+1}:undefined)
 }
 async function load(id) {
  const plan = await store.readJson(journalPath(id))
  if (plan && (plan.schema!==1 || plan.request?.requestId!==id || hashOf(requestOf(plan.request))!==plan.hash || !['planned','running','completed','failed','interrupted'].includes(plan.status))) throw error('MOBILE_GUIDANCE_RECORD')
  return plan
 }
 async function query(id) {
  assertOpen();identity(id)
  let plan = await load(id)
  if (!plan) return null
  if (live.has(id)) return {requestId:id,status:plan.status}
  if (!['completed','failed','interrupted'].includes(plan.status)) {
   const done = await targetReceipt(plan)
   if (done) {plan={...plan,status:'completed',response:done};await store.writeJson(journalPath(id),plan)}
   else if(plan.status==='running'){await cleanInterrupted(plan);plan={...plan,status:'interrupted',errorCode:'MOBILE_GUIDANCE_INTERRUPTED'};await store.writeJson(journalPath(id),plan)}
  }
  return plan.status==='completed'?clone(plan.response):{requestId:id,status:plan.status,errorCode:plan.errorCode}
 }
 async function execute(request) {
  let plan = await load(request.requestId)
  const hash = hashOf(request)
  if (plan && plan.hash!==hash) throw error('MOBILE_GUIDANCE_CONFLICT')
  if (!plan) {
   plan={schema:1,request,hash,status:'planned',createdAt:now(),...(request.kind==='interview.start'?{interviewId:randomUUID()}:{})}
   await store.writeJson(journalPath(request.requestId),plan)
  }
  if (plan.status==='completed') return clone(plan.response)
  if (['failed','interrupted'].includes(plan.status)) throw error(plan.errorCode)
  const found = await targetReceipt(plan)
  if (found) {await store.writeJson(journalPath(request.requestId),{...plan,status:'completed',response:found});return found}
  if (plan.status==='running') {await cleanInterrupted(plan);await store.writeJson(journalPath(request.requestId),{...plan,status:'interrupted',errorCode:'MOBILE_GUIDANCE_INTERRUPTED'});throw error('MOBILE_GUIDANCE_INTERRUPTED')}
  try {
   const run = async()=>{
    if (['interview.next','interview.draft'].includes(request.kind)) {
     plan={...plan,status:'running'};await store.writeJson(journalPath(request.requestId),plan)
    }
    return request.target.scope==='conversation'?conversation(plan):request.target.scope==='interview'?interview(plan):
     mutateGlobal(plan,targetPath(plan),request.target.scope,request.payload,request.target.version)
   }
   const result = await exclusive(request.target.sessionId,run,request.kind)
   await store.writeJson(journalPath(request.requestId),{...plan,status:'completed',response:result})
   return result
  } catch(cause) {
   const done=await targetReceipt(plan)
   if(done){await store.writeJson(journalPath(request.requestId),{...plan,status:'completed',response:done});return done}
   const code = typeof cause?.code==='string' && cause.code.startsWith('MOBILE_GUIDANCE_')?cause.code:'MOBILE_GUIDANCE_FAILED'
    await store.writeJson(journalPath(request.requestId),{...plan,status:'failed',errorCode:code})
    const failure = error(code)
    if (cause instanceof Error) failure.cause = cause
    throw failure
  }
 }
 async function read({sessionId}={}) {
  assertOpen()
  const library = await store.readJson(LIBRARY), profiles = await store.readJson(PROFILES)
  const result={library:{version:versionOf(library,'library'),items:clone(library?.items||[])},
   profiles:{...await createUserPreferenceProfile({store:shadowStore(profiles),now}).read(),version:versionOf(profiles,'profiles')}}
  if(sessionId){
   const chat=await chats.forSession(sessionId)
   if(!chat || !['story','script'].includes(chat.mode))throw error('MOBILE_GUIDANCE_TARGET')
   result.conversation={chatId:chat.id,sessionId,version:chat._storageRevision,guides:clone(chat.guides||[]),
    preference:{enabled:chat.userProfileEnabled===true,profileId:chat.userProfileId||'',revision:chat.userProfileRevision||0,content:chat.userProfileContextSnapshot||''}}
  }
  return result
 }
 return Object.freeze({read,readInterview,query,
  commit(raw) {
   assertOpen()
   const request=requestOf(raw), hash=hashOf(request)
   if(request.kind==='interview.stop')controllers.get(request.target.id)?.abort()
   const existing=live.get(request.requestId)
   if(existing){if(existing.hash!==hash)return Promise.reject(error('MOBILE_GUIDANCE_CONFLICT'));return existing.promise}
   const promise=Promise.resolve().then(()=>execute(request)).finally(()=>live.delete(request.requestId))
   live.set(request.requestId,{hash,promise});return promise
  },
  close(){if(!closing){closed=true;for(const controller of controllers.values())controller.abort();closing=Promise.allSettled([...live.values()].map(item=>item.promise)).then(()=>{})}return closing}
 })
}
