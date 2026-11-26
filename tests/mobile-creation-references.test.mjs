import test from 'node:test'
import assert from 'node:assert/strict'
import { createMobileCreationReferences } from '../tavern-plugin/lib/domain/mobile-creation-references.js'
const card={kind:'card',path:'cards/hero.json'}
const book={kind:'worldbook',path:'worldbooks/lore.json'}
function fixture(){
 let time=0,description='守灯者'
 const reads=[]
 const api=createMobileCreationReferences({now:()=>time,read:async reference=>{
  reads.push(reference.path)
  return reference.kind==='card'
   ? {name:'阿禾',description,first_mes:'灯亮了。',system_prompt:'不发这个字段',token:'不得出现在预览'}
   : {name:'河口',entries:{0:{comment:'渡口',content:'夜间通行'},1:{disable:true,content:'不发禁用条目'}}}
 }})
 return {api,reads,edit:value=>description=value,advance:amount=>{time+=amount}}
}
test('模型引用只包含用户预览的已选静态摘录；票据一次使用',async()=>{
 const {api,reads}=fixture()
 const preview=await api.preview([card,book])
 assert.deepEqual(preview.items.map(item=>item.label),['阿禾','河口'])
 assert.match(preview.items[0].text,/守灯者/)
 assert.match(preview.items[1].text,/夜间通行/)
 assert.doesNotMatch(JSON.stringify(preview),/不发|不得出现在预览|token|system_prompt/)
 assert.deepEqual(await api.take(preview.ticket),preview.items)
 assert.deepEqual(reads,[card.path,book.path,card.path,book.path])
 await assert.rejects(api.take(preview.ticket),{code:'MOBILE_CREATION_REFERENCE_STALE'})
})
test('变化、过期、跨类型、重选重复与任意路径在发送之前失败',async()=>{
 const {api,edit,advance,reads}=fixture()
 for(const refs of [[{...card,path:'cards/../private.json'}],[{...card,path:book.path}],[card,card],[{...book,path:'worldbooks//file.json'}]]){
  await assert.rejects(api.preview(refs),{code:'MOBILE_CREATION_REFERENCE_INVALID'})
 }
 assert.deepEqual(reads,[])
 const a=await api.preview([card]);edit('新文本')
 await assert.rejects(api.take(a.ticket),{code:'MOBILE_CREATION_REFERENCE_STALE'})
 const b=await api.preview([card]);advance(300000)
 await assert.rejects(api.take(b.ticket),{code:'MOBILE_CREATION_REFERENCE_STALE'})
})

test('长摘录按预览边界截短，随后加入动态内容仍会阻断',async()=>{
 const {api,edit}=fixture()
 const description='雨'.repeat(5990)
 edit(description)
 const preview=await api.preview([card])
 assert.equal(preview.items[0].text.length,3000)
 assert.equal(preview.items[0].truncated,true)
 assert.deepEqual(await api.take(preview.ticket),preview.items)
 const second=await api.preview([card])
 edit(description+'<% inert_fixture %>')
 await assert.rejects(api.take(second.ticket))
})

test('剧本票据在异步复读途中到期也不返回摘录', async()=>{
 let time=0,reads=0
 const api=createMobileCreationReferences({now:()=>time,read:async()=>{
  if(++reads===2){await Promise.resolve();time=300000}
  return '渡口的灯亮了。'
 }})
 const {ticket}=await api.preview([{kind:'script',path:'materials/夜巡.md'}])
 await assert.rejects(api.take(ticket),{code:'MOBILE_CREATION_REFERENCE_STALE'})
 await assert.rejects(api.take(ticket),{code:'MOBILE_CREATION_REFERENCE_STALE'})
 assert.equal(reads,2)
})
