import test from 'node:test'
import assert from 'node:assert/strict'
import {createMobileForkApi,validateMobileForkRpc} from '../tavern-plugin/lib/domain/mobile-conversation-fork-api.js'
import {createMobileForkVisibility} from '../tavern-plugin/lib/domain/mobile-conversation-fork-visibility.js'
const id='11111111-1111-4111-8111-111111111111',record={format:'dsh.mobile-conversation-fork',version:1,request:{requestId:'r',sessionId:'source',ticket:id},targets:{chatId:'chat-mobile-fork-'+id,sessionId:'session-mobile-fork-'+id,branchId:'branch-mobile-fork-'+id},nonce:id,phase:'completed',proof:{sha256:'a'.repeat(64),bytes:1},errorCode:null}
test('分支RPC严格白名单、跨局查询拒绝、仅显式恢复才触发发布',async()=>{
 let recovered=0
 const api=createMobileForkApi({preparation:{},withSource:async(_,f)=>f(),transactions:{query:async()=>structuredClone(record),recover:async()=>{recovered++;return record}}})
 const response=await api.call('queryMobileFork',{sessionId:'source',requestId:'r'})
 assert.equal(response.fork.phase,'completed');assert.equal(recovered,0)
 assert.ok(!JSON.stringify(response).includes('nonce'));assert.ok(!JSON.stringify(response).includes('ticket'))
 await assert.rejects(api.call('queryMobileFork',{sessionId:'other',requestId:'r'}),{code:'MOBILE_FORK_SESSION'})
 await api.call('recoverMobileFork',{sessionId:'source',requestId:'r'});assert.equal(recovered,1)
 assert.throws(()=>validateMobileForkRpc('prepareMobileFork',{sessionId:'source',turn:2,path:'/private'}),{code:'MOBILE_FORK_INVALID'})
})
test('消息入口的 prepare 可带回复身份并原样交给准备层；身份只接受有界的普通字符串',async()=>{
 const prepared=[]
 const api=createMobileForkApi({preparation:{prepare:async(...args)=>{prepared.push(args);return {ticket:id}}},withSource:async(_,f)=>f(),transactions:{}})
 assert.equal(validateMobileForkRpc('prepareMobileFork',{sessionId:'source',turn:2}),true)
 await api.call('prepareMobileFork',{sessionId:'source',turn:2})
 await api.call('prepareMobileFork',{sessionId:'source',turn:2,messageId:'msg-7f3a'})
 assert.deepEqual(prepared,[['source',2,undefined],['source',2,'msg-7f3a']])
 for(const messageId of ['', 'x'.repeat(257), 7, null, ['a'], 'a\nb', 'a\u0000'])
  assert.throws(()=>validateMobileForkRpc('prepareMobileFork',{sessionId:'source',turn:2,messageId}),{code:'MOBILE_FORK_INVALID'})
 for(const args of [{sessionId:'source',turn:2,messageId:'a',turn2:3},{sessionId:'source',messageId:'a'},{sessionId:'source',turn:0,messageId:'a'}])
  assert.throws(()=>validateMobileForkRpc('prepareMobileFork',args),{code:'MOBILE_FORK_INVALID'})
 // The turn-only entry keeps its exact shape; other methods never accept a reply identity.
 assert.throws(()=>validateMobileForkRpc('listMobileForkTargets',{sessionId:'source',messageId:'a'}),{code:'MOBILE_FORK_INVALID'})
 assert.throws(()=>validateMobileForkRpc('commitMobileFork',{sessionId:'source',request:{requestId:'r',sessionId:'source',ticket:id},messageId:'a'}),{code:'MOBILE_FORK_INVALID'})
})
test('分支可见性仅允许completed且伴随所有权证明，普通导入仍按原守卫',async()=>{
 let phase='publishing',owned=true
 const base={sessionVisible:async id=>id==='normal'||id==='session-mobile-import',resourceVisible:async()=>true,filterPaths:async rows=>rows}
 const api=createMobileForkVisibility({base,store:{list:async()=>['r'],read:async()=>({...record,phase})},hasReservation:async()=>owned})
 assert.equal(await api.sessionVisible(record.targets.sessionId),false)
 phase='completed';assert.equal(await api.sessionVisible(record.targets.sessionId),true)
 owned=false;assert.equal(await api.sessionVisible(record.targets.sessionId),false)
 owned=true;assert.deepEqual(await api.filterSessions([{sessionId:'normal'},{sessionId:record.targets.sessionId},{sessionId:'session-mobile-unknown'}]),[{sessionId:'normal'},{sessionId:record.targets.sessionId}])
})

test('损坏或无主分支恢复隔离，普通局及显式查询入口不被全局屏障阻断',async()=>{
 const {recoverMobileForksIsolated}=await import('../tavern-plugin/lib/domain/mobile-conversation-fork-api.js')
 const codes=[],recovered=[]
 await recoverMobileForksIsolated({store:{list:async()=>['bad','good']},transactions:{recover:async id=>{if(id==='bad')throw Object.assign(Error('private path'),{code:'MOBILE_FORK_OWNERSHIP'});recovered.push(id)}},report:code=>codes.push(code)})
 assert.deepEqual(recovered,['good']);assert.deepEqual(codes,['MOBILE_FORK_OWNERSHIP'])
 const api=createMobileForkVisibility({base:{sessionVisible:async id=>id==='normal'},store:{list:async()=>{throw Error('bad journal')}},hasReservation:async()=>{assert.fail('no proof')}})
 assert.deepEqual(await api.filterSessions([{sessionId:'normal'},{sessionId:record.targets.sessionId}]),[{sessionId:'normal'}])
})
