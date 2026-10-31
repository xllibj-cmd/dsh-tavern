import {constants} from 'node:fs'
import {lstat,mkdir,open,readdir,unlink} from 'node:fs/promises'
import {basename,dirname,isAbsolute,join,resolve} from 'node:path'
import * as zlib from 'node:zlib'
import {forkError,forkHash,forkKeys,validateMobileForkRecord} from './mobile-conversation-fork-record.js'

const FORMAT='dsh.mobile-fork-publication',MARKER='.mobile-fork-owner.json',LOCK='session.lock',LIMIT=150*1024*1024
const canonical=value=>JSON.stringify(value,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v)
const equal=(a,b)=>canonical(a)===canonical(b)
const stamp=s=>({dev:String(s.dev),ino:String(s.ino)})
// Chat storage stamps are bookkeeping, not immutable fork snapshot content.
const chatSnapshot=chat=>{const {_storageRevision,updatedAt,...snapshot}=chat;return snapshot}
const chatEqual=(a,b)=>equal(chatSnapshot(a),chatSnapshot(b))
const fail=()=>{throw forkError('OWNERSHIP')}
async function info(path){try{return await lstat(path)}catch(e){if(e.code==='ENOENT')return null;throw e}}
async function parents(path){
 for(let p=path;;p=dirname(p)){
  const s=await info(p);if(s&&(!s.isDirectory()||s.isSymbolicLink()))fail()
  if(p===dirname(p))break
 }
}
async function sync(path){const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{await h.sync()}finally{await h.close()}}
async function create(path,bytes){const h=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await h.writeFile(bytes);await h.sync();return stamp(await h.stat())}finally{await h.close()}}
async function bytes(path,limit=LIMIT){
 const h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
 try{
  const before=await h.stat();if(!before.isFile()||before.nlink!==1||before.size>limit)fail()
  const data=await h.readFile(),after=await h.stat(),named=await lstat(path)
  if(data.length!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs||!equal(stamp(before),stamp(named))||named.isSymbolicLink()||after.nlink!==1)fail()
  return {data,...stamp(before),bytes:data.length,sha256:forkHash(data)}
 }finally{await h.close()}
}
function fileStamp(value){forkKeys(value,['dev','ino']);if(typeof value.dev!=='string'||typeof value.ino!=='string'||!/^\d+$/.test(value.dev)||!/^\d+$/.test(value.ino))fail()}

/** One publisher/profile, externally exclude admission of reserved targets until
 * publication succeeds. store is a SEPARATE durable atomic companion journal,
 * keyed by requestId, NOT the fork-transaction store. paths(targets) must use
 * SDK locate({id:targets.sessionId,cwd}); never take a path from an RPC/receipt.
 * writeChat(chat,metadata) is raw durable Chat storage (no registry rollback);
 * updateLinks(updater) is atomic; syncIndex(chat) must propagate durable errors.
 * Read callbacks observe persisted state, not speculative caches. isActive is
 * authoritative for ALL native writers, including other processes. No Agent,
 * announce, resource copy/deletion, source fork or recursive removal occurs.
 * hasReservation uses readChatOwner(id), default readChat, accepting only the
 * id/sessionId/cardPath/mobileForkOwner slice; it never reads native history.
 * isPublished seals a fully verified companion proof before returning true;
 * only completed records with that seal use mutable-log ownership checks.
 */
