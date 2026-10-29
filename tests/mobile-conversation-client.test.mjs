import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileConversationClient, reconcileMobileConversation } from '../tavern-plugin/src/client/modules/mobile-conversation-client.js'
import { createDialogueOutbox } from '../tavern-plugin/src/client/modules/dialogue-outbox.js'
import { createMobileConversationManagement } from '../tavern-plugin/lib/domain/mobile-conversation-management.js'
function fixture(){
 const data=new Map(),calls=[],chats={s:{id:'chat',sessionId:'s',title:'Old',messages:[{text:'keep'}]}}
 const storage={get length(){return data.size},key:index=>[...data.keys()][index],getItem:key=>data.get(key)??null,setItem:(key,value)=>data.set(key,value),removeItem:key=>data.delete(key)}
 let failAfter=false,failBefore=false,failCancel=false,ids=0
 const api=createMobileConversationManagement({forSession:async id=>structuredClone(chats[id]),read:async()=>structuredClone(chats.s),update:async(_id,mutate)=>{chats.s=await mutate(structuredClone(chats.s))},project:async()=>{},exclusive:async(_id,work)=>work()})
 const call=async(method,args)=>{
  calls.push({method,args:structuredClone(args)})
  if(method==='getMobileConversationManagement')return {target:await api.view(args.sessionId)}
  if(method==='queryMobileConversationManagement')return api.query(args.sessionId,args.requestId)
  if(method==='cancelMobileConversationManagement'){const result=await api.cancel(args.sessionId,args.request);if(failCancel)throw Error('cancellation reply lost');return result}
  if(method==='submitMobileConversationManagement'){
   if(failBefore)throw Error('connection lost before delivery')
   const result=await api.run(args.sessionId,args.request)
   if(failAfter)throw Error('response lost')
   return result
  }
  throw Error(method)
 }
 return {storage,data,calls,chats,api,newClient:()=>createMobileConversationClient({storage,call,createOutbox:createDialogueOutbox,id:()=>`request-${++ids}`}),loseReply:value=>failAfter=value,loseRequest:value=>failBefore=value,loseCancellationReply:value=>failCancel=value}
}
test('响应丢失后重建客户端，只查询原身份并清除匹配回执，不重复改名',async()=>{
 const f=fixture();f.data.set('unrelated-secret','DO_NOT_READ')
 f.loseReply(true);await assert.rejects(f.newClient().submit('s','rename','New'),/response lost/)
 const client=f.newClient(),pending=client.pending()
 assert.equal(pending.length,1);assert.equal(pending[0].requestId,'request-1')
 assert.equal(f.chats.s.title,'New')
 const reply=await client.recover('request-1')
 assert.equal(reply.command.status,'completed');assert.equal(client.pending().length,0)
 assert.equal(f.calls.filter(c=>c.method==='submitMobileConversationManagement').length,1)
 assert.equal(f.data.get('unrelated-secret'),'DO_NOT_READ')
 assert.equal(f.chats.s.messages[0].text,'keep')
})
test('未知原请求核对不重发；手动重试沿用原身份',async()=>{
 const f=fixture(),client=f.newClient();f.loseRequest(true)
 await assert.rejects(client.submit('s','rename','New'),/before delivery/)
 assert.equal((await client.recover('request-1')).command.status,'pending')
 assert.equal(f.calls.filter(c=>c.method==='submitMobileConversationManagement').length,1)
 await assert.rejects(client.submit('s','archive'),/待确认/)
 f.loseRequest(false)
 assert.equal((await client.retry('request-1')).command.status,'completed')
 assert.deepEqual(f.calls.filter(c=>c.method==='submitMobileConversationManagement').map(c=>c.args.request.requestId),['request-1','request-1'])
})
test('显式取消未知请求后迟到包不会更改标题；取消已提交请求不撤销其效果',async()=>{
 const f=fixture(),client=f.newClient();f.loseRequest(true)
 await assert.rejects(client.submit('s','rename','Never'))
 const late=f.calls.find(c=>c.method==='submitMobileConversationManagement').args
 assert.equal((await client.cancel('request-1')).command.status,'failed')
 assert.equal(client.pending().length,0)
 assert.equal((await f.api.run(late.sessionId,late.request)).command.status,'failed')
 assert.equal(f.chats.s.title,'Old')
 f.loseRequest(false);f.loseReply(true)
 await assert.rejects(client.submit('s','rename','New'))
 assert.equal((await client.cancel('request-2')).command.status,'completed')
 assert.equal(f.chats.s.title,'New')
})
test('存储写入失败不提交请求，损坏记录不静默覆盖，重复点击不排队执行',async()=>{
 const f=fixture(),client=f.newClient(),normal=f.storage.setItem
 f.storage.setItem=()=>{throw Error('quota exceeded')}
 await assert.rejects(client.submit('s','archive'),/quota/)
 assert.equal(f.calls.filter(c=>c.method==='submitMobileConversationManagement').length,0)
 f.storage.setItem=normal
 const first=client.submit('s','rename','Once')
 await assert.rejects(client.submit('s','rename','Twice'),/请等待/)
 await first;assert.equal(f.chats.s.title,'Once')
 f.data.set('dsh-tavern.mobile-conversation.v1:broken','not-json')
 assert.throws(()=>client.pending())
 await assert.rejects(client.submit('s','archive'))
 assert.equal(f.data.get('dsh-tavern.mobile-conversation.v1:broken'),'not-json')
})
test('独立标签请求各自保存身份，异步失败不能清除另一请求',async()=>{
 const f=fixture(),a=f.newClient(),b=f.newClient();f.loseReply(true)
 const outcomes=await Promise.allSettled([a.submit('s','rename','A'),b.submit('s','rename','B')])
 assert.ok(outcomes.every(result=>result.status==='rejected'))
 assert.equal(a.pending().length,2)
 await a.recover('request-1')
 assert.deepEqual(a.pending().map(r=>r.requestId),['request-2'])
 await b.cancel('request-2')
 assert.equal(b.pending().length,0)
 assert.equal(f.chats.s.title,'A')
})

