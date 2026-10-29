import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDialogueCommands, dialogueTarget } from '../tavern-plugin/lib/domain/dialogue-commands.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'

async function harness(t,{onProject,onRead,onUpdate,isRunning,onRecover}={}) {
  const root = await mkdtemp(join(tmpdir(),'dialogue-commands-')); t.after(()=>rm(root,{recursive:true,force:true}))
  let db, calls=0, failProjection=false
  const session = { id:'s', events:[], surface:{nodes:[]} }
  function start() {
    const commands = createDialogueCommands({
      read:id=>db.read(id), forSession:async id=>{if(id!=='s')return;const chat=await db.read('c');await onRead?.();return chat},
      update:async(...args)=>{await onUpdate?.(...args);return db.update(...args)}, session:()=>session,isRunning,
      project:async()=>{calls++;if(failProjection)throw Error('flush failed');await onProject?.()},
      recover:async()=>{await onRecover?.()}, present:async chat=>({chatId:chat.id,text:chat.messages.at(-1)?.text})
    })
    db=createChatPersistence({store:createChatJournalStore({dataRoot:root}),decorateHeader:commands.decorateHeader})
    return commands
  }
  let commands=start()
  await db.write({id:'c',sessionId:'s',mode:'story',timeline:{schemaVersion:1,branchId:'b',revision:1},messages:[{role:'assistant',turn:1,text:'before'}]})
  return {root,get commands(){return commands},get db(){return db},session,
    request:async(id='r',kind='saveBodyEdit',payload={texts:['after']})=>({requestId:id,kind,target:dialogueTarget(await db.read('c'),session),payload}),
    restart(){commands=start()},failProjection(value){failProjection=value},calls:()=>calls}
}

test('command effect and committed identity share the actual Chat journal transaction; duplicate never executes twice',async t=>{
  const h=await harness(t), req=await h.request();let executions=0
  const execute=async()=>{executions++;await h.db.update('c',c=>{c.messages.at(-1).text='after';return c},{source:'foreground.body-edit'}); const c=await h.db.read('c');assert.equal(c.dialogueCommands.entries.r.status,'committed');return {view:{text:'after'}}}
  const [a,b]=await Promise.all([h.commands.run('s',req,execute),h.commands.run('s',req,execute)])
  assert.equal(executions,1);assert.equal(a.command.status,'completed');assert.equal(b.command.resultId,a.command.resultId)
  h.restart();await h.commands.run('s',req,()=>assert.fail('no replay'))
  assert.equal((await h.db.read('c')).messages.at(-1).text,'after')
})

test('committed effect survives lost native flush; restart query only repairs projection',async t=>{
  const h=await harness(t),req=await h.request();h.failProjection(true)
  const response=await h.commands.run('s',req,async()=>{await h.db.update('c',c=>{c.messages.at(-1).text='saved';return c},{source:'foreground.body-edit'})})
  assert.equal(response.command.status,'projecting');assert.equal((await h.db.read('c')).messages.at(-1).text,'saved')
  h.restart();h.failProjection(false)
  const done=await h.commands.query('s','r');assert.equal(done.command.status,'completed');assert.equal(done.view.text,'saved')
})

test('same identity rejects changed arguments and stale or foreign targets do not write',async t=>{
  const h=await harness(t),req=await h.request()
  await h.commands.run('s',req,async()=>{await h.db.update('c',c=>c,{source:'foreground.body-edit'})})
  await assert.rejects(h.commands.run('s',{...req,payload:{texts:['different']}},()=>assert.fail()),/身份.*参数/)
  const stale=await h.commands.run('s',{...req,requestId:'new'},()=>assert.fail())
  assert.equal(stale.command.status,'failed');assert.match(stale.command.error,/目标.*变化/)
  await assert.rejects(h.commands.run('other',req,()=>assert.fail()),/会话/)
  await assert.rejects(h.commands.run('s',{...req,requestId:''},()=>assert.fail()),/requestId/)
})

