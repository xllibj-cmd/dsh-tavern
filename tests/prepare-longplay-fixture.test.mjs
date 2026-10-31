import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm,lstat,readdir,writeFile} from 'node:fs/promises'
import {join,dirname,resolve} from 'node:path'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
import {prepareLongplayFixture,LONGPLAY_HOME,LONGPLAY_IDENTITIES,LONGPLAY_OLD_REFERENCES} from '../harmonyos/host/tools/prepare-longplay-fixture.mjs'
import {createChatJournalStore} from '../tavern-plugin/lib/domain/chat-journal-store.js'
if(!process.env.DSH_BOOT_MODULE)throw Error('DSH_BOOT_MODULE must select the locked test runtime')
const runtimeRoot=resolve(dirname(process.env.DSH_BOOT_MODULE),'../../../..')
const require=createRequire(process.env.DSH_BOOT_MODULE)
const load=name=>import(pathToFileURL(require.resolve(name)).href)
const {Context}=await load('@deepseek-ai/cordis')
const {default:Jsonl}=await load('@deepseek-ai/dsh-session-persistence-jsonl')
const {Session}=await load('@deepseek-ai/dsh-session')
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
async function fixture(t,options={}){
 const root=await mkdtemp('/private/tmp/longplay-generator-test-');t.after(()=>rm(root,{recursive:true,force:true}))
 const outputDir=join(root,'output'),manifest=await prepareLongplayFixture({runtimeRoot,outputDir,...options})
 return {root,outputDir,manifest,home:join(outputDir,'home'),dataRoot:join(outputDir,'home/profile-data/tavern-mobile/data')}
}
test('新树真实SDK+JSONL+新格式Chat有600行、300个completed轮次、末40窗口from560',async t=>{
 const f=await fixture(t),m=f.manifest
 assert.equal(m.targetHome,LONGPLAY_HOME);assert.equal(m.dataProfile,'tavern-mobile')
 assert.equal(m.targetCwd,LONGPLAY_HOME+'/profile-data/tavern-mobile/data/resources')
 assert.deepEqual(m.identities,{sourceSessionId:'session-harmony-longplay-v30-300',chatId:'chat-harmony-longplay-v30-300',cardPath:'cards/harmony-longplay-v30-300.json'})
 const store=createChatJournalStore({dataRoot:f.dataRoot}),chat=await store.read(m.identities.chatId)
 assert.equal(chat.messages.length,600);assert.equal(chat.backgroundConfigVersion,1);assert.equal(chat.conversationFeaturesVersion,1);assert.equal(chat.settleStatus,'done')
 assert.match(await store.version(chat.id),/^native:/)
 const window=await store.readWindow(chat.id,{limit:40})
 assert.equal(window.from,560);assert.equal(window.to,599);assert.equal(window.messageCount,600);assert.equal(window.chat.messages.length,40)
 assert.equal(window.chat.messages[0].turn,281);assert.equal(window.chat.messages.at(-1).turn,300)
 const ctx=new Context();await ctx.plugin(Jsonl,{root:join(f.home,'profile-data/tavern-mobile/sessions')});t.after(()=>ctx.fiber.dispose())
 assert.equal(ctx.sessionPersistence.locate({id:m.identities.sourceSessionId,cwd:m.targetCwd}).path,join(f.home,m.nativeFile))
 const h=await ctx.sessionPersistence.open(m.identities.sourceSessionId,'read')
 const events=(await h.read()).events
 assert.equal(h.header.cwd,m.targetCwd);assert.equal(h.header.agentPreset,'tavern');assert.equal(h.inheritedEventCount,0)
 assert.equal(events.filter(e=>e.type==='turn/end'&&e.data.reason.kind==='completed').length,300)
 assert.equal(events.filter(e=>e.type==='user/message').length,300);assert.equal(events.filter(e=>e.type==='assistant/message').length,300)
 const restored=Session.fromRestore(h.header.id,events,h.header,0,'detached');assert.equal(restored.deriveMessages().length,600)
 assert.equal(chat.messages[0].text,'【用户标记 U001】第001轮：沿着静态灯塔小路散步，记录中文与emoji 🌙🧭。旧引用 chat-old-marker session-old-marker cards/old-marker.json 不替换。')
 assert.match(chat.messages.at(-1).text,/源标记 A300/)
 for(const index of [0,1,560,599])assert.ok(chat.messages[index].text.includes(LONGPLAY_OLD_REFERENCES))
 assert.equal(events.find(e=>e.type==='user/message').data.content[0].text,chat.messages[0].text)
 assert.equal(events.findLast(e=>e.type==='assistant/message').data.message.content[0].text,chat.messages.at(-1).text)
 await h.close()
 assert.equal(m.window.from,560);assert.equal(m.counts.modelCalls,0)
})