test('提交沿用用户已预览的目标，不默默重读新版本覆盖并发修改',async()=>{
 const f=fixture(),client=f.newClient(),target=await client.prepare('s')
 await f.api.run('s',{requestId:'another',kind:'rename',target,title:'External'})
 await assert.rejects(client.submit('s','rename','My unsent title',target),{code:'MOBILE_CONVERSATION_STALE'})
 assert.equal(f.chats.s.title,'External')
 assert.equal(client.pending()[0].payload.title,'My unsent title')
 assert.equal(f.calls.filter(c=>c.method==='getMobileConversationManagement').length,1)
 await client.cancel('request-1')
 assert.equal(f.chats.s.title,'External')
})
test('命名空间外值不会被读取；结构损坏的待确认记录拒绝展示或提交',()=>{
 const f=fixture(),get=f.storage.getItem
 f.storage.getItem=name=>{assert.ok(name.startsWith('dsh-tavern.mobile-conversation.v1:'));return get(name)}
 f.data.set('model-secret','MUST_NOT_READ')
 assert.deepEqual(f.newClient().pending(),[])
 f.data.set('dsh-tavern.mobile-conversation.v1:bad',JSON.stringify({requestId:'bad',sessionId:'s',kind:'rename',target:{sessionId:'s',chatId:'chat',version:0,title:{bad:'object'},archived:false},payload:{title:'New'}}))
 assert.throws(()=>f.newClient().pending(),/记录损坏/)
})

test('终止请求已持久但回执丢失时保留身份；重建后核对失败回执，不复发原操作',async()=>{
 const f=fixture(),client=f.newClient();f.loseRequest(true)
 await assert.rejects(client.submit('s','rename','Never'))
 f.loseCancellationReply(true)
 await assert.rejects(client.cancel('request-1'),/cancellation reply lost/)
 assert.equal(client.pending().length,1)
 assert.equal((await f.newClient().recover('request-1')).command.status,'failed')
 assert.equal(client.pending().length,0)
 assert.equal(f.chats.s.title,'Old')
 assert.equal(f.calls.filter(c=>c.method==='submitMobileConversationManagement').length,1)
})

test('完成核对读取实时选择，不关闭后来打开的另一局；关闭失败仍通知刷新',async()=>{
 let selected='other',cleared=0,notified=0
 const result={command:{status:'completed'},target:{sessionId:'s',archived:true}}
 const deps={current:()=>selected,clear:()=>{cleared++},notify:()=>{notified++}}
 await reconcileMobileConversation(result,deps);assert.equal(cleared,0);assert.equal(notified,1)
 selected='s';await reconcileMobileConversation(result,deps);assert.equal(cleared,1)
 await assert.rejects(reconcileMobileConversation(result,{...deps,clear:()=>{throw Error('selection failed')}}),/selection failed/)
 assert.equal(notified,3)
})