test('rollback cannot erase prior identities and command receipt writes do not invalidate a ready undo point',async t=>{
  const h=await harness(t),req=await h.request()
  await h.commands.run('s',req,async()=>{await h.db.update('c',c=>{delete c.dialogueCommands;c.rollbackUndo={ready:true,storageRevision:c._storageRevision+1};return c},{source:'foreground.body-edit'})})
  const c=await h.db.read('c');assert.equal(c.dialogueCommands.entries.r.status,'completed');assert.equal(c.rollbackUndo.storageRevision,c._storageRevision)
})

test('durable uncommitted requests become interrupted after restart; no model execution is scheduled',async t=>{
  const h=await harness(t),req=await h.request();let release
  const started=h.commands.run('s',req,()=>new Promise(done=>{release=done}))
  for(let n=0;n<100&&!release;n++)await new Promise(done=>setTimeout(done,5))
  h.restart()
  const recovered=await h.commands.query('s','r');assert.equal(recovered.command.status,'interrupted')
  release();await started
  assert.equal((await h.commands.query('s','r')).command.status,'interrupted')
})

test('bounded journal patch atomically carries committed receipt without rewriting other floors',async t=>{
  const h=await harness(t),req=await h.request()
  const done=await h.commands.run('s',req,async()=>{
    const before=await h.db.read('c')
    const head=await h.db.patch('c',before._storageRevision,[{op:'set',path:['messages',0,'text'],value:'bounded'}],{source:'foreground.body-edit'})
    assert.equal(head.dialogueCommands.entries.r.status,'committed')
    assert.equal((await h.db.read('c')).messages[0].text,'bounded')
  })
  assert.equal(done.command.status,'completed')
})

test('real pinned native body edit keeps one command through failed flush and disk restore without a model replay',async t=>{
  assert.ok(process.env.DSH_BOOT_MODULE,'使用 DSH_BOOT_MODULE 指向 pinned 0.1.5-rc.2 runtime；此测试不跳过')
  const nativePackage=JSON.parse(await readFile(new URL('../../dsh-session/package.json',pathToFileURL(process.env.DSH_BOOT_MODULE)),'utf8'))
  assert.equal(nativePackage.version,'0.1.5-rc.2','native 回归必须运行于 pinned 版本')
  const {createInitializationNative}=await import('./fixtures/conversation-initialization-native.mjs')
  const {createBodyEditor,synchronizeBodyEdits}=await import('../tavern-plugin/lib/domain/body-editor.js')
  const {projectReplyLayers}=await import('../tavern-plugin/lib/domain/reply-presentation.js')
  const {createStoryTimeline}=await import('../tavern-plugin/lib/domain/story-timeline.js')
  let h,chatId, fail=true
  const commands=createDialogueCommands({
    read:id=>h.persistence.read(id),forSession:()=>h.persistence.read(chatId),update:(...a)=>h.persistence.update(...a),
    session:()=>h.target.session, recover:async()=>{},
    project:async()=>{if(fail)throw Error('projection failed');await synchronizeBodyEdits(h.target.session,await h.persistence.read(chatId),()=>h.checkpoint())},
    present:async c=>({text:c.messages.at(-1).text})
  })
  h=await createInitializationNative(process.env.DSH_BOOT_MODULE,{decorateHeader:commands.decorateHeader});t.after(()=>h.dispose())
  await h.importHistory({...h.input,operationId:'command-native',text:[{chat_metadata:{}},{is_user:false,mes:'开场'},{is_user:true,mes:'测试输入'},{is_user:false,mes:'原正文'}].map(JSON.stringify).join('\n')})
  const chat=await h.open().ensureOpening(h.input.sessionId);chatId=chat.id
  const editor=createBodyEditor({chats:{forSession:()=>h.persistence.read(chatId),update:h.persistence.update},
    sessions:{get:()=>h.target,flush:()=>h.checkpoint()},timeline:createStoryTimeline(),activity:()=>({busy:false}),project:async text=>projectReplyLayers(text),present:async c=>c})
  const edit=await editor.read(h.input.sessionId)
  const request={requestId:'native-edit',kind:'saveBodyEdit',target:dialogueTarget(await h.persistence.read(chatId),h.target.session),payload:{token:edit.token,texts:['改后正文']}}
  let editError
  const pending=await commands.run(h.input.sessionId,request,async()=>{
    try { return await editor.save(h.input.sessionId,request.payload) }
    catch(error) { editError=error;throw error }
  })
  assert.equal(pending.command.status,'projecting',editError?.stack || JSON.stringify(pending));assert.equal(h.requests.length,0)
  await h.restoreDetached();fail=false
  const restored=await commands.query(h.input.sessionId,request.requestId)
  assert.equal(restored.command.status,'completed');assert.equal(restored.view.text,'改后正文');assert.equal(h.requests.length,0)
  await commands.run(h.input.sessionId,request,()=>assert.fail('no repeated edit'))
})

