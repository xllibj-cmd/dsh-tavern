import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'
import { createMobileConversationManagement } from '../tavern-plugin/lib/domain/mobile-conversation-management.js'

async function fixture(t,mode='story',{productionShell=false}={}){
 let chat={id:'chat',sessionId:'s',mode,title:'门外旧局',messages:[{text:'正文中有秘密线索'}]},loseReply=false,holdReply=false,releaseReply,replyEntered
 const replyEntry=new Promise(resolve=>replyEntered=resolve),replyGate=new Promise(resolve=>releaseReply=resolve)
 const calls=[]
 const api=createMobileConversationManagement({forSession:async()=>structuredClone(chat),read:async()=>structuredClone(chat),update:async(_id,mutate)=>{chat=await mutate(structuredClone(chat))},project:async()=>{},exclusive:async(_id,work)=>work()})
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})});t.after(()=>browser.close())
 const page=await browser.newPage({viewport:{width:390,height:844}})
 async function conversationRpc(method,args={}){
  calls.push({method,args})
  if(method==='listSessions')return {sessions:[...(!chat.mobileArchived || args.includeArchived ? [{chatId:'chat',sessionId:'s',mode:chat.mode,title:chat.title,mobileArchived:chat.mobileArchived===true}] : []),
   {chatId:'desk',sessionId:'desktop',mode:'card',title:'桌面工作台'},
   {chatId:'compat',sessionId:'compat',mode:'script',requestMode:'sillytavern',title:'兼容模式'}]}
  if(method==='getMobileConversationManagement')return {target:await api.view(args.sessionId)}
  if(method==='queryMobileConversationManagement')return api.query(args.sessionId,args.requestId)
  if(method==='cancelMobileConversationManagement')return api.cancel(args.sessionId,args.request)
  if(method==='submitMobileConversationManagement'){
   const result=await api.run(args.sessionId,args.request)
   if(holdReply){replyEntered();await replyGate}
   if(loseReply)throw Error('模拟响应丢失')
   return result
  }
  if(productionShell&&method==='markConversationOpened')return {opened:args.sessionId}
  if(productionShell&&method==='listCards')return {cards:[]}
  if(productionShell&&method==='getUpdateStatus')return {status:{phase:'idle'}}
  throw Error(method)
 }
 await page.exposeFunction('conversationRpc',conversationRpc)
 if(productionShell)await api.run('s',{requestId:'setup-archived',kind:'archive',target:await api.view('s')})
 await page.route('http://127.0.0.1:16419/**',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:'<textarea aria-label="输入草稿">不发送的草稿</textarea><div id="root"></div>'}))
 if(productionShell)await page.route('**/api/dsh-tavern/*',async route=>{
  try {
   const method=new URL(route.request().url()).pathname.split('/').at(-1)
   await route.fulfill({json:{ok:true,...await conversationRpc(method,route.request().postDataJSON()||{})}})
  } catch (error) {await route.fulfill({json:{ok:false,error:error.message}})}
 })
 await page.goto('http://127.0.0.1:16419/')
 await page.addScriptTag({content:await browserReactScript()})
 if(productionShell){
  await page.addScriptTag({content:'window.__DSH_HARMONY_CAPABILITIES__={mode:"harmonyos-basic"};window.__ModuleLoader__={load(d){window.client=d.factory(name=>modules[name]||{});}};'})
  await page.addScriptTag({content:await readFile(new URL('../tavern-plugin/lib/client.js',import.meta.url),'utf8')})
  await page.evaluate(()=>{
   window.opened=[]; window.closedDrawers=0
   const {react:React}=modules,root=modules['react-dom/client'].createRoot(document.querySelector('#root'))
   const state={current:'',byId:{s:{blank:false}}}
   const sessions={list:{getSnapshot:()=>state},binding:()=>null,clear(){state.current='';render()},
    open(id){window.opened.push(id);state.current=id;render()},refresh:async()=>{}}
   let Slot,wide=true
   window.expandFixtureDrawer=()=>{wide=true;render()}
   client.createTavernShellFeatureModule().register({
    ctx:{effect:(run,label)=>label==='dsh-tavern: Tavern workspace browser'?run():()=>{},get:()=>undefined,sessions,
     workspaces:{},layout:{toggleSidebar(){window.closedDrawers++;wide=false;render()}},betterSidebar:{}},
    slots:{inject:(_,run)=>run(),register:(_,component)=>{Slot=component;return()=>{}}}
   })
   function render(){root.render(React.createElement(Slot,{wide,expandSidebar:window.expandFixtureDrawer,useSessions:select=>select(state),useWorkspaces:select=>select({byId:{}})}))}
   render()
  })
  return {page,calls}
 }
 for(const file of ['modules/dialogue-outbox.js','modules/mobile-conversation-client.js','features/mobile-conversations.js'])await page.addScriptTag({content:(await readFile(new URL('../tavern-plugin/src/client/'+file,import.meta.url),'utf8')).replace(/^export \{[^}]+\};?\s*$/gm,'')})
 await page.evaluate(()=>{
  window.changed=[];window.opened=[];window.client=createMobileConversationClient({storage:localStorage,call:window.conversationRpc,createOutbox:createDialogueOutbox,id:()=>crypto.randomUUID()});
  window.Library=createMobileConversationLibraryComponent(modules.react,window.conversationRpc,window.client);
  window.root=modules['react-dom/client'].createRoot(document.querySelector('#root'));
  window.mount=()=>root.render(modules.react.createElement(Library,{confirm:async()=>true,onOpen:id=>opened.push(id),onChanged:async result=>window.changed.push(result)}));window.mount()
 })
 return {page,calls,api,chat:()=>structuredClone(chat),loseReply:value=>loseReply=value,holdReply:()=>{holdReply=true;return replyEntry},releaseReply:()=>releaseReply()}
}