export function createMobileForkPublication({store,paths,persistence,cwd,readChat,readChatOwner=readChat,writeChat,readLinks,readIndex,updateLinks,syncIndex,isActive=()=>false}){
 if(!store||!persistence||[store.read,store.write,paths,persistence.create,persistence.open,readChat,readChatOwner,writeChat,readLinks,readIndex,updateLinks,syncIndex,isActive].some(fn=>typeof fn!=='function')||typeof cwd!=='string'||!isAbsolute(cwd))throw forkError('ADAPTER')
 let tail=Promise.resolve()
 const owner=r=>({requestId:r.request.requestId,nonce:r.nonce})
 const identity=r=>({request:r.request,targets:r.targets,nonce:r.nonce,proof:r.proof})
 function recordOf(input){forkKeys(input,['format','version','request','targets','nonce','phase','proof','errorCode']);forkKeys(input.request,['requestId','sessionId','ticket']);const r=validateMobileForkRecord(input,input?.request?.requestId);if(!['publishing','completed'].includes(r.phase))throw forkError('RECORD');return r}
 async function addresses(r){
  const p=await paths(structuredClone(r.targets))
  forkKeys(p,['nativeDirectory','nativeFile'])
  if(Object.values(p).some(v=>typeof v!=='string'||!isAbsolute(v)||resolve(v)!==v)||dirname(p.nativeFile)!==p.nativeDirectory||[MARKER,LOCK].includes(basename(p.nativeFile)))fail()
  await parents(dirname(p.nativeDirectory));return p
 }
 async function load(r){
  const row=await store.read(r.request.requestId);if(row==null)return null
  try{
  forkKeys(row,['format','version','identity','cardPath','nativeHash','chatHash','directory','marker','lock','native','sealed'])
  if(row.format!==FORMAT||row.version!==1||typeof row.cardPath!=='string'||!equal(row.identity,identity(r))||typeof row.sealed!=='boolean'||!/^[a-f0-9]{64}$/.test(row.nativeHash)||!/^[a-f0-9]{64}$/.test(row.chatHash))fail()
  for(const key of ['directory','marker','lock'])if(row[key]!==null)fileStamp(row[key])
  if(row.native!==null){forkKeys(row.native,['dev','ino','bytes','sha256']);fileStamp({dev:row.native.dev,ino:row.native.ino});if(!Number.isSafeInteger(row.native.bytes)||row.native.bytes<1||row.native.bytes>LIMIT||!/^[a-f0-9]{64}$/.test(row.native.sha256))fail()}
  if(row.sealed&&(!row.directory||!row.marker||!row.lock||!row.native))fail()
  return structuredClone(row)
  }catch{fail()}
 }
 const save=(r,row)=>store.write(r.request.requestId,structuredClone(row))
 function chatOwned(chat,r){return chat?.id===r.targets.chatId&&chat.sessionId===r.targets.sessionId&&chat.timeline?.branchId===r.targets.branchId&&equal(chat.mobileForkOwner,owner(r))}
 function registry(r,links,index){
  if(!links||typeof links!=='object'||Array.isArray(links)||!index||!Array.isArray(index.chats))fail()
  const {chatId,sessionId}=r.targets,rows=index.chats.filter(row=>row.id===chatId)
  if(Object.hasOwn(links,sessionId)&&links[sessionId]!==chatId||Object.entries(links).some(([sid,cid])=>cid===chatId&&sid!==sessionId)||rows.length>1||index.chats.some(row=>row.sessionId===sessionId&&row.id!==chatId)||rows.some(row=>row.sessionId!==undefined&&row.sessionId!==sessionId))fail()
  return {linked:links[sessionId]===chatId,indexed:rows.length===1,row:rows[0]}
 }
 async function state(r,row){
  const chat=await readChat(r.targets.chatId),flags=registry(r,await readLinks(),await readIndex())
  if(chat&&!chatOwned(chat,r)||(!row&&(chat||flags.linked||flags.indexed))||flags.linked&&!chat)fail()
  if(row&&chat&&r.phase!=='completed'&&chat.cardPath!==row.cardPath||flags.indexed&&(!chat||flags.row.cardPath!==chat.cardPath))fail()
  return {chat,...flags}
 }
 async function regular(path,expected){
  const s=await info(path);if(!s?.isFile()||s.isSymbolicLink()||s.nlink!==1||expected&&!equal(stamp(s),{dev:expected.dev,ino:expected.ino}))fail();return s
 }
 async function directory(r,row,p){
  const s=await info(p.nativeDirectory)
  if(!s)return false
  if(!row?.directory||!s.isDirectory()||s.isSymbolicLink()||!equal(stamp(s),row.directory))fail()
  const names=await readdir(p.nativeDirectory)
  if(names.some(name=>![MARKER,LOCK,basename(p.nativeFile)].includes(name)))fail()
  await regular(join(p.nativeDirectory,MARKER),row.marker)
  const marker=await bytes(join(p.nativeDirectory,MARKER),16384)
  if(!equal(JSON.parse(marker.data.toString()),{format:FORMAT,...identity(r),directory:row.directory}))fail()
  if(!row.marker||!row.lock)fail()
  await regular(join(p.nativeDirectory,LOCK),row.lock)
  if(await info(p.nativeFile))await regular(p.nativeFile,row.native)
  else if(row.sealed)fail()
  return true
 }
 async function active(r){if(await isActive(r.targets.sessionId))throw forkError('PUBLICATION_PENDING')}
 async function native(r,p,expectedHash,snapshot){
  const physical=await bytes(p.nativeFile)
  // SDK reads intentionally tolerate torn tails. Reject ignored bytes as a
  // complete proof: every physical JSONL record must parse and be terminated.
  let decoded=physical.data
  if(p.nativeFile.endsWith('.zstd')){
   if(typeof zlib.zstdDecompressSync!=='function')throw forkError('UNAVAILABLE')
   // Node's one-shot decoder stops at the FIRST frame. The SDK writes
   // independent checksummed header/event frames; consume each one exactly.
   const chunks=[];let offset=0,total=0
   try{
    while(offset<physical.data.length){
     if(physical.data.length-offset<4||physical.data.readUInt32LE(offset)!==0xfd2fb528)fail()
     const result=zlib.zstdDecompressSync(physical.data.subarray(offset),{info:true,maxOutputLength:LIMIT-total})
     const consumed=result.engine.bytesWritten
     if(!Number.isSafeInteger(consumed)||consumed<1||consumed>physical.data.length-offset)fail()
     offset+=consumed;total+=result.buffer.length;if(total>LIMIT)fail();chunks.push(result.buffer)
    }
   }catch{fail()}
   decoded=Buffer.concat(chunks,total)
  }
  const text=decoded.toString('utf8');if(!text.endsWith('\n')||!Buffer.from(text).equals(decoded))fail()
  const lines=text.slice(0,-1).split('\n');for(const line of lines)JSON.parse(line)
  const h=await persistence.open(r.targets.sessionId,'read')
  try{
   const result=await h.read(),events=result.events
   if(h.header?.id!==r.targets.sessionId||h.header.parentSession!==r.request.sessionId||h.header.cwd!==cwd||!h.header.isSeeded||!Number.isSafeInteger(h.inheritedEventCount)||h.inheritedEventCount<1||!Array.isArray(events)||lines.length!==events.length+1||events.some((e,i)=>e.seq!==i))fail()
   if(forkHash(canonical({header:h.header,events,inheritedEventCount:h.inheritedEventCount}))!==expectedHash)fail()
   if(snapshot&&(!equal({...snapshot.header,delegationDepth:snapshot.header.delegationDepth??0},h.header)||h.inheritedEventCount!==snapshot.inheritedEventCount||!equal(events,snapshot.events)))fail()
  }finally{await h.close()}
  const after=await regular(p.nativeFile,physical)
  if(after.size!==physical.bytes)fail()
  return {dev:physical.dev,ino:physical.ino,bytes:physical.bytes,sha256:physical.sha256}
 }
 function bundleOf(r,bundle){
  const encoded=JSON.stringify(bundle),s=bundle?.session,c=bundle?.chat,b=c?.mobileForkBoundary
  if(Buffer.byteLength(encoded)!==r.proof.bytes||forkHash(encoded)!==r.proof.sha256||c.id!==r.targets.chatId||c.sessionId!==r.targets.sessionId||c.timeline?.branchId!==r.targets.branchId||c.mobileForkOwner!==undefined||!b||b.schema!==1||b.messageCount!==c.messages?.length||!Number.isSafeInteger(b.atSeq)||b.atSeq<0||s?.header?.id!==r.targets.sessionId||s.header.parentSession!==r.request.sessionId||s.header.cwd!==cwd||s.header.isSeeded!==true||s.inheritedEventCount!==b.atSeq+1||s.events?.length!==b.atSeq+2||s.events.some((e,i)=>e.seq!==i)||s.events.at(-1)?.type!=='session/end-seed'||s.events.at(-1)?.data?.inherited!==true)throw forkError('RECORD')
  return structuredClone(bundle)
 }
 async function isPublished(r){
  const row=await load(r),p=await addresses(r),s=await state(r,row),owned=await directory(r,row,p)
  if(!row||!owned||!s.chat||!await info(p.nativeFile))return false
  if(!s.linked||!s.indexed)return false
  if(row.sealed&&r.phase==='completed'){if((await regular(p.nativeFile,row.native)).size<1)fail();return true}
  if(forkHash(canonical(chatSnapshot(s.chat)))!==row.chatHash)fail()
  await active(r)
  // Pending publication cannot be blessed from registry existence alone.
  const proof=await native(r,p,row.nativeHash)
  if(!row.native||!equal(row.native,proof))return false
  // Coordinator recovery may complete directly from this answer, without
  // invoking publish. Seal the durable proof BEFORE returning true.
  if(!row.sealed){row.sealed=true;await save(r,row)}
  return true
 }
 const api={
  async hasReservation(input){
   const r=recordOf(input)
   try{
    const row=await load(r);if(!row)return false
    const p=await addresses(r);if(!await directory(r,row,p))return false
    const chat=await readChatOwner(r.targets.chatId)
    if(!chat||chat.id!==r.targets.chatId||chat.sessionId!==r.targets.sessionId||r.phase!=='completed'&&chat.cardPath!==row.cardPath||!equal(chat.mobileForkOwner,owner(r))||!row.native||!await info(p.nativeFile))return false
    if((await regular(p.nativeFile,row.native)).size<1)return false;return true
   }catch(e){if(e.code==='MOBILE_FORK_OWNERSHIP'||e instanceof SyntaxError||['ENOENT','ELOOP','ENOTDIR'].includes(e.code))return false;throw e}
  },
  async isPublished(input){return isPublished(recordOf(input))},
  async publish(input,value){
   const r=recordOf(input),bundle=bundleOf(r,value),p=await addresses(r)
   let row=await load(r);await active(r)
   let s=await state(r,row)
   if(row&&!row.sealed&&s.chat&&forkHash(canonical(chatSnapshot(s.chat)))!==row.chatHash)fail()
   if(row?.sealed||r.phase==='completed'){if(!await isPublished(r))fail();return}
   if(!row){
    if(await info(p.nativeDirectory))fail()
    if(r.phase==='completed')fail()
    row={format:FORMAT,version:1,identity:identity(r),cardPath:bundle.chat.cardPath,nativeHash:forkHash(canonical({...bundle.session,header:{...bundle.session.header,delegationDepth:bundle.session.header.delegationDepth??0}})),chatHash:forkHash(canonical(chatSnapshot({...bundle.chat,mobileForkOwner:owner(r)}))),directory:null,marker:null,lock:null,native:null,sealed:false}
    await save(r,row)
   }
   if(!await info(p.nativeDirectory)){
    if(row.directory)fail()
    await mkdir(dirname(p.nativeDirectory),{recursive:true,mode:0o700});await parents(dirname(p.nativeDirectory))
    await mkdir(p.nativeDirectory,{mode:0o700});await sync(dirname(p.nativeDirectory))
    row.directory=stamp(await lstat(p.nativeDirectory))
    row.marker=await create(join(p.nativeDirectory,MARKER),JSON.stringify({format:FORMAT,...identity(r),directory:row.directory}))
    row.lock=await create(join(p.nativeDirectory,LOCK),'');await sync(p.nativeDirectory);await save(r,row)
   }
   await directory(r,row,p);await active(r)
   if(await info(p.nativeFile)){
    let full=null
    try{full=await native(r,p,row.nativeHash,bundle.session)}catch(e){
     if(!row.native||!['MOBILE_FORK_OWNERSHIP','SessionPersistenceCorruptionError'].includes(e.code)&&e.name!=='SyntaxError'&&e.name!=='SessionPersistenceCorruptionError')throw e
    }
    if(full){row.native=full;await save(r,row)}
    else{
     // Only an exact receipted inode in our nonce-owned directory is mutable.
     // Recheck ALL aliases, directory entries and activity before exact unlink.
     if(s.linked||s.indexed)fail()
     const current=await state(r,row);if(current.linked||current.indexed)fail()
     await directory(r,row,p);await active(r);await regular(p.nativeFile,row.native)
     await unlink(p.nativeFile);await sync(p.nativeDirectory);row.native=null;await save(r,row)
    }
   }
   if(!await info(p.nativeFile)){
    await active(r)
    const h=await persistence.create(structuredClone(bundle.session.header),{inheritedEventCount:bundle.session.inheritedEventCount})
    try{
     await h.append(structuredClone(bundle.session.events))
     // Receipt precedes later barriers; restart can repair only this exact inode.
     const proof=await bytes(p.nativeFile);row.native={dev:proof.dev,ino:proof.ino,bytes:proof.bytes,sha256:proof.sha256};await save(r,row)
     await h.flush()
    }finally{await h.close()}
    await directory(r,row,p);row.native=await native(r,p,row.nativeHash,bundle.session);await save(r,row)
   }
   await active(r);s=await state(r,row)
   const chat={...bundle.chat,mobileForkOwner:owner(r)}
   if(s.chat){if(!chatEqual(s.chat,chat))fail()}
   else await writeChat(chat,{source:'mobile-fork.publish',touchUpdatedAt:false})
   s=await state(r,row);if(!s.chat||!chatEqual(s.chat,chat))fail()
   await directory(r,row,p);await active(r)
   if(!s.linked)await updateLinks(current=>{registry(r,current,{chats:[]});return {...current,[r.targets.sessionId]:r.targets.chatId}})
   s=await state(r,row)
   if(!s.indexed)await syncIndex(s.chat)
   if(!await isPublished(r))throw forkError('PUBLICATION_PENDING')
  }
 }
 return Object.freeze(Object.fromEntries(Object.entries(api).map(([name,method])=>[name,(...args)=>{
  const work=()=>method(...args)
  const result=tail.catch(()=>{}).then(work);tail=result;return result
 }])))
}
