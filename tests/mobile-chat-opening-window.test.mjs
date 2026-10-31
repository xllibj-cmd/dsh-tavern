import test from 'node:test'
import assert from 'node:assert/strict'
import {createMobileChatOpeningWindow} from '../tavern-plugin/lib/domain/mobile-chat-opening-window.js'

test('普通手机窗口不受historyFrom扩展，旧格式不进入全量兼容读取',async()=>{
 let version='native:v1',reads=0
 const rows=Array.from({length:600},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',turn:Math.floor(i/2)+1,text:'正文'+i}))
 const read=createMobileChatOpeningWindow({links:async()=>({s:'chat',alias:'chat'}),persistence:{version:async()=>version,readWindow:async(id,args)=>{
  reads++;assert.equal(id,'chat');assert.deepEqual(args,{limit:40})
  return {chat:{id,sessionId:'s',mode:'story',backgroundConfigVersion:1,conversationFeaturesVersion:1,messages:rows.slice(-40)},from:560,to:599,messageCount:600,revision:7}
 }}})
 const result=await read('s',0)
 assert.equal(reads,1);assert.equal(result.from,560);assert.equal(result.chat.messages[0].turn,281)
 await assert.rejects(read('alias'),/MOBILE_CHAT_WINDOW_SESSION/)
 version='legacy:v1';const before=reads
 await assert.rejects(read('s',0),/MOBILE_HISTORY_MIGRATION_REQUIRED/)
 assert.equal(reads,before,'legacy must be stopped before reading its body')
})

test('真实原生存档300轮读取末40条，短局仍走同一窗口、不触碰旧数据',async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises'),{tmpdir}=await import('node:os'),{join}=await import('node:path')
 const {createChatJournalStore}=await import('../tavern-plugin/lib/domain/chat-journal-store.js')
 const {createChatPersistence}=await import('../tavern-plugin/lib/domain/chat-persistence.js')
 const root=await mkdtemp(join(tmpdir(),'mobile-chat-window-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const persistence=createChatPersistence({store:createChatJournalStore({dataRoot:root,newConversations:true})})
 const messages=Array.from({length:600},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',turn:Math.floor(i/2)+1,text:'正文'+i}))
 await persistence.write({id:'chat',sessionId:'s',mode:'story',backgroundConfigVersion:1,conversationFeaturesVersion:1,messages})
 const read=createMobileChatOpeningWindow({links:async()=>({s:'chat'}),persistence})
 const before=await persistence.version('chat')
 const page=await read('s',0)
 assert.equal(page.from,560);assert.equal(page.to,599);assert.equal(page.messageCount,600)
 assert.equal(page.chat.messages.length,40);assert.equal(page.chat.messages[0].id,'m560');assert.equal(page.chat.messages[0].turn,281)
 assert.equal(await persistence.version('chat'),before)
 await persistence.write({...page.chat,messages:messages.slice(0,2)})
 const short=await read('s');assert.equal(short.from,0);assert.equal(short.chat.messages.length,2)
})
