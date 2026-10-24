import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDialogueCommands, dialogueTarget } from '../tavern-plugin/lib/domain/dialogue-commands.js'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'

async function harness(t) {
  const root = await mkdtemp(join(tmpdir(),'dialogue-commands-')); t.after(()=>rm(root,{recursive:true,force:true}))
  let db, calls=0, failProjection=false
  const session = { id:'s', events:[], surface:{nodes:[]} }
  function start() {
    const commands = createDialogueCommands({
      read:id=>db.read(id), forSession:id=>id==='s'?db.read('c'):undefined,
      update:(...args)=>db.update(...args), session:()=>session,
      project:async()=>{calls++;if(failProjection)throw Error('flush failed')},
      recover:async()=>{}, present:async chat=>({chatId:chat.id,text:chat.messages.at(-1)?.text})
    })
    db=createChatPersistence({store:createChatJournalStore({dataRoot:root}),decorateHeader:commands.decorateHeader})
    return commands
  }
  let commands=start()
  await db.write({id:'c',sessionId:'s',mode:'story',timeline:{schemaVersion:1,branchId:'b',revision:1},messages:[{role:'assistant',turn:1,text:'before'}]})
  return {get commands(){return commands},get db(){return db},session,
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

test('real pinned native body edit keeps one command through failed flush and disk restore without a model replay', {skip:!process.env.DSH_BOOT_MODULE},async t=>{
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
  const pending=await commands.run(h.input.sessionId,request,()=>editor.save(h.input.sessionId,request.payload))
  assert.equal(pending.command.status,'projecting');assert.equal(h.requests.length,0)
  await h.restoreDetached();fail=false
  const restored=await commands.query(h.input.sessionId,request.requestId)
  assert.equal(restored.command.status,'completed');assert.equal(restored.view.text,'改后正文');assert.equal(h.requests.length,0)
  await commands.run(h.input.sessionId,request,()=>assert.fail('no repeated edit'))
})
