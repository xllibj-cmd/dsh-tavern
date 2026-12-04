import test from 'node:test'
import assert from 'node:assert/strict'
import { selectMobileChatWindow, mobileChatWindowNavigation } from '../tavern-plugin/lib/domain/mobile-chat-window.js'

test('300轮普通聊天挂载最多40个原始节点，绝对轮次与操作目标不重编号', () => {
 const order=Array.from({length:600},(_,i)=>'node:'+i)
 const selected=selectMobileChatWindow(order,true)
 assert.equal(selected.length,40)
 assert.equal(selected[0],'node:560')
 assert.equal(selected.at(-1),'node:599')
 assert.equal(order.length,600)
 assert.strictEqual(selectMobileChatWindow(order,false),order)
 const items=[{turn:1,anchor:{kind:'loaded',key:'node:0'}},{turn:281,anchor:{kind:'loaded',key:'node:560'}},{turn:300,anchor:{kind:'loaded',key:'node:599'}},{turn:280,anchor:{kind:'unloaded',seq:123}}]
 const rail=mobileChatWindowNavigation(items,selected,true)
 assert.deepEqual(rail.map(item=>item.turn),[281,300])
 assert.strictEqual(rail[0],items[1])
 assert.strictEqual(mobileChatWindowNavigation(items,order,false),items)
})

test('SDK源码接管在ChatNodeList挂载前裁剪，并拒绝未知宿主版本漂移',async()=>{
 const {readFile}=await import('node:fs/promises')
 const {createRequire}=await import('node:module')
 const {patchMobileChatWindowClient}=await import('../tavern-plugin/lib/domain/mobile-chat-window-client.js')
 const require=createRequire(process.env.DSH_BOOT_MODULE)
 const source=await readFile(require.resolve('@deepseek-ai/dsh-client-ui-chat/client'),'utf8')
 const patched=patchMobileChatWindowClient(source)
 const vm=await import('node:vm')
 new vm.Script(patched)
 assert.equal(patchMobileChatWindowClient(patched),patched)
 assert.throws(()=>patchMobileChatWindowClient('changed host'),/MOBILE_CHAT_WINDOW_HOST_DRIFT/)
 // Execute the actual patched SDK selector prefix, not a duplicate test selector.
 const start=patched.indexOf('function ChatView(')
 const end=patched.indexOf('const loadingOlder =',start)
 // The signature itself contains a destructuring object: use its exact closing delimiter.
 const body=patched.slice(patched.indexOf('}) {',start)+4,end)
 const order=Array.from({length:600},(_,i)=>'node:'+i)
 const items=[{turn:1,anchor:{kind:'loaded',key:'node:0'}},{turn:281,anchor:{kind:'loaded',key:'node:560'}},{turn:300,anchor:{kind:'loaded',key:'node:599'}},{turn:280,anchor:{kind:'unloaded',seq:123}}]
 const state={order,nodes:new Map(),navigation:{items:()=>items},timeline:{},queue:[],byId:{},hasMore:true}
 let enabled=true
 const context={__DSH_HARMONY_CAPABILITIES__:{mode:"harmonyos-basic"},sessionId:'s',useChat:fn=>fn(state),useProjection:()=>[],useSession:fn=>fn(state),useSessions:fn=>fn(state),mergeTurnRailItems:()=>items,react:{useMemo:fn=>fn(),useCallback:fn=>fn,useSyncExternalStore:(_sub,get)=>get()},__DSH_TAVERN_MOBILE_CHAT_WINDOW__:{enabled:()=>enabled,subscribe:()=>()=>{}}}
 const run=()=>vm.runInNewContext(`${selectMobileChatWindow.toString()}\n${mobileChatWindowNavigation.toString()}\n(function(){${body}\nreturn {order,railItems,hasMore}})()`,context)
 const result=run()
 assert.equal(result.order.length,40);assert.equal(result.order[0],'node:560')
 assert.deepEqual(Array.from(result.railItems,item=>item.turn),[281,300]);assert.equal(result.hasMore,false)
 context.__DSH_TAVERN_MOBILE_CHAT_WINDOW__=undefined
 assert.equal(run().order.length,40,"phone first paint is bounded even before Tavern registry arrives")
 context.__DSH_TAVERN_MOBILE_CHAT_WINDOW__={enabled:()=>enabled,subscribe:()=>()=>{}}
 enabled=false
 const card=run();assert.strictEqual(card.order,order);assert.equal(card.hasMore,true)
 context.__DSH_HARMONY_CAPABILITIES__=undefined
 const cardBeforeCapabilities=run();assert.strictEqual(cardBeforeCapabilities.order,order)
 enabled=true;context.__DSH_TAVERN_MOBILE_CHAT_WINDOW__=undefined
 const firstPaint=run();assert.equal(firstPaint.order.length,40,"host-only patch must bound before both boot globals exist");assert.equal(firstPaint.hasMore,false)
 assert.match(patched,/if \(mobileWindow\) return;/)
 // The host never offers the SDK's direct branch button; Tavern's own action
 // in the assistant-actions slot carries the durable preview/commit flow.
 assert.match(source,/forkAt\(closing\.finalNode\.seq\)/)
 assert.match(patched,/onBranch: void 0,/);assert.doesNotMatch(patched,/forkAt\(closing\.finalNode\.seq\)/)
})