for (const bounded of [false, true]) test(`completed replay does not reject the next foreground commit (${bounded?'bounded patch':'update'})`,async t=>{
  const h=await harness(t),req=await h.request('replay-1','replayTurn')
  const first=await h.commands.run('s',req,async()=>{
    await h.db.update('c',c=>{c.messages[0].text='replayed';c.nativeCommits={'1':{requestId:req.requestId}};return c},{source:'foreground.commit'})
  })
  assert.equal(first.command.status,'completed')
  const before=await h.db.read('c')
  if(bounded) await h.db.patch('c',before._storageRevision,[
    {op:'set',path:['nativeCommits','2'],value:{requestId:'ordinary-next'}},
    {op:'splice',path:['messages'],index:1,deleteCount:0,items:[{role:'assistant',turn:2,text:'next'}]}
  ],{source:'foreground.commit'})
  else await h.db.update('c',c=>{c.messages.push({role:'assistant',turn:2,text:'next'});c.nativeCommits['2']={requestId:'ordinary-next'};return c},{source:'foreground.commit'})
  const saved=await h.db.read('c')
  assert.equal(saved.messages.at(-1).text,'next')
  assert.equal(saved.dialogueCommands.entries['replay-1'].status,'completed')
  assert.equal(saved.dialogueRevision,before.dialogueRevision)
})

for (const bounded of [false,true]) test(`compensated rollback atomically fails its receipt and keeps prior identities (${bounded?'bounded patch':'update'})`,async t=>{
  const h=await harness(t)
  const prior=await h.request('prior')
  await h.commands.run('s',prior,async()=>{})
  const req=await h.request('rollback-1','rollbackTurn'),original=await h.db.read('c')
  const result=await h.commands.run('s',req,async()=>{
    await h.db.update('c',c=>{c.messages=[];return c},{source:'rollback'})
    if(bounded) {
      const current=await h.db.read('c')
      await h.db.patch('c',current._storageRevision,[{op:'set',path:['messages'],value:original.messages}],{source:'rollback.abort'})
    } else await h.db.update('c',()=>structuredClone(original),{source:'rollback.abort'})
    const restored=await h.db.read('c')
    assert.equal(restored.dialogueCommands.entries['rollback-1'].status,'failed')
    throw Error('native host refused replacement; rollback compensated')
  })
  assert.equal(result.command.status,'failed')
  assert.equal(result.command.resultId,undefined)
  assert.equal(result.view.text,'before')
  assert.equal((await h.db.read('c')).dialogueCommands.entries.prior.status,'completed')
  h.restart()
  assert.equal((await h.commands.query('s','rollback-1')).command.status,'failed')
  await h.commands.run('s',req,()=>assert.fail('compensated command cannot execute twice'))
})

test('changed duplicate is rejected even while an unrelated request is active',async t=>{
  const h=await harness(t),req=await h.request('edit-1')
  await h.commands.run('s',req,async()=>{await h.db.update('c',c=>{c.messages[0].text='after';return c},{source:'foreground.body-edit'})})
  let release,entered
  const hold=new Promise(done=>{release=done}),started=new Promise(done=>{entered=done})
  const pending=h.commands.run('s',await h.request('regen-2','regenBody'),async()=>{entered();await hold})
  await started
  try {
    await assert.rejects(h.commands.run('s',{...req,payload:{texts:['different']}},()=>assert.fail('must not execute')),/身份.*参数/)
    assert.equal((await h.db.read('c')).dialogueCommands.entries['edit-1'].status,'completed')
  } finally {release();await pending}
})

