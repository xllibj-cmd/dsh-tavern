import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright'
import {browserReactScript} from './fixtures/browser-react.mjs'

test('旧档入口只查询状态，取消不迁移，明确确认后才调用迁移；失败可重试',async t=>{
 const component=await readFile(new URL('../tavern-plugin/src/client/features/storage-migration.js',import.meta.url),'utf8')
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})})
 t.after(()=>browser.close())
 const page=await browser.newPage({viewport:{width:390,height:844}})
 const calls=[];let migrated=false,fail=true
 await page.exposeFunction('migrationRpc',async(method,args)=>{
  calls.push({method,args})
  if(method==='getStorageMigration')return {format:migrated?'native':'legacy',phase:migrated?'completed':'idle'}
  if(method==='migrateStorage'){if(fail){fail=false;throw Error('busy conflict')}migrated=true;return {phase:'completed'}}
  throw Error('Unexpected RPC '+method)
 })
 await page.setContent('<div id="root"></div>');await page.addScriptTag({content:await browserReactScript()});await page.addScriptTag({content:component})
 await page.evaluate(()=>{
  window.accept=false;window.confirmations=[];window.invalidations=[]
  window.Component=createStorageMigrationComponent(modules.react,window.migrationRpc,{confirm:async text=>{window.confirmations.push(text);return window.accept},invalidate:id=>window.invalidations.push(id)})
  modules['react-dom/client'].createRoot(document.querySelector('#root')).render(modules.react.createElement(window.Component,{sessionId:'s'}))
 })
 const button=page.getByRole('button',{name:'迁移旧存档',exact:true});await button.waitFor()
 assert.equal(calls.filter(row=>row.method==='migrateStorage').length,0)
 await button.click();await page.waitForFunction(()=>window.confirmations.length===1)
 assert.equal(calls.filter(row=>row.method==='migrateStorage').length,0)
 await page.evaluate(()=>window.accept=true);await button.click()
 await page.getByRole('alert').filter({hasText:'busy conflict'}).waitFor()
 await page.getByRole('button',{name:/重试迁移|迁移旧存档/}).click()
 await page.getByText('已迁移为新版存档，旧文件和历史版本已保留。',{exact:true}).waitFor()
 assert.equal(calls.filter(row=>row.method==='migrateStorage').length,2)
 assert.ok(await page.evaluate(()=>window.confirmations.every(text=>text.includes('旧文件')&&text.includes('耗时'))))
 assert.deepEqual(await page.evaluate(()=>window.invalidations),['s'])
})

test('等待确认时切换会话会取消旧入口；后台状态查询不会自动重发迁移',async t=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})})
 t.after(()=>browser.close());const page=await browser.newPage()
 const calls=[]
 await page.exposeFunction('migrationRpc',async(method,args)=>{calls.push({method,args});return {format:'legacy',phase:'idle'}})
 await page.setContent('<div id="root"></div>');await page.addScriptTag({content:await browserReactScript()});await page.addScriptTag({content:await readFile(new URL('../tavern-plugin/src/client/features/storage-migration.js',import.meta.url),'utf8')})
 await page.evaluate(()=>{
  window.Component=createStorageMigrationComponent(modules.react,window.migrationRpc,{confirm:()=>new Promise(resolve=>window.finishConfirm=resolve)})
  window.root=modules['react-dom/client'].createRoot(document.querySelector('#root'))
  window.show=id=>window.root.render(modules.react.createElement(window.Component,{sessionId:id,key:id}));window.show('s')
 })
 await page.getByRole('button',{name:'迁移旧存档',exact:true}).click()
 await page.waitForFunction(()=>typeof window.finishConfirm==='function')
 await page.evaluate(()=>window.show('next'));await page.getByRole('button',{name:'迁移旧存档',exact:true}).waitFor()
 await page.evaluate(()=>window.finishConfirm(true));await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,50)))
 assert.equal(calls.filter(call=>call.method==='migrateStorage').length,0)
 assert.ok(calls.some(call=>call.method==='getStorageMigration'&&call.args.sessionId==='next'))
})

test('状态查询失败时不猜测旧格式，不给出迁移写入口',async t=>{
 const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE?{executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE}:{})})
 t.after(()=>browser.close());const page=await browser.newPage()
 await page.setContent('<div id="root"></div>');await page.addScriptTag({content:await browserReactScript()});await page.addScriptTag({content:await readFile(new URL('../tavern-plugin/src/client/features/storage-migration.js',import.meta.url),'utf8')})
 await page.evaluate(()=>{const C=createStorageMigrationComponent(modules.react,async()=>{throw Error('synthetic status unavailable')},{});modules['react-dom/client'].createRoot(document.querySelector('#root')).render(modules.react.createElement(C,{sessionId:'s'}))})
 await page.getByRole('button',{name:'重新检查存档格式',exact:true}).waitFor()
 assert.ok((await page.locator('body').innerText()).includes('尚未读取存档格式，未执行迁移。'))
 assert.ok(!(await page.locator('body').innerText()).includes('本局使用旧格式'))
 assert.equal(await page.getByRole('button',{name:'迁移旧存档',exact:true}).count(),0)
})