test('生产手机侧栏恢复归档剧本后选中原生会话身份',async t=>{
 const {page,calls}=await fixture(t,'script',{productionShell:true})
 await page.getByRole('button',{name:'已归档',exact:true}).click()
 await page.getByRole('button',{name:'恢复：门外旧局',exact:true}).click()
 await page.getByRole('dialog',{name:'确认操作'}).getByRole('button',{name:'确认',exact:true}).click()
 await page.getByText('操作已完成；正文、人物卡和世界书未删除。',{exact:true}).waitFor()
 await page.getByRole('button',{name:'当前对话',exact:true}).click()
 await page.getByRole('button',{name:'打开：门外旧局',exact:true}).click()
 await page.waitForFunction(()=>window.opened[0]==='s' && window.closedDrawers===1)
 await page.evaluate(()=>window.expandFixtureDrawer())
 await page.getByRole('button',{name:'打开：门外旧局',exact:true}).click()
 await page.waitForFunction(()=>window.opened.length===2 && window.closedDrawers===2)
 assert.deepEqual(calls.filter(call=>call.method==='markConversationOpened').map(call=>call.args.sessionId),['s','s'])
 assert.equal(await page.getByLabel('输入草稿').inputValue(),'不发送的草稿')
 assert.ok(!calls.some(call=>/delete|renameConversation|send|generate/i.test(call.method)))
})

