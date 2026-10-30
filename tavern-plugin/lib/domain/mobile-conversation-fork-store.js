import {constants} from 'node:fs'
import {mkdir,lstat,realpath,open,rename,unlink,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {forkError,forkHash,forkId,validateMobileForkRecord} from './mobile-conversation-fork-record.js'
const LIMIT=150*1024*1024,MARKER='owner.json',BUNDLE='bundle.json'
async function exists(file){try{return await lstat(file)}catch(e){if(e.code==='ENOENT')return null;throw e}}
async function directory(file){const s=await lstat(file);if(!s.isDirectory()||s.isSymbolicLink())throw forkError('OWNERSHIP');return s}
async function syncDirectory(file){const h=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{await h.sync()}finally{await h.close()}}
async function readFile(file,limit){
 let h
 try{h=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)}catch{throw forkError('OWNERSHIP')}
 try{
  const before=await h.stat();if(!before.isFile()||before.nlink!==1||before.size>limit)throw forkError('OWNERSHIP')
  const chunks=[];let total=0
  for(;;){const buffer=Buffer.allocUnsafe(Math.min(65536,limit+1-total)),{bytesRead}=await h.read(buffer,0,buffer.length,null);if(!bytesRead)break;total+=bytesRead;if(total>limit)throw forkError('OWNERSHIP');chunks.push(buffer.subarray(0,bytesRead))}
  const after=await h.stat(),named=await lstat(file)
  if(total!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||after.nlink!==1||named.isSymbolicLink()||named.dev!==before.dev||named.ino!==before.ino)throw forkError('OWNERSHIP')
  return Buffer.concat(chunks,total)
 }finally{await h.close()}
}
async function createFile(file,bytes){const h=await open(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await h.writeFile(bytes);await h.sync()}finally{await h.close()}}
/** Private staging only: no live Session, Agent, registry, path RPC, or model.
 * One live transaction service per profile/process. Caller supplies a trusted
 * root; normalize it once and reject replacement/link children on every access.
 * Intent writes are atomic+fsynced. A crash before the owner marker is durable
 * leaves an unproved directory untouched, never guessed owned. */