for (const requestId of ['constructor','__proto__','prototype']) test(`reserved requestId ${requestId} fails closed on run and query`,async t=>{
  const h=await harness(t),before=await h.db.read('c'),req=await h.request(requestId)
  await assert.rejects(h.commands.run('s',req,()=>assert.fail('reserved identity cannot execute')),/requestId/)
  await assert.rejects(h.commands.query('s',requestId),/requestId/)
  assert.deepEqual(await h.db.read('c'),before)
})

for (const [name,damage] of [
  ['null journal',()=>null],
  ['array journal',()=>[]],
  ['unknown schema',j=>({...j,schema:2})],
  ['missing entries',()=>({schema:1})],
  ['null entries',j=>({...j,entries:null})],
  ['array entries',j=>({...j,entries:[]})],
  ['invalid receipt',j=>({...j,entries:{r:null}})],
  ['unknown kind',j=>{j.entries.r.kind='unknown';return j}],
  ['unknown status',j=>{j.entries.r.status='unknown';return j}],
  ['wrong identity',j=>{j.entries.r.requestId='other';return j}],
  ['wrong session',j=>{j.entries.r.sessionId='other';return j}],
  ['wrong target',j=>{j.entries.r.target.chatId='other';return j}],
  ['wrong target session',j=>{j.entries.r.target.sessionId='other';return j}],
  ['missing completion identity',j=>{delete j.entries.r.resultId;return j}],
  ['wrong completion identity',j=>{j.entries.r.resultId='dialogue:other';return j}],
  ['invalid hash',j=>{j.entries.r.hash='';return j}],
  ['reserved journal identity',j=>{const r=j.entries.r;r.requestId='constructor';j.entries={constructor:r};return j}],
]) test(`damaged ${name} fails closed without executing, projecting, or overwriting receipts`,async t=>{
  const h=await harness(t),req=await h.request()
  await h.commands.run('s',req,async()=>{})
  const good=await h.db.read('c'),broken=damage(structuredClone(good.dialogueCommands))
  const raw=createChatJournalStore({dataRoot:h.root})
  await raw.update('c',c=>{c.dialogueCommands=broken;c._storageRevision++;return c})
  h.restart()
  const before=await h.db.read('c'),calls=h.calls()
  const corrupt=error=>error.code==='DSH_TAVERN_DIALOGUE_JOURNAL_INVALID'
  await assert.rejects(h.commands.query('s','r'),corrupt)
  await assert.rejects(h.commands.run('s',{...req,requestId:'new'},()=>assert.fail('must not execute')),corrupt)
  await assert.rejects(h.commands.admitInput('s',()=>assert.fail('damaged journal must not queue a prompt')),corrupt)
  assert.throws(()=>h.commands.assertInput(before,{source:{kind:'user'}}),corrupt)
  await assert.rejects(h.db.update('c',c=>{c.messages[0].text='overwrite';return c},{source:'rollback'}),corrupt)
  assert.deepEqual(await h.db.read('c'),before)
  assert.equal(h.calls(),calls)
})

test('busy rejection remains durable and never executes after restart',async t=>{
  const h=await harness(t),first=await h.request('active')
  let release,entered
  const hold=new Promise(done=>{release=done}),started=new Promise(done=>{entered=done})
  const running=h.commands.run('s',first,async()=>{entered();await hold})
  await started
  const blocked=await h.request('blocked')
  try {
    const failed=await h.commands.run('s',blocked,()=>assert.fail('busy request must not execute'))
    assert.equal(failed.command.status,'failed')
    assert.match(failed.command.error,/未完成操作/)
    assert.equal((await h.db.read('c')).dialogueCommands.entries.blocked.status,'failed')
  } finally {release();await running}
  h.restart()
  assert.equal((await h.commands.run('s',blocked,()=>assert.fail('busy rejection must stay terminal'))).command.status,'failed')
  await assert.rejects(h.commands.run('s',{...blocked,payload:{texts:['changed']}},()=>assert.fail()),/身份.*参数/)
})

