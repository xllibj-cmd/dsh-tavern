import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
const source=readFileSync(new URL('../harmonyos/host/entry/src/main/ets/backup/MobileSaveWriter.ets',import.meta.url),'utf8')
function fixture({content=Buffer.from('backup'),expected=content,existing=Buffer.alloc(0),limit=expected.length,writeFailure=false,cancelPicker=false,mode,filename='one.dshsave'}={}) {
 let data=Buffer.from(existing),closed=0,opened=0,picked=0,hashes=0;const requests=[],progress=[]
 const globals={Uint8Array,ArrayBuffer,Number,Error,Promise,JSON,parseInt,
  fs:{OpenMode:{WRITE_ONLY:1},openSync:()=>{opened++;return {fd:7}},statSync:()=>({size:data.length}),
   closeSync:()=>closed++,writeSync:(_,buffer)=>{if(writeFailure)throw Error('disk full');const b=Buffer.from(buffer);const n=Math.min(b.length,2);data=Buffer.concat([data,b.subarray(0,n)]);return n},
   truncateSync:()=>{data=Buffer.alloc(0)},fsyncSync(){}},
  picker:{DocumentViewPicker:class {async save(){picked++;return cancelPicker?[]:['file://chosen/new.dshsave']}}},
  webview:{WebCookieManager:{fetchCookieSync:()=> 'test-auth-cookie'}},
  cryptoFramework:{createMd:()=>{hashes++;const hash=createHash('sha256');return{updateSync:({data})=>hash.update(data),digestSync:()=>({data:new Uint8Array(hash.digest())})}}},
  http:{RequestMethod:{POST:'POST',GET:'GET'},HttpDataType:{STRING:1},createHttp(){const callbacks={},req={dead:false,
   on:(name,fn)=>{callbacks[name]=fn},off:name=>delete callbacks[name],destroy(){this.dead=true},
   async request(url,options){requests.push({url,options});return {responseCode:200,result:JSON.stringify({ok:true,transfer:{ticket:'12345678-1234-4234-8234-123456789abc',direction:'download',phase:'ready',filename,bytes:limit,sha256:createHash('sha256').update(expected).digest('hex')}})}},
   async requestInStream(url,options){requests.push({url,options});setImmediate(()=>{if(!req.dead){callbacks.dataReceive?.(content.buffer.slice(content.byteOffset,content.byteOffset+content.length));callbacks.dataEnd?.()}});return 200}}
   return req}}
 }
 const js=stripTypeScriptTypes(source.replace(/^import .*;\n/gm,'').replace('export class','class'))
 const Writer=vm.runInNewContext(js+'\nMobileSaveWriter',globals),writer=new Writer()
 return{writer,requests,progress,save:()=>writer.save('http://127.0.0.1:1234','12345678-1234-4234-8234-123456789abc',{},s=>progress.push(s),mode),data:()=>data,counts:()=>({closed,opened,picked,hashes})}
}
test('system-selected empty file receives partial writes, authenticated fixed URLs and verified digest before success',async()=>{
 const f=fixture();assert.equal(await f.save(),'saved');assert.equal(f.data().toString(),'backup');assert.equal(f.counts().closed,1)
 for(const request of f.requests){assert.equal(request.options.maxRedirects,0);assert.equal(request.options.usingProxy,false);assert.equal(request.options.header.Cookie,'test-auth-cookie');assert.ok(request.url.startsWith('http://127.0.0.1:1234/api/dsh-tavern/'))}
 assert.match(f.progress.at(-1),/备份已保存/);assert.doesNotMatch(JSON.stringify(f.progress),/test-auth-cookie|file:\/\//)
})
test('nonempty selected destination is never overwritten or truncated',async()=>{const f=fixture({existing:Buffer.from('old')});await assert.rejects(f.save(),/BACKUP_SAVE_FAILED/);assert.equal(f.data().toString(),'old');assert.equal(f.counts().closed,1)})
test('bad digest and disk errors never leave a successful or partial backup',async()=>{for(const config of[{expected:Buffer.from('tamper')},{writeFailure:true}]){const f=fixture(config);await assert.rejects(f.save(),/BACKUP_SAVE_FAILED/);assert.equal(f.data().length,0);assert.equal(f.counts().closed,1);assert.ok(!f.progress.some(x=>x.startsWith('备份已保存')))}})
test('oversize ticket and cancelled picker do not open a destination',async()=>{const large=fixture({limit:50*1024*1024+1});await assert.rejects(large.save(),/BACKUP_SAVE_FAILED/);assert.equal(large.counts().opened,0);const cancel=fixture({cancelPicker:true});assert.equal(await cancel.save(),'cancelled');assert.equal(cancel.counts().opened,0)})
test('external origins and arbitrary ticket values are rejected before authentication or picker',async()=>{const f=fixture();for(const origin of['https://example.invalid','http://127.0.0.1:65536','http://127.0.0.1:1234@evil'])await assert.rejects(f.writer.save(origin,'../file',{},()=>{}),/BACKUP_INVALID_TICKET/);assert.equal(f.requests.length,0);assert.equal(f.counts().picked,0)})

test('fixed system prompts mode uses JSON chooser, one MiB limit and authenticated verified writer',async()=>{
 const f=fixture({mode:'system-prompts',filename:'dsh-tavern-system-prompts.json',content:Buffer.from('{}')})
 assert.equal(await f.save(),'saved');assert.equal(f.data().toString(),'{}')
 assert.match(f.progress.at(-1),/系统提示词已保存/)
 for(const filename of ['one.dshsave','secret.json','../dsh-tavern-system-prompts.json']) {
  const bad=fixture({mode:'system-prompts',filename});await assert.rejects(bad.save());assert.equal(bad.counts().picked,0)
 }
 const large=fixture({mode:'system-prompts',filename:'dsh-tavern-system-prompts.json',limit:1048577})
 await assert.rejects(large.save());assert.equal(large.counts().picked,0)
})
