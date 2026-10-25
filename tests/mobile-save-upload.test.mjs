import test from 'node:test'
import assert from 'node:assert/strict'
import { uploadMobileSaveFile } from '../tavern-plugin/src/client/modules/mobile-save-upload.js'
const ticket='12345678-1234-4234-8234-123456789abc'
function fixture() {
 let xhr
 class Xhr {
  upload={};headers={}
  constructor(){xhr=this}
  open(method,url){Object.assign(this,{method,url})}
  setRequestHeader(k,v){this.headers[k]=v}
  send(file){this.file=file}
  abort(){this.aborted=true;this.onabort?.()}
 }
 return{Xhr,xhr:()=>xhr}
}
test('selected File streams to fixed authenticated ticket endpoint with genuine byte progress',async()=>{
 const f=fixture(),file={size:42},progress=[]
 const pending=uploadMobileSaveFile({ticket,file,Xhr:f.Xhr,progress:value=>progress.push(value)})
 const x=f.xhr();assert.equal(x.method,'POST');assert.equal(x.url,'/api/dsh-tavern/mobile-save/upload/'+ticket)
 assert.equal(x.withCredentials,true);assert.equal(x.file,file)
 x.upload.onprogress({loaded:21,lengthComputable:false});assert.deepEqual(progress,[{bytes:21}])
 Object.assign(x,{status:200,response:{ok:true,transfer:{ticket,bytes:42}}});x.onload()
 assert.equal((await pending).bytes,42);assert.equal(x.upload.onprogress,null)
})
test('invalid ticket and oversize inputs fail before opening any connection',async()=>{
 const f=fixture()
 await assert.rejects(uploadMobileSaveFile({ticket:'https://external/',file:{size:1},Xhr:f.Xhr}))
 await assert.rejects(uploadMobileSaveFile({ticket,file:{size:50*1024*1024+1},Xhr:f.Xhr}))
 assert.equal(f.xhr(),undefined)
})
test('cancel, timeout, disconnect and failed server response never report success',async()=>{
 for(const kind of['abort','timeout','error','server']){
  const f=fixture(),controller=new AbortController()
  const pending=uploadMobileSaveFile({ticket,file:{size:42},signal:controller.signal,Xhr:f.Xhr})
  const rejected=assert.rejects(pending)
  if(kind==='abort')controller.abort()
  else if(kind==='server'){Object.assign(f.xhr(),{status:400,response:{ok:false,errorCode:'TRANSFER_LIMIT'}});f.xhr().onload()}
  else f.xhr()['on'+kind]()
  await rejected
  assert.equal(f.xhr().onload,null)
 }
})