test('late replay commit remains rejected after interruption',async t=>{
  const h=await harness(t),req=await h.request('late-replay','replayTurn')
  const interrupted=await h.commands.run('s',req,async()=>{})
  assert.equal(interrupted.command.status,'interrupted')
  const before=await h.db.read('c')
  await assert.rejects(h.db.update('c',c=>{
    c.nativeCommits={'1':{requestId:req.requestId}};c.messages[0].text='late';return c
  },{source:'foreground.commit'}),/拒绝迟到写入/)
  assert.deepEqual(await h.db.read('c'),before)
})

test('concurrent restart queries coalesce native recovery and projection',async t=>{
  let entered,release
  const started=new Promise(done=>{entered=done}),hold=new Promise(done=>{release=done})
  const h=await harness(t,{onProject:async()=>{entered();await hold}}),req=await h.request()
  h.failProjection(true)
  const pending=await h.commands.run('s',req,async()=>{
    await h.db.update('c',c=>{c.messages[0].text='saved';return c},{source:'foreground.body-edit'})
  })
  assert.equal(pending.command.status,'projecting')
  h.restart();h.failProjection(false)
  const calls=h.calls()
  const queries=[h.commands.query('s','r'),h.commands.query('s','r')]
  try {await started;assert.equal(h.calls(),calls+1)} finally {release()}
  const results=await Promise.all(queries)
  assert.deepEqual(results.map(r=>r.command.status),['completed','completed'])
  assert.equal(h.calls(),calls+1)
})

test('prompt reserves synchronously before reading Chat: competing command is durably rejected',async t=>{
  let entered,release,reads=0,invoked=0,executed=0
  const started=new Promise(done=>{entered=done}),hold=new Promise(done=>{release=done})
  const h=await harness(t,{onRead:async()=>{if(++reads===1){entered();await hold}}}),req=await h.request('blocked-by-input')
  const admission=h.commands.admitInput('s',async()=>{invoked++;return 'queued'})
  await started
  try {
    await assert.rejects(h.commands.admitInput('s',()=>assert.fail('second prompt must not queue')),/输入|未完成/)
    const result=await h.commands.run('s',req,async()=>{executed++})
    assert.equal(result.command.status,'failed')
    assert.match(result.command.error,/输入/)
    assert.equal(executed,0)
    assert.equal(invoked,0)
  } finally {release()}
  assert.equal(await admission,'queued')
  assert.equal(invoked,1)
})

test('command reserves active before persistence: stale clean Chat must not admit a draft',async t=>{
  let entered,release,updates=0,invoked=0,draft='unsent draft'
  const started=new Promise(done=>{entered=done}),hold=new Promise(done=>{release=done})
  const h=await harness(t,{onUpdate:async()=>{if(++updates===1){entered();await hold}}}),req=await h.request()
  const running=h.commands.run('s',req,async()=>{})
  await started
  try {
    assert.equal((await h.db.read('c')).dialogueCommands,undefined)
    await assert.rejects(h.commands.admitInput('s',()=>{invoked++;draft='';return 'queued'}),/未完成|确认/)
    assert.equal(invoked,0)
    assert.equal(draft,'unsent draft')
  } finally {release();await running}
  assert.equal(await h.commands.admitInput('s',()=>{draft='';return 'queued'}),'queued')
})

test('prompt holds reservation through invoke resolution; isRunning protects the later generation',async t=>{
  let entered,release,running=false,executed=0
  const started=new Promise(done=>{entered=done}),hold=new Promise(done=>{release=done})
  const h=await harness(t,{isRunning:()=>running}),req=await h.request('during-admission')
  const prompt=h.commands.admitInput('s',async()=>{entered();await hold;running=true;return 'queued'})
  await started
  try {
    assert.equal((await h.commands.run('s',req,()=>{executed++})).command.status,'failed')
  } finally {release();await prompt}
  const second=await h.request('during-generation')
  assert.equal((await h.commands.run('s',second,()=>{executed++})).command.status,'failed')
  assert.equal(executed,0)
  running=false
  assert.equal(await h.commands.admitInput('s',()=> 'next prompt'),'next prompt')
})

