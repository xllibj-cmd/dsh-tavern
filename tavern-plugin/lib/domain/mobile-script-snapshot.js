// A pinned text source is session data, not a reference to a live library file.
import { scriptChunkLayout } from './script-chunks.js'

export const MOBILE_SCRIPT_BYTE_LIMIT = 100000
export function layoutMobileScriptSnapshot(snapshot) {
  if (snapshot?.version !== 1 ||
      typeof snapshot.path !== 'string' || snapshot.path.length > 300 ||
      !/^materials\/[^/\\:\u0000-\u001f]+\.(txt|md)$/i.test(snapshot.path) ||
      typeof snapshot.text !== 'string' || snapshot.text.length > MOBILE_SCRIPT_BYTE_LIMIT ||
      !snapshot.text.isWellFormed() || !snapshot.text.trim() ||
      snapshot.text.includes('\0') || Buffer.byteLength(snapshot.text) > MOBILE_SCRIPT_BYTE_LIMIT) return null
  return { path:snapshot.path, title:snapshot.path.split('/').pop(),
    sourceChars:snapshot.text.length, ...scriptChunkLayout(snapshot.text) }
}