test('PNG头像、JSON卡、静态世界书/预设可由真实资源接口读取，清单精确列出所有新对象',async t=>{
 const {createFileResourceStore}=await import('../tavern-plugin/lib/domain/file-resources.js')
 const {createMobileCapabilities}=await import('../tavern-plugin/lib/domain/mobile-capabilities.js')
 const f=await fixture(t),m=f.manifest,resources=createFileResourceStore({dataRoot:f.dataRoot}),policy=createMobileCapabilities('harmonyos-basic')
 assert.equal(await resources.hasCardImage(m.identities.cardPath),true)
 const png=await resources.readCardImage(m.identities.cardPath)
 assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');assert.equal(png.readUInt32BE(16),64);assert.equal(png.readUInt32BE(20),64)
 const original=await resources.originalCardPayload(m.identities.cardPath);assert.equal(original.kind,'png')
 const card=JSON.parse(await readFile(resources.absolute(m.identities.cardPath),'utf8'))
 assert.equal(card.data.name,'灯塔向导');policy.assertContent(card)
 const book=JSON.parse(await readFile(resources.absolute('worldbooks/harmony-longplay-v30-300.json'),'utf8'));assert.equal(book.entries[0].constant,true);policy.assertContent(book)
 const chat=await createChatJournalStore({dataRoot:f.dataRoot}).read(m.identities.chatId)
 assert.equal(chat.runtimePresetPath,'presets/harmony-longplay-v30-300.json');assert.ok(chat.runtimePresetSnapshot.front.entries.length>0)
 assert.equal(chat.runtimePresetSnapshot.regexScripts.length,0);policy.assertContent(chat.runtimePresetSnapshot)
 assert.deepEqual(card.data.character_book,book);assert.deepEqual(chat.openingWorldbookSnapshot.document,book)
 const disk=[]
 async function walk(dir,prefix=''){for(const entry of await readdir(dir,{withFileTypes:true})){const rel=prefix+entry.name;if(entry.isDirectory())await walk(join(dir,entry.name),rel+'/');else disk.push(rel)}}
 await walk(f.home)
 assert.deepEqual(m.targets.map(t=>t.relativePath).sort(),disk.sort())
 for(const target of m.targets){
  assert.equal(target.policy,'create-only');assert.equal(target.destination,m.targetHome+'/'+target.relativePath)
  assert.equal(target.localPath,'home/'+target.relativePath)
  const data=await readFile(join(f.outputDir,target.localPath));assert.equal(data.length,target.bytes);assert.equal(sha(data),target.sha256)
 }
 assert.ok(m.targets.some(t=>t.relativePath.endsWith('/originals/cards/harmony-longplay-v30-300.png')))
 for(const path of ['index.json','sessions.json','.worldbook-bindings.json'])await assert.rejects(readFile(join(f.dataRoot,path)),{code:'ENOENT'})
 assert.deepEqual(m.registrations.sessions,{'session-harmony-longplay-v30-300':'chat-harmony-longplay-v30-300'})
 assert.equal(m.registrations.index.chats.length,1)
 assert.match(await readFile(join(f.outputDir,'README.md'),'utf8'),/不要替换index.json、sessions.json/)
})