for(const kind of ['regenBody','replayTurn']) test(`internal ${kind} prompt admission uses only the live same-session scope`,async t=>{
  const h=await harness(t),req=await h.request('internal-'+kind,kind)
  let invoked=0
  const result=await h.commands.run('s',req,async()=>{
    assert.equal(await h.commands.admitInput('s',()=>{invoked++;return 'queued'}),'queued')
    await assert.rejects(h.commands.admitInput('foreign',()=>assert.fail('foreign session must not bypass guard')),/会话/)
  })
  assert.equal(invoked,1)
  assert.equal(result.command.status,'interrupted') // No foreground commit in this admission-only fixture.
})

test('persisted pending receipt rejects a draft before downstream admission after restart',async t=>{
  const h=await harness(t),req=await h.request()
  h.failProjection(true)
  await h.commands.run('s',req,async()=>{await h.db.update('c',c=>{c.messages[0].text='saved';return c},{source:'foreground.body-edit'})})
  h.restart()
  let draft='keep me',calls=0
  await assert.rejects(h.commands.admitInput('s',()=>{calls++;draft=''}),/确认|未完成/)
  assert.equal(draft,'keep me');assert.equal(calls,0)
  assert.equal((await h.db.read('c')).dialogueCommands.entries.r.status,'projecting')
})

test('failed input read or invoke releases its reservation without consuming the draft',async t=>{
  let failRead=true,calls=0
  const h=await harness(t,{onRead:()=>{if(failRead)throw Error('read unavailable')}})
  await assert.rejects(h.commands.admitInput('s',()=>{calls++}),/read unavailable/)
  failRead=false
  await assert.rejects(h.commands.admitInput('s',()=>{calls++;throw Error('admission failed')}),/admission failed/)
  assert.equal(await h.commands.admitInput('s',()=>{calls++;return 'queued'}),'queued')
  assert.equal(calls,2)
})

test('body-edit scope and interrupted replay scope cannot bypass admission',async t=>{
  const h=await harness(t)
  const edit=await h.request('edit-scope')
  const a=await h.commands.run('s',edit,async()=>{
    await assert.rejects(h.commands.admitInput('s',()=>assert.fail('body edit has no model admission')),/确认|未完成/)
  })
  assert.equal(a.command.status,'completed')
  const replay=await h.request('stopped-replay','replayTurn')
  let rejection,invoked=0
  const b=await h.commands.run('s',replay,async()=>{
    await h.db.update('c',c=>{c.dialogueCommands.entries['stopped-replay'].status='interrupted';return c},{source:'dialogue.command.state'})
    try {await h.commands.admitInput('s',()=>{invoked++})} catch(error) {rejection=error}
  })
  assert.equal(b.command.status,'interrupted')
  assert.match(rejection?.message || '',/确认|未完成/)
  assert.equal(invoked,0)
})

test('reserved proto entry from an adapter is rejected without touching persistence or prompt admission',async t=>{
  const h=await harness(t),req=await h.request()
  await h.commands.run('s',req,async()=>{})
  const chat=await h.db.read('c')
  chat.dialogueCommands.entries={['__proto__']:{...chat.dialogueCommands.entries.r,requestId:'__proto__'}}
  const denied=()=>assert.fail('corrupt journal must have no side effects')
  const commands=createDialogueCommands({read:async()=>chat,forSession:async()=>chat,update:denied,session:denied,project:denied,recover:denied,present:denied})
  const corrupt=error=>error.code==='DSH_TAVERN_DIALOGUE_JOURNAL_INVALID'
  await assert.rejects(commands.query('s','r'),corrupt)
  await assert.rejects(commands.run('s',req,denied),corrupt)
  await assert.rejects(commands.admitInput('s',denied),corrupt)
  assert.throws(()=>commands.decorateHeader(chat,{...chat},{source:'rollback'}),corrupt)
})

