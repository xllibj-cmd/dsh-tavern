import { createHash } from 'node:crypto'
import { createMobileHistoryReader } from './mobile-history-reader.js'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const REQUEST_FIELDS = Object.freeze({
 readMobileHistory: ['sessionId','cursor','latest'], searchMobileHistory: ['sessionId','cursor','query'],
 getMobileReadingPosition: ['sessionId'], saveMobileReadingPosition: ['sessionId','index','messageId','offset','revision']
})
export function validateMobileHistoryRequest(method, args) {
 if (!Object.hasOwn(REQUEST_FIELDS, method)) return false
 if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !REQUEST_FIELDS[method].includes(key))) fail('MOBILE_HISTORY_INVALID')
 if (method === 'saveMobileReadingPosition' && typeof args.revision !== 'string') fail('MOBILE_HISTORY_POSITION_VERSION_REQUIRED')
 return true
}

/** The archive's structural indices stay stable within a version; filtering is
 * presentation-only and must never renumber the stored history. No full read. */
export function createMobileHistoryStorage({ links, persistence, store }) {
 async function header(chatId) {
  // readSlice's legacy compatibility path may materialize a whole archive;
  // detect the native format from metadata BEFORE entering that adapter.
  const stamp = await persistence.version(chatId)
  if (typeof stamp !== 'string' || !stamp.startsWith('native:')) fail('MOBILE_HISTORY_MIGRATION_REQUIRED')
  const selected = await persistence.readSlice(chatId, [], ['id', 'sessionId', 'mode'])
  if (!selected?.denseMessages) fail('MOBILE_HISTORY_MIGRATION_REQUIRED')
  if (!['story', 'script'].includes(selected.chat.mode || 'story')) fail('MOBILE_HISTORY_SESSION')
  return selected
 }
 const positionPath = chatId => 'mobile-reading/' + createHash('sha256').update(chatId).digest('hex') + '.json'
 return createMobileHistoryReader({
  resolve: async sessionId => {
   const chatId = (await links())[sessionId]
   if (!chatId) return null
   const selected = await header(chatId)
   return selected.chat.sessionId === sessionId ? { chatId, sessionId } : null
  },
  version: chatId => persistence.version(chatId),
  count: async chatId => (await header(chatId)).messageCount,
  rows: async (chatId, from, limit) => {
   if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(limit) || limit < 0 || limit > 30) fail('MOBILE_HISTORY_INVALID')
   const head = await header(chatId)
   if (from >= head.messageCount || !limit) return []
   const indices = Array.from({ length: Math.min(limit, head.messageCount - from) }, (_, offset) => from + offset)
   const selected = await persistence.readHistoryTextSlice(chatId, indices)
   if (!selected?.denseMessages || selected.chat.sessionId !== head.chat.sessionId) fail('MOBILE_HISTORY_STALE')
   return selected.chat.messages.map(row => ({
    id: row.id, role: row.role, turn: row.turn, hidden: row.hidden === true || row.incomplete === true,
    text: typeof row.sourceText === 'string' ? row.sourceText : typeof row.text === 'string' ? row.text : ''
   }))
  },
  positions: {
   read: chatId => store.readJson(positionPath(chatId)),
   write: (chatId, value) => store.updateJson(positionPath(chatId), () => value)
  }
 })
}
