import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createChatPersistence } from '../tavern-plugin/lib/domain/chat-persistence.js'
import { createChatJournalStore } from '../tavern-plugin/lib/domain/chat-journal-store.js'

const marker={schema:1,messageCount:2,turn:2,atSeq:9}
async function fixture(t){
 const root=await mkdtemp(join(tmpdir(),'fork-floor-'));t.after(()=>rm(root,{recursive:true,force:true}))
 const db=createChatPersistence({store:createChatJournalStore({dataRoot:root,newConversations:true})})
 await db.write({id:'child',sessionId:'session-child',mode:'story',mobileForkBoundary:marker,messages:[{role:'user',text:'old ID child-parent'},{role:'assistant',turn:2,text:'inherited'}]})
 return db
}
test('继承前缀在patch、update、write及删除保护标记时都不可改；新轮次仍可写与回退',async t=>{
 const db=await fixture(t),old=await db.read('child')
 await assert.rejects(db.patch('child',old._storageRevision,[{op:'set',path:['messages',1,'text'],value:'changed'}]),{code:'MOBILE_FORK_HISTORY_READ_ONLY'})
 await assert.rejects(db.update('child',chat=>{chat.messages[0].text='changed';return chat}),{code:'MOBILE_FORK_HISTORY_READ_ONLY'})
 const changed=structuredClone(old);changed.messages[1].text='changed'
 await assert.rejects(db.write(changed),{code:'MOBILE_FORK_HISTORY_READ_ONLY'})
 await assert.rejects(db.update('child',chat=>{delete chat.mobileForkBoundary;return chat}),{code:'MOBILE_FORK_HISTORY_READ_ONLY'})
 await db.update('child',chat=>{chat.messages.push({role:'user',text:'new'},{role:'assistant',turn:3,text:'new reply'});return chat})
 let current=await db.read('child');assert.equal(current.messages.length,4)
 await db.patch('child',current._storageRevision,[{op:'set',path:['messages',3,'text'],value:'edited new'}])
 await db.update('child',chat=>{chat.messages.splice(2);return chat})
 current=await db.read('child');assert.deepEqual(current.messages,old.messages);assert.deepEqual(current.mobileForkBoundary,marker)
})
test('补丁别名、整数组替换、修改边界字段和插入旧楼层均拒绝，元数据/诊断可更新',async t=>{
 const db=await fixture(t)
 for(const change of [
  {op:'set',path:['messages','length'],value:0},
  {op:'set',path:['messages'],value:[]},
  {op:'set',path:['mobileForkBoundary','messageCount'],value:1},
  {op:'splice',path:['messages'],index:0,deleteCount:0,items:[{role:'user',text:'insert'}]},
  {op:'delete',path:['messages',0]}
 ])await assert.rejects(db.patch('child',(await db.read('child'))._storageRevision,[change]),{code:'MOBILE_FORK_HISTORY_READ_ONLY'})
 await db.update('child',chat=>{chat.title='new title';chat.messages[0].displayRuntime={height:100};return chat})
 assert.equal((await db.read('child')).title,'new title')
})

test('边界必须落在对应的完整assistant，拒绝伪造用户边界和错误轮次',async t=>{
 const db=await fixture(t),chat=await db.read('child')
 for(const invalid of [{...marker,messageCount:1},{...marker,turn:3}]){
  await assert.rejects(db.write({...structuredClone(chat),id:'invalid-'+invalid.messageCount+'-'+invalid.turn,_storageRevision:0,mobileForkBoundary:invalid}),{code:'MOBILE_FORK_BOUNDARY_INVALID'})
 }
})
test('继承行整行缓存恢复允许，但夹带正文改动仍拒绝',async t=>{
 const db=await fixture(t),before=await db.read('child'),row={...before.messages[1],tavernPluginData:{template_display:{html:'cached'}}}
 await db.patch('child',before._storageRevision,[{op:'set',path:['messages',1],value:row}])
 const current=await db.read('child')
 assert.equal(current.messages[1].text,'inherited')
 assert.deepEqual(current.messages[1].tavernPluginData,row.tavernPluginData)
 await assert.rejects(db.patch('child',current._storageRevision,[{op:'set',path:['messages',1],value:{...row,text:'changed'}}]),{code:'MOBILE_FORK_HISTORY_READ_ONLY'})
})
test('同步read适配器仍支持补丁保存',async()=>{
 let value={id:'sync',sessionId:'s',messages:[],_storageRevision:1}
 const store={update(){throw new Error('unexpected update')},remove(){},read:()=>structuredClone(value),patch:(_id,revision,changes)=>{assert.equal(revision,value._storageRevision);value={...value,title:changes.find(c=>c.path[0]==='title').value,_storageRevision:revision+1};return structuredClone(value)}}
 const db=createChatPersistence({store})
 await db.patch('sync',1,[{op:'set',path:['title'],value:'saved'}])
 assert.equal(value.title,'saved')
})
