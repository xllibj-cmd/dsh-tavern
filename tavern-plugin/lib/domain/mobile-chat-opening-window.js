const fail=code=>{throw Object.assign(new Error(code),{code})}

/** Ordinary mobile play is tail-only. Never call a legacy compatibility reader,
 * never extend to historyFrom, never migrate, and never return a full Chat as a
 * fallback. The caller projects this detached window with projectOpeningWindow;
 * all message ids/turns remain absolute via its existing from + index adapter. */
export function createMobileChatOpeningWindow({links,persistence}) {
 return async function readMobileChatOpeningWindow(sessionId) {
  const chatId=(await links())[sessionId]
  if(!chatId)return null
  const stamp=await persistence.version(chatId)
  if(typeof stamp!=='string'||!stamp.startsWith('native:'))fail('MOBILE_HISTORY_MIGRATION_REQUIRED')
  const window=await persistence.readWindow(chatId,{limit:40})
  if(!window||window.chat?.sessionId!==sessionId)fail('MOBILE_CHAT_WINDOW_SESSION')
  if(!['story','script'].includes(window.chat.mode||'story') || window.chat.backgroundConfigVersion!==1 || window.chat.conversationFeaturesVersion!==1)fail('MOBILE_CHAT_WINDOW_UNSUPPORTED')
  if(!Array.isArray(window.chat.messages)||window.chat.messages.length>40 || !Number.isSafeInteger(window.from)||window.from<0 || window.chat.messages.some(row=>row.role==='assistant'&&!Number.isSafeInteger(row.turn)))fail('MOBILE_CHAT_WINDOW_INVALID')
  if(await persistence.version(chatId)!==stamp)fail('MOBILE_HISTORY_STALE')
  return window
 }
}
