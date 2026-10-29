import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'
import { browserReactScript } from './fixtures/browser-react.mjs'
import { createMobileHistoryReader } from '../tavern-plugin/lib/domain/mobile-history-reader.js'

test('手机阅读组件：最新/较早、搜索跳转、记位恢复与纯文本显示',async t=>{
 const messages=Array.from({length:600},(_,i)=>({id:'m'+i,role:i%2?'assistant':'user',turn:Math.floor(i/2)+1,text:i===124?'唯一线索 <img src=x onerror="window.injected=true">':('第'+i+'条 城门正文。').repeat(40)}))
 const positions=new Map(),calls=[]
 const service=createMobileHistoryReader({resolve:async sessionId=>({chatId:'chat',sessionId}),version:async()=> 'v1',count:async()=>messages.length,rows:async(_id,from,limit)=>messages.slice(from,from+limit),positions:{read:async id=>positions.get(id),write:async(id,value)=>positions.set(id,value)}})
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})})
 t.after(()=>browser.close())
 const page=await browser.newPage({viewport:{width:390,height:844}})
 await page.exposeFunction('historyRpc',async(method,args)=>{
  calls.push(method)
  if(method==='readMobileHistory')return service.page(args)
  if(method==='searchMobileHistory')return service.search(args)
  if(method==='getMobileReadingPosition')return {position:await service.position(args)}
  if(method==='saveMobileReadingPosition')return service.savePosition(args)
  throw Error('Unexpected RPC '+method)
 })
 await page.setContent('<div id="root"></div>')
 await page.addScriptTag({content:await browserReactScript()})
 await page.addScriptTag({content:await readFile(new URL('../tavern-plugin/src/client/features/mobile-history.js',import.meta.url),'utf8')})
 await page.evaluate(()=>{window.Component=createMobileHistoryReaderComponent(modules.react,window.historyRpc);modules['react-dom/client'].createRoot(document.querySelector('#root')).render(modules.react.createElement(window.Component,{sessionId:'s'}))})
 await page.getByRole('button',{name:'打开历史阅读',exact:true}).click()
 await page.getByLabel('历史正文').getByText('第300轮 · 回复',{exact:true}).waitFor()
 await page.getByRole('button',{name:'较早内容',exact:true}).click()
 await page.getByLabel('历史正文').getByText('第285轮 · 回复',{exact:true}).waitFor()
 await page.getByLabel('本局历史关键词').fill('唯一线索')
 await page.getByRole('button',{name:'搜索本局',exact:true}).click()
 await page.getByRole('button',{name:'继续搜索',exact:true}).waitFor()
 await page.getByRole('button',{name:'继续搜索',exact:true}).click()
 const match=page.getByLabel('历史搜索结果').getByRole('button').filter({hasText:'唯一线索'})
 await match.waitFor();await match.click()
 const prose=page.getByLabel('历史正文').getByText('唯一线索 <img src=x onerror="window.injected=true">',{exact:true})
 await prose.waitFor();assert.equal(await page.locator('img').count(),0)
 await prose.click()
 await page.waitForFunction(()=>document.querySelector('[data-history-row="124:0"]')!==null)
 // Waiting for the actual sidecar write, not a fixed delay or hidden UI flag.
 for(let i=0;i<20&&!positions.has('chat');i++)await new Promise(resolve=>setTimeout(resolve,25))
 assert.equal(positions.get('chat').messageId,'m124')
 await page.getByRole('button',{name:'关闭历史阅读',exact:true}).click()
 await page.getByRole('button',{name:'打开历史阅读',exact:true}).click()
 await prose.waitFor()
 assert.equal(await page.evaluate(()=>window.injected),undefined)
 assert.ok(calls.every(method=>['readMobileHistory','searchMobileHistory','getMobileReadingPosition','saveMobileReadingPosition'].includes(method)))
})