export async function createMobileForkStore({root}){
 await mkdir(root,{recursive:true,mode:0o700});await directory(root);root=await realpath(root)
 const stamp=s=>({dev:String(s.dev),ino:String(s.ino)})
 const identity=await directory(root),children={}
 for(const name of ['journal','staging']){
  try{await mkdir(join(root,name),{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
  children[name]=stamp(await directory(join(root,name)))
 }
 const identityFile=join(root,'store-identity.json'),identityBytes=Buffer.from(JSON.stringify({format:'dsh.mobile-fork-store',version:1,root:stamp(identity),...children}))
 if(await exists(identityFile)){
  if(!(await readFile(identityFile,4096)).equals(identityBytes))throw forkError('OWNERSHIP')
 }else{
  if((await readdir(join(root,'journal'))).length||(await readdir(join(root,'staging'))).length)throw forkError('OWNERSHIP')
  await createFile(identityFile,identityBytes)
 }
 await syncDirectory(root)
 async function check(){
  const current=await directory(root)
  if(current.dev!==identity.dev||current.ino!==identity.ino||!(await readFile(identityFile,4096)).equals(identityBytes))throw forkError('OWNERSHIP')
  for(const name of ['journal','staging'])if(JSON.stringify(stamp(await directory(join(root,name))))!==JSON.stringify(children[name]))throw forkError('OWNERSHIP')
 }
 function key(id){if(!forkId(id))throw forkError('INVALID');return forkHash(id)}
 const recordFile=id=>join(root,'journal',key(id)+'.json'),stagePath=id=>join(root,'staging',key(id))
 const owner=record=>({format:'dsh.mobile-fork-owner',request:record.request,targets:record.targets,nonce:record.nonce})
 async function verifyOwner(record){
  const dir=stagePath(record.request.requestId);await directory(dir)
  if((await readFile(join(dir,MARKER),16384)).toString()!==JSON.stringify(owner(record)))throw forkError('OWNERSHIP')
  if((await readdir(dir)).some(name=>![MARKER,BUNDLE].includes(name)))throw forkError('OWNERSHIP')
  return dir
 }
 return Object.freeze({
  async read(id){await check();const file=recordFile(id);if(!await exists(file))return null;return validateMobileForkRecord(JSON.parse((await readFile(file,16384)).toString()),id)},
  async write(id,record){
   await check();record=validateMobileForkRecord(record,id)
   const file=recordFile(id),temp=file+'.'+randomUUID()+'.tmp',bytes=Buffer.from(JSON.stringify(record))
   if(bytes.length>16384)throw forkError('RECORD')
   const old=await exists(file);if(old&&(!old.isFile()||old.isSymbolicLink()||old.nlink!==1))throw forkError('OWNERSHIP')
   let created=false
   try{await createFile(temp,bytes);created=true;await rename(temp,file);await syncDirectory(join(root,'journal'))}finally{if(created)await unlink(temp).catch(e=>{if(e.code!=='ENOENT')throw e})}
  },
  async list(){
   await check();const result=[]
   for(const name of await readdir(join(root,'journal'))){
    if(name.endsWith('.tmp'))continue
    if(!/^[a-f0-9]{64}\.json$/.test(name))throw forkError('RECORD')
    const bytes=await readFile(join(root,'journal',name),16384),raw=JSON.parse(bytes.toString()),id=raw?.request?.requestId
    validateMobileForkRecord(raw,id);if(name!==key(id)+'.json')throw forkError('RECORD');result.push(id)
   }
   return result
  },
  async stage(record,bundle){
   await check();validateMobileForkRecord(record,record.request.requestId)
   const bytes=Buffer.from(JSON.stringify(bundle));if(bytes.length>LIMIT)throw forkError('LIMIT')
   const dir=stagePath(record.request.requestId)
   await mkdir(dir,{mode:0o700});await syncDirectory(join(root,'staging'))
   await createFile(join(dir,MARKER),Buffer.from(JSON.stringify(owner(record))));await syncDirectory(dir)
   await createFile(join(dir,BUNDLE),bytes);await syncDirectory(dir)
   return {sha256:forkHash(bytes),bytes:bytes.length}
  },
  async load(record){
   await check();validateMobileForkRecord(record,record.request.requestId)
   if(!record.proof)throw forkError('RECORD')
   const dir=await verifyOwner(record),bytes=await readFile(join(dir,BUNDLE),LIMIT)
   if(bytes.length!==record.proof.bytes||forkHash(bytes)!==record.proof.sha256)throw forkError('OWNERSHIP')
   return JSON.parse(bytes.toString())
  },
  async discard(record){
   await check();validateMobileForkRecord(record,record.request.requestId)
   const dir=stagePath(record.request.requestId);if(!await exists(dir))return
   await verifyOwner(record)
   if(record.proof&&await exists(join(dir,BUNDLE))){const bytes=await readFile(join(dir,BUNDLE),LIMIT);if(bytes.length!==record.proof.bytes||forkHash(bytes)!==record.proof.sha256)throw forkError('OWNERSHIP')}
   // Exact files only. Unknown entries, links, hardlinks and owner mismatches
   // retain everything for review, never recursive deletion or source cleanup.
   for(const name of [MARKER,BUNDLE]){const file=join(dir,name);if(await exists(file))await readFile(file,name===MARKER?16384:LIMIT)}
   await unlink(join(dir,BUNDLE)).catch(e=>{if(e.code!=='ENOENT')throw e})
   // Keep the tiny owner tombstone. Removing it before the failed receipt is
   // durable would make a crash during cleanup permanently unprovable.
   await syncDirectory(dir)
  }
 })
}