test('宿主内存bundle接管生成新revision与真实可取URL，卸载恢复，不写SDK文件',async()=>{
 const {readFile}=await import('node:fs/promises'),{createRequire}=await import('node:module'),{pathToFileURL}=await import('node:url')
 const {installMobileChatWindowClientModules}=await import('../tavern-plugin/lib/domain/mobile-chat-window-client.js')
 const require=createRequire(process.env.DSH_BOOT_MODULE)
 const {ClientModuleRegistry}=await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-client-modules')).href)
 const id='@deepseek-ai/dsh-client-ui-chat',source=await readFile(require.resolve(id+'/client'))
 // Real SDK registry compose/fetchBundle and immutable URL machinery; synthetic
 // record only, not an installed user profile or a running phone.
 const registry=Object.create(ClientModuleRegistry.prototype)
 const record={entry:{id,rev:'original0000',deps:[]},bundle:source,meta:{},sourceMap:undefined}
 Object.assign(registry,{table:new Map([[id,record]]),batchResponses:new Map(),responses:new Map(),previousBatchResponses:new Map(),graphListeners:new Set(),ctx:{logger:{error:err=>{throw err}}}})
 registry.composed=registry.compose()
 const originalRev=registry.graph().rev,originalUrl=registry.graph().batches[0].url
 const uninstall=installMobileChatWindowClientModules(registry)
 assert.notEqual(registry.graph().rev,originalRev)
 const patchedUrl=registry.graph().batches[0].url
 const response=await registry.fetchBundle({method:'GET',url:patchedUrl})
 assert.equal(response.status,200);assert.match(await response.text(),/dsh-tavern\/mobile-chat-window-v1/)
 assert.equal((await registry.fetchBundle({method:'GET',url:originalUrl})).status,200,'previous advertised URL remains valid')
 assert.deepEqual(await readFile(require.resolve(id+'/client')),source,'no disk patch')
 uninstall();assert.deepEqual(record.bundle,source);assert.equal(record.entry.rev,'original0000')
})

test('手机阅读意图只接受本会话的提交回执，且不覆盖之后的上翻', async () => {
 const {createMobileReadingIntent}=await import('../tavern-plugin/lib/domain/mobile-chat-window-client.js')
 const reading=createMobileReadingIntent('current')
 assert.equal(reading.userScrolling(0),false)
 reading.begin({sessionId:'current',token:1})
 assert.equal(reading.accepted({sessionId:'previous',token:1,requestId:'other'}),false)
 reading.userScroll(100,true)
 assert.equal(reading.accepted({sessionId:'current',token:1,requestId:'late'}),false)
 assert.equal(reading.userScrolling(300),true)
 assert.equal(reading.userScrolling(651),false)
 reading.begin({sessionId:'current',token:2})
 assert.equal(reading.accepted({sessionId:'current',token:1,requestId:'old'}),false)
 assert.equal(reading.accepted({sessionId:'current',token:2,requestId:'send'}),true)
 assert.equal(reading.accepted({sessionId:'current',token:2,requestId:'send'}),false)
})