test('真实末50轮快照可准备分支，旧ID文字和先后源/用户标记不被替换或回写',async t=>{
 const {conversationStateAtTurn}=await import('../tavern-plugin/lib/domain/conversation-fork-point.js')
 const {createMobileForkPreparation}=await import('../tavern-plugin/lib/domain/mobile-conversation-fork-preparation.js')
 const f=await fixture(t),m=f.manifest,store=createChatJournalStore({dataRoot:f.dataRoot}),source=await store.read(m.identities.chatId)
 const before=structuredClone(source),nativeBefore=await readFile(join(f.home,m.nativeFile))
 for(const turn of [251,281,300]){
  const selected=await conversationStateAtTurn(source,turn,store.readRevision)
  assert.equal(selected.state.messages.length,turn*2);assert.equal(selected.state.messages.at(-1).turn,turn)
 }
 const ctx=new Context();await ctx.plugin(Jsonl,{root:join(f.home,m.nativeRoot)});t.after(()=>ctx.fiber.dispose())
 const handle=await ctx.sessionPersistence.open(m.identities.sourceSessionId,'read')
 const native=Session.fromRestore(handle.header.id,(await handle.read()).events,handle.header,0,'detached');await handle.close()
 const preparation=createMobileForkPreparation({read:async()=>store.read(source.id),readRevision:store.readRevision,native:async()=>native,assertStatic:async()=>{}})
 const preview=await preparation.prepare(source.sessionId,281)
 const targets={chatId:'chat-mobile-fork-11111111-1111-4111-8111-111111111111',sessionId:'session-mobile-fork-22222222-2222-4222-8222-222222222222',branchId:'branch-mobile-fork-33333333-3333-4333-8333-333333333333'}
 const fork=await preparation.materialize(source.sessionId,preview.ticket,targets)
 assert.equal(fork.chat.id,targets.chatId);assert.equal(fork.chat.messages.length,562)
 assert.equal(fork.chat.messages[0].text,before.messages[0].text);assert.equal(fork.chat.messages[1].text,before.messages[1].text)
 assert.equal(fork.chat.messages.at(-1).text,before.messages[561].text)
 assert.ok(fork.chat.messages[0].text.includes(LONGPLAY_OLD_REFERENCES));assert.equal(fork.chat.cardPath,LONGPLAY_IDENTITIES.cardPath)
 assert.deepEqual(await store.read(source.id),before);assert.deepEqual(await readFile(join(f.home,m.nativeFile)),nativeBefore)
 assert.match(before.messages.at(-2).text,/用户标记 U300/);assert.match(before.messages.at(-1).text,/源标记 A300/)
})

test('已有输出（含空目录/软链接）和正常home身份、错误cwd/参数均拒绝，不覆盖源标记',async t=>{
 const {mkdir,symlink}=await import('node:fs/promises')
 const {spawnSync}=await import('node:child_process')
 const root=await mkdtemp('/private/tmp/longplay-refusal-');t.after(()=>rm(root,{recursive:true,force:true}))
 const previous=join(root,'previous');await mkdir(previous);await writeFile(join(previous,'user-marker'),'preserve prior tree')
 await assert.rejects(prepareLongplayFixture({runtimeRoot,outputDir:previous}),{code:'EEXIST'})
 assert.equal(await readFile(join(previous,'user-marker'),'utf8'),'preserve prior tree')
 const empty=join(root,'empty');await mkdir(empty);await assert.rejects(prepareLongplayFixture({runtimeRoot,outputDir:empty}),{code:'EEXIST'})
 const alias=join(root,'alias');await symlink(previous,alias);await assert.rejects(prepareLongplayFixture({runtimeRoot,outputDir:alias}),{code:'EEXIST'})
 for(const home of ['/data/storage/el2/base/haps/entry/files/dsh-home-harmony-v2',LONGPLAY_HOME+'/../../normal','relative','/Users/someone/.dsh'])await assert.rejects(prepareLongplayFixture({runtimeRoot,home,outputDir:join(root,'bad')}),/DEBUG namespace/)
 await assert.rejects(prepareLongplayFixture({runtimeRoot,cwd:'/wrong/resources',outputDir:join(root,'bad')}),/cwd identity/)
 await assert.rejects(lstat(join(root,'bad')),{code:'ENOENT'})
 for(const args of [['--device'],['--output'],['--home',LONGPLAY_HOME,'--home',LONGPLAY_HOME]]){
  const child=spawnSync(process.execPath,['harmonyos/host/tools/prepare-longplay-fixture.mjs',...args],{encoding:'utf8'})
  assert.notEqual(child.status,0);assert.match(child.stderr,/argument/)
 }
})

