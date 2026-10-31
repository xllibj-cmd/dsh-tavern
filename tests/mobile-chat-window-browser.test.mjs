import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {chromium} from 'playwright'
import {browserReactScript} from './fixtures/browser-react.mjs'
import {patchMobileChatWindowClient} from '../tavern-plugin/lib/domain/mobile-chat-window-client.js'
import {selectMobileChatWindow,mobileChatWindowNavigation} from '../tavern-plugin/lib/domain/mobile-chat-window.js'

test('SDK真实窗口选择与节点列表的390px DOM：300轮固定40节点，追加/回退保持操作身份',async t=>{
 const require=createRequire(process.env.DSH_BOOT_MODULE)
 const patched=patchMobileChatWindowClient(await readFile(require.resolve('@deepseek-ai/dsh-client-ui-chat/client'),'utf8'))
 const start=patched.indexOf('function ChatView(')
 const prefix=patched.slice(patched.indexOf('}) {',start)+4,patched.indexOf('const loadingOlder =',start))
 const listStart=patched.indexOf('const ChatNodeList =')
 const list=patched.slice(listStart,patched.indexOf('/**',listStart))
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})})
 t.after(()=>browser.close());const page=await browser.newPage({viewport:{width:390,height:844}})
 await page.setContent('<div id="root"></div>');await page.addScriptTag({content:await browserReactScript()})
 // Real transformed SDK selection and ChatNodeList. Only the seat renderer and
 // state providers are fixtures; this is not a full host or device performance run.
 await page.addScriptTag({content:`
 const react=modules.react, h=react.createElement,react_jsx_runtime={jsx:(type,props,key)=>h(type,{...props,key})};
 // Simulate SDK materialization before either Tavern or capabilities globals.
 delete globalThis.__DSH_HARMONY_CAPABILITIES__;delete globalThis.__DSH_TAVERN_MOBILE_CHAT_WINDOW__;
 window.maximumMounted=0;new MutationObserver(()=>{window.maximumMounted=Math.max(window.maximumMounted,document.querySelectorAll('[data-node]').length)}).observe(document.querySelector('#root'),{childList:true,subtree:true});
 const listeners=new Set();let data;
 const sessionId='s',useProjection=()=>[],useChat=selector=>react.useSyncExternalStore(notify=>{listeners.add(notify);return()=>listeners.delete(notify)},()=>selector(data));
 const useSession=useChat,useSessions=useChat,mergeTurnRailItems=items=>items;
 window.commands=[];
 function ChatNodeSeat({nodeKey}){const node=data.nodes.get(nodeKey);return h('button',{'data-node':nodeKey,'data-turn':node.turn,onClick:()=>window.commands.push({key:nodeKey,turn:node.turn,seq:node.seq})},node.text);}
 ${selectMobileChatWindow.toString()}\n${mobileChatWindowNavigation.toString()}\n${list}
 function Window(){${prefix}\nreturn h('section',{'aria-label':'普通聊天'},h(ChatNodeList,{order}));}
 window.update=count=>{const order=Array.from({length:count},(_,i)=>'node:'+i),nodes=new Map(order.map((key,i)=>[key,{turn:Math.floor(i/2)+1,seq:1000+i,text:'正文'+i}]));const items=order.map(key=>({turn:nodes.get(key).turn,anchor:{kind:'loaded',key}}));data={order,nodes,navigation:{items:()=>items},timeline:{},queue:[],byId:{},hasMore:true};listeners.forEach(notify=>notify());};
 window.update(600);modules['react-dom/client'].createRoot(document.querySelector('#root')).render(h(Window));
 `})
 const nodes=page.locator('[data-node]');await page.locator('[data-node="node:599"]').waitFor()
 assert.equal(await nodes.count(),40);assert.equal(await nodes.first().getAttribute('data-turn'),'281')
 assert.equal(await page.evaluate(()=>window.maximumMounted),40,'no transient full-history mount before globals')
 assert.equal(await page.getByText('正文0',{exact:true}).count(),0)
 await nodes.last().click();assert.deepEqual(await page.evaluate(()=>window.commands),[{key:'node:599',turn:300,seq:1599}])
 await page.evaluate(()=>window.update(602));await page.locator('[data-node="node:601"]').waitFor()
 assert.equal(await nodes.count(),40);await nodes.last().click()
 assert.deepEqual(await page.evaluate(()=>window.commands.at(-1)),{key:'node:601',turn:301,seq:1601})
 await page.evaluate(()=>window.update(598));await page.locator('[data-node="node:597"]').waitFor()
 assert.equal(await nodes.count(),40);assert.equal(await page.locator('[data-node="node:601"]').count(),0)
 await nodes.last().click();assert.deepEqual(await page.evaluate(()=>window.commands.at(-1)),{key:'node:597',turn:299,seq:1597})
 await page.evaluate(()=>{globalThis.__DSH_TAVERN_MOBILE_CHAT_WINDOW__={enabled:()=>false,subscribe:()=>()=>{}};window.update(598)})
 await page.waitForFunction(()=>document.querySelectorAll('[data-node]').length===598)
 assert.equal(await page.locator('[data-node="node:0"]').count(),1,'known card workspace stays uncapped even without capabilities')
})
