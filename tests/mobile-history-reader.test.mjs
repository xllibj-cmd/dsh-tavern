import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileHistoryReader } from '../tavern-plugin/lib/domain/mobile-history-reader.js'
function fixture() {
 let stamp='v1', largest=0
 const rows=Array.from({length:600},(_,i)=>({id:'message-'+i,role:i%2?'assistant':'user',turn:Math.floor(i/2)+1,text:'城门 '+i+' café 😀 '.repeat(120)}))
 const positions=new Map()
 const reader=createMobileHistoryReader({
  resolve:async session=>session==='session'?{chatId:'chat',sessionId:session}:null,
  version:async()=>stamp,
  count:async()=>rows.length,
  rows:async(_id,from,limit)=>{largest=Math.max(largest,limit);return rows.slice(from,from+limit)},
  positions:{read:async key=>positions.get(key),write:async(key,value)=>positions.set(key,value)}
 })
 return {reader,rows,changed:()=>stamp='v2',largest:()=>largest}
}
test('300轮分页有界并完整保留中文emoji，游标不可跨会话或复用旧版本',async()=>{
 const h=fixture();let cursor, text='';let count=0
 do {const page=await h.reader.page({sessionId:'session',cursor});for(const row of page.rows)text+=row.text;cursor=page.next;count++}while(cursor)
 assert.equal(text,h.rows.map(row=>row.text).join(''));assert.ok(count>1);assert.ok(h.largest()<=30)
 const page=await h.reader.page({sessionId:'session'});h.changed()
 await assert.rejects(h.reader.page({sessionId:'session',cursor:page.next}),{code:'MOBILE_HISTORY_STALE'})
 await assert.rejects(h.reader.page({sessionId:'other',cursor:page.next}))
})
test('搜索逐批续读、纯文本匹配、版本变化拒绝结果',async()=>{
 const h=fixture();const result=await h.reader.search({sessionId:'session',query:'CAFÉ'})
 assert.ok(result.matches.length>0);assert.ok(result.next);assert.ok(h.largest()<=30)
 h.changed();await assert.rejects(h.reader.search({sessionId:'session',query:'CAFÉ',cursor:result.next}),{code:'MOBILE_HISTORY_STALE'})
})
test('阅读位置独立存储且验证消息身份，不写剧情版本',async()=>{
 const h=fixture();await h.reader.savePosition({sessionId:'session',index:2,messageId:'message-2',offset:1})
 assert.equal((await h.reader.position({sessionId:'session'})).messageId,'message-2')
 await assert.rejects(h.reader.savePosition({sessionId:'session',index:2,messageId:'message-3',offset:0}))
 h.rows.splice(2,1);assert.equal((await h.reader.position({sessionId:'session'})).status,'missing')
})
test('超长正文按JSON字节上限分块，转义和emoji无截断丢失',async()=>{
 const h=fixture();h.rows.splice(1);h.rows[0].text='"\\\n😀城门'.repeat(20000)
 let cursor, restored=''
 do {const page=await h.reader.page({sessionId:'session',cursor});assert.ok(Buffer.byteLength(JSON.stringify(page),'utf8')<=32768);restored+=page.rows.map(row=>row.text).join('');cursor=page.next}while(cursor)
 assert.equal(restored,h.rows[0].text)
})
test('搜索游标绑定查询；阅读位置拒绝拆开emoji的偏移',async()=>{
 const h=fixture();const page=await h.reader.search({sessionId:'session',query:'城门'})
 await assert.rejects(h.reader.search({sessionId:'session',query:'other',cursor:page.next}),{code:'MOBILE_HISTORY_CURSOR'})
 h.rows[0].text='😀'
 await assert.rejects(h.reader.savePosition({sessionId:'session',index:0,messageId:'message-0',offset:1}),{code:'MOBILE_HISTORY_POSITION'})
})
test('读取过程中会话重新绑定即拒绝旧结果，即使旧Chat版本未变',async()=>{
 let moved=false
 const reader=createMobileHistoryReader({resolve:async sessionId=>({chatId:moved?'new-chat':'chat',sessionId}),version:async()=> 'v1',count:async()=>1,rows:async()=>{moved=true;return [{id:'m',role:'assistant',text:'旧局'}]},positions:{}})
 await assert.rejects(reader.page({sessionId:'s'}),{code:'MOBILE_HISTORY_STALE'})
})
test('最新窗口、较早游标、搜索跳转及保存位置恢复均有版本绑定',async()=>{
 const h=fixture()
 const latest=await h.reader.page({sessionId:'session',latest:true})
 assert.equal(latest.rows[0].index,599)
 assert.ok(latest.previous)
 assert.equal((await h.reader.page({sessionId:'session',cursor:latest.previous})).rows[0].index,569)
 let found=await h.reader.search({sessionId:'session',query:'城门 124'})
 while(!found.matches.length && found.next)found=await h.reader.search({sessionId:'session',query:'城门 124',cursor:found.next})
 assert.equal((await h.reader.page({sessionId:'session',cursor:found.matches[0].cursor})).rows[0].index,124)
 await h.reader.savePosition({sessionId:'session',index:124,messageId:'message-124',offset:1})
 const saved=await h.reader.position({sessionId:'session'})
 assert.equal((await h.reader.page({sessionId:'session',cursor:saved.cursor})).rows[0].offset,1)
})
test('返回最新避开尾部不可见消息，不把未完成回复当作已保存正文',async()=>{
 const h=fixture();h.rows[599].hidden=true
 const page=await h.reader.page({sessionId:'session',latest:true})
 assert.equal(page.rows[0].index,598)
 assert.ok(page.rows.every(row=>row.index!==599))
})
