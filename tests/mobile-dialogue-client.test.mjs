import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createDialogueOutbox } from '../tavern-plugin/src/client/modules/dialogue-outbox.js'
const source=readFileSync(new URL('../tavern-plugin/src/client/main.js',import.meta.url),'utf8')
const wrapper=source.slice(source.indexOf('        const dialogueTargets ='),source.indexOf('\t\tfunction rawRpc('))
function fixture({storage=new Map(),send,query}={}) {
 const calls=[];let seq=0
 const rawRpc=async(method,args,id)=>{
  calls.push({method,args,id})
  if(method==='getMobileCapabilities')return{capabilities:{mode:'harmonyos-basic'}}
  if(method==='getSession')return{view:{dialogueTarget:{chatId:'chat',sessionId:id,revision:3}}}
  if(method==='submitDialogueCommand')return send(args,id)
  if(method==='getDialogueCommand')return query(args,id)
  throw Error(method)
 }
 const context={Map,Promise,JSON,Error,createDialogueOutbox,rawRpc,crypto:{randomUUID:()=>String(++seq)},
  localStorage:{get length(){return storage.size},key:i=>[...storage.keys()][i],getItem:key=>storage.get(key)??null,
   setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}}
 const api=vm.runInNewContext(wrapper+'\n({rpc,phoneOutbox});',context)
 return{...api,storage,calls}
}
test('client persists before send; lost response survives page reload and only queries original identity',async()=>{
 const storage=new Map();let identity
 const first=fixture({storage,send:async envelope=>{identity=envelope.requestId;assert.equal(storage.size,1);throw Error('response lost')}})
 const draft={text:'draft kept'}
 await assert.rejects(first.rpc('regenBody',draft,'s'),/response lost/)
 const next=fixture({storage,send:()=>assert.fail('must not resend'),query:async request=>{
  assert.equal(request.requestId,identity);return{command:{requestId:identity,status:'completed'},view:{message:'new view'},operationResult:{replayed:true}}
 }})
 const result=await next.rpc('regenBody',draft,'s')
 assert.equal(result.view.message,'new view');assert.equal(result.view.replayed,true)
 assert.equal(storage.size,0);assert.deepEqual(draft,{text:'draft kept'})
})
test('unknown original request stays pending; repeated clicks never create a second model request',async()=>{
 let sends=0,queries=0
 const f=fixture({send:async()=>{sends++;throw Error('lost')},query:async()=>{queries++;return{command:null}}})
 await assert.rejects(f.rpc('regenBody',{},'s'))
 await assert.rejects(f.rpc('regenBody',{},'s'),/待确认/)
 await assert.rejects(f.rpc('regenBody',{},'s'),/待确认/)
 assert.equal(sends,1);assert.equal(queries,2);assert.equal(f.storage.size,1)
})
test('different pending payload is queried but not sent and does not consume new draft',async()=>{
 let identity,sends=0
 const f=fixture({send:async e=>{sends++;identity=e.requestId;throw Error('lost')},query:async()=>({command:{requestId:identity,status:'completed'},view:{}})})
 await assert.rejects(f.rpc('saveBodyEdit',{text:'first'},'s'))
 await assert.rejects(f.rpc('saveBodyEdit',{text:'second'},'s'),/核对/)
 assert.equal(sends,1)
})
test('an editor-open target is not silently replaced with a newer background view target',async()=>{
 const old={chatId:'chat',sessionId:'s',revision:1}
 let submitted
 const f=fixture({send:async envelope=>{submitted=envelope;return{command:{requestId:envelope.requestId,status:'failed',error:'stale'}}}})
 await f.rpc('getSession',{},'s')
 await assert.rejects(f.rpc('regenBody',{guidance:'keep',_dialogueTarget:old},'s'),/stale/)
 assert.equal(submitted.target.revision,1)
})
