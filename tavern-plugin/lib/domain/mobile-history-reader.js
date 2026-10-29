import { randomUUID, createHash } from 'node:crypto'

const CAP = 32 * 1024
const fail = code => { throw Object.assign(new Error(code), { code }) }
const integer = value => Number.isSafeInteger(value) && value >= 0
const body = row => typeof row?.sourceText === 'string' ? row.sourceText : typeof row?.text === 'string' ? row.text : ''
const identity = row => typeof row?.id === 'string' && row.id ? row.id : createHash('sha256').update(JSON.stringify([row?.role, row?.turn, body(row)])).digest('hex')
function prefix(text, offset, bytes) {
 let low=0, high=text.length-offset
 while(low<high) {
  const mid=Math.ceil((low+high)/2)
  if(Buffer.byteLength(text.slice(offset,offset+mid),'utf8')<=bytes)low=mid;else high=mid-1
 }
 let end=offset+low
 if(end<text.length && end>offset && /[\uD800-\uDBFF]/.test(text[end-1]))end--
 return text.slice(offset,end)
}

/** Read-only, bounded domain seam. Adapters must select only current visible
 * user/assistant prose; never native logs, old swipes or execution queues.
 * Ephemeral opaque cursors deliberately expire on process restart. */
export function createMobileHistoryReader({resolve,version,count,rows,positions}) {
 const cursors=new Map()
 async function owner(sessionId) {
  if(typeof sessionId!=='string'||!sessionId||sessionId.length>160)fail('MOBILE_HISTORY_INVALID')
  const chat=await resolve(sessionId)
  if(!chat?.chatId||chat.sessionId!==sessionId)fail('MOBILE_HISTORY_SESSION')
  const stamp=await version(chat.chatId)
  if(stamp===undefined||stamp===null)fail('MOBILE_HISTORY_SESSION')
  return {...chat,stamp}
 }
 function remember(value) {
  const token=randomUUID();cursors.set(token,{...value,expires:Date.now()+15*60*1000})
  while(cursors.size>1024)cursors.delete(cursors.keys().next().value)
  return token
 }
 function resume(cursor,chat,kind,query) {
  if(cursor===undefined||cursor===null)return {index:0,offset:0}
  const value=cursors.get(cursor)
  if(!value||value.expires<Date.now()||value.kind!==kind||value.chatId!==chat.chatId||value.sessionId!==chat.sessionId||value.query!==query)fail('MOBILE_HISTORY_CURSOR')
  if(value.stamp!==chat.stamp)fail('MOBILE_HISTORY_STALE')
  return value
 }
 async function check(chat) {
  const current=await resolve(chat.sessionId)
  if(current?.chatId!==chat.chatId||current?.sessionId!==chat.sessionId||await version(chat.chatId)!==chat.stamp)fail('MOBILE_HISTORY_STALE')
 }
 async function total(chat) {const value=await count(chat.chatId);if(!integer(value))fail('MOBILE_HISTORY_STORAGE');return value}
 function visible(row) {return row && ['user','assistant'].includes(row.role) && row.hidden!==true}
 return Object.freeze({
  async page({sessionId,cursor,latest=false}) {
   const chat=await owner(sessionId), start=resume(cursor,chat,'page'), length=await total(chat)
   if(typeof latest!=='boolean'||latest&&cursor)fail('MOBILE_HISTORY_INVALID')
   if(latest && length){
    const from=Math.max(0,length-30),tail=await rows(chat.chatId,from,Math.min(30,length))
    const last=tail.findLastIndex(visible)
    start.index=last>=0?from+last:from
   }
   let index=start.index, offset=start.offset, budget=CAP-1024
   const result=[]
   const selected=await rows(chat.chatId,index,Math.min(30,length-index))
   if(index<length&&!selected.length)fail('MOBILE_HISTORY_STORAGE')
   for(const row of selected) {
    if(!visible(row)){index++;offset=0;continue}
    const text=body(row), messageId=identity(row)
    if(messageId.length>512)fail('MOBILE_HISTORY_STORAGE')
    const available=Math.max(0,budget-1024)
    // Account for JSON escaping as well as UTF-8 bytes; responses contain chunks,
    // not cropped messages, so arbitrarily long prose remains readable.
    let chunk=prefix(text,offset,available)
    while(chunk.length && Buffer.byteLength(JSON.stringify(chunk),'utf8')>available)chunk=prefix(chunk,0,Math.floor(Buffer.byteLength(chunk,'utf8')/2))
    if(!chunk && offset<text.length)break
    const entry={index,messageId,role:row.role,turn:Number(row.turn)||0,offset,text:chunk,complete:offset+chunk.length===text.length}
    const bytes=Buffer.byteLength(JSON.stringify(entry),'utf8')
    if(bytes>budget)break
    result.push(entry);budget-=bytes
    offset+=chunk.length
    if(offset<text.length)break
    index++;offset=0
   }
   await check(chat)
   return {sessionId,chatId:chat.chatId,revision:chat.stamp,rows:result,previous:start.index>0||start.offset>0?remember({...chat,kind:'page',index:start.offset>0?start.index:Math.max(0,start.index-30),offset:0}):null,next:index<length?remember({...chat,kind:'page',index,offset}):null}
  },
  async search({sessionId,query,cursor}) {
   if(typeof query!=='string'||!query.trim()||[...query].length>100)fail('MOBILE_HISTORY_QUERY')
   const needle=query.normalize('NFC').toLocaleLowerCase('en-US'),chat=await owner(sessionId)
   let {index}=resume(cursor,chat,'search',needle)
   const length=await total(chat),matches=[]
   let scanned=0
   while(index<length && scanned<120 && matches.length<20) {
    const selected=await rows(chat.chatId,index,Math.min(30,length-index,120-scanned))
    if(!selected.length)fail('MOBILE_HISTORY_STORAGE')
    for(const row of selected) {
     if(visible(row) && body(row).normalize('NFC').toLocaleLowerCase('en-US').includes(needle)) {
      matches.push({index,messageId:identity(row),turn:Number(row.turn)||0,role:row.role,text:prefix(body(row),0,512),cursor:remember({...chat,kind:'page',index,offset:0})})
     }
     index++;scanned++
     if(matches.length===20)break
    }
   }
   await check(chat)
   return {sessionId,chatId:chat.chatId,revision:chat.stamp,matches,next:index<length?remember({...chat,kind:'search',query:needle,index,offset:0}):null}
  },
  async savePosition({sessionId,index,messageId,offset,revision}) {
   if(!integer(index)||!integer(offset)||typeof messageId!=='string'||messageId.length>512)fail('MOBILE_HISTORY_POSITION')
   const chat=await owner(sessionId)
   if(revision!==undefined && revision!==chat.stamp)fail('MOBILE_HISTORY_STALE')
   const [row]=await rows(chat.chatId,index,1)
   if(!visible(row)||identity(row)!==messageId||offset>body(row).length)fail('MOBILE_HISTORY_POSITION')
   if(offset>0&&offset<body(row).length&&/[\uD800-\uDBFF]/.test(body(row)[offset-1]))fail('MOBILE_HISTORY_POSITION')
   await check(chat)
   await positions.write(chat.chatId,{index,messageId,offset,bodyDigest:createHash('sha256').update(body(row)).digest('hex')})
   return {saved:true}
  },
  async position({sessionId}) {
   const chat=await owner(sessionId), saved=await positions.read(chat.chatId)
   if(!saved)return null
   if(!integer(saved.index)||!integer(saved.offset)||typeof saved.messageId!=='string')fail('MOBILE_HISTORY_POSITION')
   const [row]=await rows(chat.chatId,saved.index,1)
   await check(chat)
   if(visible(row)&&identity(row)===saved.messageId&&(!saved.bodyDigest||saved.bodyDigest===createHash('sha256').update(body(row)).digest('hex'))) {
    const offset=Math.min(saved.offset,body(row).length)
    return {...saved,offset,status:'found',cursor:remember({...chat,kind:'page',index:saved.index,offset})}
   }
   const length=await total(chat),index=Math.max(0,Math.min(saved.index,length-1))
   await check(chat)
   return {index,status:'missing',cursor:remember({...chat,kind:'page',index,offset:0})}
  }
 })
}