test('internal prompt admission still reserves the session against a second internal prompt',async t=>{
  const h=await harness(t),req=await h.request('internal-serialized','replayTurn')
  let entered,release,rejected=false,calls=0
  const started=new Promise(done=>{entered=done}),hold=new Promise(done=>{release=done})
  await h.commands.run('s',req,async()=>{
    const first=h.commands.admitInput('s',async()=>{calls++;entered();await hold})
    await started
    try {await h.commands.admitInput('s',()=>{calls++})} catch {rejected=true}
    finally {release();await first}
  })
  assert.equal(rejected,true)
  assert.equal(calls,1)
})

for(const bounded of [false,true]) for(const kind of ['replayTurn','undoRollbackTurn','rollbackTurn']) {
  test(`${kind} keeps commit-time results when all later receipt writes fail (${bounded?'bounded patch':'update'})`,async t=>{
    let committed=false,failReceipts=true
    const h=await harness(t,{onUpdate:(_id,_mutate,metadata)=>{
      if(committed && failReceipts && metadata.source==='dialogue.command.state') throw Error('receipt storage unavailable after commit')
    }}),req=await h.request('atomic-result-'+kind,kind)
    const cleanup={clearedInput:{turn:7,userText:'original draft'},clearedIncompleteTurns:[7,8]}
    const expected=kind==='rollbackTurn'?cleanup:kind==='replayTurn'?{replayed:true}:{undoneRollback:true}
    const metadata={source:kind==='replayTurn'?'foreground.commit':kind==='undoRollbackTurn'?'rollback.undo':'rollback.interrupted',
      ...(kind==='rollbackTurn'?{dialogueResult:cleanup}:{})}
    await assert.rejects(h.commands.run('s',req,async()=>{
      const before=await h.db.read('c')
      if(bounded) {
        const changes=[{op:'set',path:['messages',0,'text'],value:'committed effect'}]
        if(kind==='replayTurn')changes.push({op:'set',path:['nativeCommits'],value:{'2':{requestId:req.requestId}}})
        await h.db.patch('c',before._storageRevision,changes,metadata)
      } else await h.db.update('c',c=>{
        c.messages[0].text='committed effect'
        if(kind==='replayTurn')c.nativeCommits={'2':{requestId:req.requestId}}
        return c
      },metadata)
      committed=true
      return {view:{}}
    }),/receipt storage unavailable after commit/)
    const durable=await h.db.read('c')
    assert.equal(durable.messages[0].text,'committed effect')
    assert.equal(durable.dialogueCommands.entries[req.requestId].status,'committed')
    assert.deepEqual(durable.dialogueCommands.entries[req.requestId].result,expected)
    failReceipts=false;h.restart()
    const recovered=await h.commands.query('s',req.requestId)
    assert.equal(recovered.command.status,'completed')
    assert.deepEqual(recovered.operationResult,expected)
    assert.deepEqual((await h.commands.run('s',req,()=>assert.fail('result recovery must never replay'))).operationResult,expected)
  })
}