test('home/CWD仅作远端身份参与SDK locate，本机输出根及环境不重写正文或正常home',async t=>{
 const {mkdir}=await import('node:fs/promises')
 const root=await mkdtemp('/private/tmp/longplay-home-identity-');t.after(()=>rm(root,{recursive:true,force:true}))
 const userHome=join(root,'normal-home');await mkdir(userHome);await writeFile(join(userHome,'source-marker'),'normal home stays untouched')
 const previous=process.env.DSH_HOME;process.env.DSH_HOME=userHome
 let m
 try{m=await prepareLongplayFixture({outputDir:join(root,'new'),home:LONGPLAY_HOME+'/identity-test',cwd:LONGPLAY_HOME+'/identity-test/profile-data/tavern-mobile/data/resources'})}
 finally{if(previous===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=previous}
 assert.equal(await readFile(join(userHome,'source-marker'),'utf8'),'normal home stays untouched')
 assert.deepEqual(await readdir(userHome),['source-marker'])
 assert.equal(m.targetCwd,LONGPLAY_HOME+'/identity-test/profile-data/tavern-mobile/data/resources')
 const localHome=join(root,'new/home'),ctx=new Context();await ctx.plugin(Jsonl,{root:join(localHome,m.nativeRoot)});t.after(()=>ctx.fiber.dispose())
 assert.equal(ctx.sessionPersistence.locate({id:LONGPLAY_IDENTITIES.sourceSessionId,cwd:m.targetCwd}).path,join(localHome,m.nativeFile))
 const chat=await createChatJournalStore({dataRoot:join(localHome,'profile-data/tavern-mobile/data')}).read(LONGPLAY_IDENTITIES.chatId)
 assert.equal(chat.messages.length,600);assert.ok(chat.messages[0].text.includes(LONGPLAY_OLD_REFERENCES))
 assert.equal(JSON.stringify(m).includes(userHome),false)
})

test('CLI显式runtime-root默认新临时树，缺少runtime选择时失败且不查会话path文件',async t=>{
 const {spawnSync}=await import('node:child_process')
 const child=spawnSync(process.execPath,['harmonyos/host/tools/prepare-longplay-fixture.mjs','--runtime-root',runtimeRoot],{encoding:'utf8',env:{...process.env,DSH_BOOT_MODULE:''},timeout:60000})
 assert.equal(child.status,0,child.stderr)
 const result=JSON.parse(child.stdout);t.after(()=>rm(result.outputDir,{recursive:true,force:true}))
 assert.match(result.outputDir,/^\/private\/tmp\/dsh-longplay-v30-/)
 assert.deepEqual(result.counts,{turns:300,messages:600,nativeEvents:1800,modelCalls:0})
 const manifest=JSON.parse(await readFile(result.manifest,'utf8'));assert.equal(manifest.targetHome,LONGPLAY_HOME)
 const missing=spawnSync(process.execPath,['harmonyos/host/tools/prepare-longplay-fixture.mjs'],{encoding:'utf8',env:{...process.env,DSH_BOOT_MODULE:''},timeout:10000})
 assert.equal(missing.status,1);assert.match(missing.stderr,/--runtime-root.*DSH_BOOT_MODULE/)
})