for (const mode of ['story','script']) test('手机会话库 '+mode+'：筛选、打开、重命名、归档/恢复与丢失响应核对',async t=>{
 const f=await fixture(t,mode),{page,calls}=f
 assert.equal(await page.getByLabel('输入草稿').inputValue(),'不发送的草稿')
 await page.getByRole('button',{name:'打开：门外旧局',exact:true}).waitFor()
 if (mode==='script') await page.getByText('剧本',{exact:true}).waitFor()
 assert.equal(await page.getByText('桌面工作台',{exact:true}).count(),0)
 assert.equal(await page.getByText('兼容模式',{exact:true}).count(),0)
 await page.getByRole('button',{name:'打开：门外旧局',exact:true}).click()
 assert.deepEqual(await page.evaluate(()=>window.opened),['s'])
 await page.getByLabel('按对话标题筛选').fill('秘密线索')
 await page.getByText('没有匹配的对话',{exact:true}).waitFor()
 await page.getByLabel('按对话标题筛选').fill('门外')
 await page.getByRole('button',{name:'重命名：门外旧局',exact:true}).click()
 await page.getByLabel('新对话标题').fill('新标题 <img src=x>')
 await page.getByRole('button',{name:'保存标题',exact:true}).click()
 await page.getByLabel('按对话标题筛选').fill('')
 await page.waitForFunction(()=>document.querySelector('[role=alert]')||document.querySelector('[role=status]'))
 assert.deepEqual(await page.getByRole('alert').allTextContents(),[],JSON.stringify(calls))
 await page.getByRole('button',{name:'打开：新标题 <img src=x>',exact:true}).waitFor()
 assert.equal(await page.locator('img').count(),0)
 await page.getByRole('button',{name:'归档：新标题 <img src=x>',exact:true}).click()
 await page.getByText('没有匹配的对话',{exact:true}).waitFor()
 await page.getByLabel('按对话标题筛选').fill('')
 await page.getByRole('button',{name:'已归档',exact:true}).click()
 assert.equal(await page.getByRole('button',{name:'已归档：新标题 <img src=x>',exact:true}).isDisabled(),true)
 await page.getByRole('button',{name:'恢复：新标题 <img src=x>',exact:true}).click()
 await page.getByRole('button',{name:'当前对话',exact:true}).click()
 await page.getByRole('button',{name:'打开：新标题 <img src=x>',exact:true}).click()
 assert.deepEqual(await page.evaluate(()=>window.opened),['s','s'])
 f.loseReply(true)
 await page.getByRole('button',{name:'重命名：新标题 <img src=x>',exact:true}).click()
 await page.getByLabel('新对话标题').fill('响应丢失的新标题')
 await page.getByRole('button',{name:'保存标题',exact:true}).click()
 await page.getByRole('button',{name:'核对原请求',exact:true}).waitFor()
 assert.equal(await page.getByLabel('新对话标题').inputValue(),'响应丢失的新标题')
 const submitted=calls.filter(c=>c.method==='submitMobileConversationManagement').length
 await page.evaluate(()=>root.render(null));await page.waitForFunction(()=>document.querySelector('#root').childElementCount===0)
 await page.evaluate(()=>window.mount())
 await page.getByRole('button',{name:'核对原请求',exact:true}).click()
 await page.getByRole('button',{name:'打开：响应丢失的新标题',exact:true}).waitFor()
 assert.equal(calls.filter(c=>c.method==='submitMobileConversationManagement').length,submitted)
 assert.equal(await page.getByLabel('输入草稿').inputValue(),'不发送的草稿')
 assert.ok(!calls.some(c=>/delete|renameConversation|send|generate/i.test(c.method)))
})

test('手机标题预览后目标变化时保留输入；显式终止、核对新目标后才允许再次保存',async t=>{
 const f=await fixture(t),{page,api}=f
 await page.getByRole('button',{name:'重命名：门外旧局',exact:true}).click()
 await page.getByLabel('新对话标题').fill('我保留的标题')
 await api.run('s',{requestId:'other-tab',kind:'rename',title:'另一处已改名',target:await api.view('s')})
 await page.getByRole('button',{name:'保存标题',exact:true}).click()
 await page.getByRole('alert').filter({hasText:'标题或归档状态已变化'}).waitFor()
 assert.equal(await page.getByLabel('新对话标题').inputValue(),'我保留的标题')
 assert.equal(f.chat().title,'另一处已改名')
 await page.getByRole('button',{name:'核对原请求',exact:true}).click()
 await page.getByRole('status').filter({hasText:'操作待确认'}).waitFor()
 assert.equal(f.calls.filter(c=>c.method==='submitMobileConversationManagement').length,1)
 await page.getByRole('button',{name:'终止未提交请求',exact:true}).click()
 await page.getByRole('status').filter({hasText:'未提交请求已终止'}).waitFor()
 assert.equal(await page.getByLabel('新对话标题').inputValue(),'我保留的标题')
 await page.getByRole('button',{name:'刷新目标并保留标题',exact:true}).click()
 await page.getByRole('button',{name:'保存标题',exact:true}).click()
 await page.getByRole('button',{name:'打开：我保留的标题',exact:true}).waitFor()
 assert.equal(await page.getByLabel('输入草稿').inputValue(),'不发送的草稿')
 assert.equal(f.chat().messages[0].text,'正文中有秘密线索')
})

test('归档已提交后关闭组件，迟到成功回执仍核对共享状态而不丢弃完成通知',async t=>{
 const f=await fixture(t),{page}=f,entered=f.holdReply()
 await page.getByRole('button',{name:'归档：门外旧局',exact:true}).click()
 await entered
 await page.evaluate(()=>root.render(null))
 await page.waitForFunction(()=>document.querySelector('#root').childElementCount===0)
 f.releaseReply()
 await page.waitForFunction(()=>window.client.pending().length===0)
 assert.equal(await page.evaluate(()=>window.changed.length),1)
 assert.equal(f.chat().mobileArchived,true)
})