test('post-execute result whitelist keeps clearedIncompleteTurns and preserves commit-time cleanup metadata',async t=>{
  const h=await harness(t),req=await h.request('cleanup-result','rollbackTurn')
  const clearedInput={turn:7,userText:'original draft'}
  const result=await h.commands.run('s',req,async()=>{
    await h.db.update('c',c=>{c.messages=[];return c},{source:'rollback.interrupted',dialogueResult:{clearedInput,clearedIncompleteTurns:1}})
    return {view:{clearedIncompleteTurns:2,unlisted:'must not persist'}}
  })
  assert.equal(result.command.status,'completed')
  assert.deepEqual(result.operationResult,{clearedInput,clearedIncompleteTurns:2})
  h.restart()
  assert.deepEqual((await h.commands.query('s',req.requestId)).operationResult,{clearedInput,clearedIncompleteTurns:2})
})
test('failed precommit compensation remains pending and blocks new input until original state is recovered',async t=>{
 let broken=true
 const h=await harness(t,{onRecover:()=>{if(broken)throw Error('disk unavailable')}})
 const req=await h.request('recovery-failed','regenBody')
 const result=await h.commands.run('s',req,async()=>{throw Error('model interrupted')})
 assert.equal(result.command.status,'running')
 await assert.rejects(h.commands.admitInput('s',()=>assert.fail('must not admit while original body recovery failed')),/确认|未完成/)
 h.restart()
 await assert.rejects(h.commands.query('s',req.requestId),/disk unavailable/)
 broken=false
 assert.equal((await h.commands.query('s',req.requestId)).command.status,'interrupted')
 assert.equal(await h.commands.admitInput('s',()=> 'queued'),'queued')
 assert.equal((await h.db.read('c')).messages[0].text,'before')
})
for (const kind of ['regenBody','replayTurn']) test(`persisted queued ${kind} cannot resume a model merely by matching its old source identity`,async t=>{
 const h=await harness(t),req=await h.request('queued-old',kind)
 let entered,release
 const ready=new Promise(done=>entered=done),hold=new Promise(done=>release=done)
 const live=h.commands.run('s',req,async()=>{
  await h.db.update('c',chat=>{chat.regenRecovery={id:'old-generation'};return chat},{source:'test.regen-marker'})
  entered();await hold
 })
 await ready
 const message=kind==='regenBody'?{source:{kind:'plugin',plugin:'dsh-tavern-regen',regenerationId:'old-generation'}}:
  {source:{kind:'user',rpcId:req.requestId}}
 h.commands.assertInput(await h.db.read('c'),message)
 h.restart()
 const awaitedChat=await h.db.read('c')
 try {assert.throws(()=>h.commands.assertInput(awaitedChat,message),/恢复|确认|未完成/)} finally {release();await live}
})

test('archive and pending metadata block ordinary admission but preserve explicit resource recovery',async t=>{
 const h=await harness(t);let prompts=0
 await h.db.update('c',c=>{c.mobileArchived=true;return c})
 await assert.rejects(h.commands.admitInput('s',async()=>prompts++),/已归档/)
 await h.commands.admitResource('s',async()=>{})
 await h.db.update('c',c=>{c.mobileArchived=false;c.mobileConversationManagement={schema:1,version:1,requests:{r:{status:'committed'}}};return c})
 await assert.rejects(h.commands.admitInput('s',async()=>prompts++),/会话管理待同步/)
 await h.commands.admitResource('s',async()=>{})
 assert.equal(prompts,0)
})
test('pending management and archive also reject durable non-model commands',async t=>{
 const h=await harness(t);let invoked=0
 for(const [id,field] of [['pending',{mobileConversationManagement:{schema:1,version:1,requests:{r:{status:'committed'}}}}],['archive',{mobileArchived:true}]]){
  await h.db.update('c',c=>Object.assign(c,field))
  const current=await h.db.read('c')
  assert.throws(()=>h.commands.assertInput(current,{source:{kind:'user'}}),/已归档|会话管理待同步/)
  const response=await h.commands.run('s',await h.request(id),async()=>invoked++)
  assert.equal(response.command.status,'failed')
 }
 assert.equal(invoked,0)
 assert.equal((await h.db.read('c')).messages.at(-1).text,'before')
})
test('conversation metadata and completion commits preserve valid undo with or without dialogue receipts',async t=>{
 const h=await harness(t)
 await h.db.update('c',c=>{c.rollbackUndo={ready:true,storageRevision:c._storageRevision+1};return c})
 for(const title of ['renamed','completion']){
  const current=await h.db.read('c')
  await h.db.patch('c',current._storageRevision,[{op:'set',path:['title'],value:title}],{source:'conversation.mobile-metadata',touchUpdatedAt:false})
  const saved=await h.db.read('c')
  assert.equal(saved.rollbackUndo.storageRevision,saved._storageRevision)
 }
})
