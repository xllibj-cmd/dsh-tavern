import { installMobileComposerClientModules } from './mobile-composer-client.js'
import { createHash } from 'node:crypto'
import { selectMobileChatWindow, mobileChatWindowNavigation } from './mobile-chat-window.js'

/** Pinned SDK presentation adapter; serve transformed source, never edit SDK files.
 * No RPC, Session mutation, trajectory truncation or identity reassignment.
 * Must be installed ONLY by the Harmony host before UI boot. Installation is
 * the authority: boot globals may not exist when the SDK first renders. */
export function patchMobileChatWindowClient(source) {
 const marker='/* dsh-tavern/mobile-chat-window-v1 */'
 if(source.includes(marker)) return source
 function once(before,after) {
  if(source.split(before).length!==2) throw new Error('MOBILE_CHAT_WINDOW_HOST_DRIFT: '+before)
  source=source.replace(before,after)
 }
 once('const ChatNodeList =',`${marker}\n${selectMobileChatWindow.toString()}\n${mobileChatWindowNavigation.toString()}\n\t\tconst ChatNodeList =`)
 once('const order = useChat((s) => s.order);','const fullOrder = useChat((s) => s.order);')
 once('const nodeStore = useChat((s) => s.nodes);',`const nodeStore = useChat((s) => s.nodes);
            const mobileBridge = globalThis.__DSH_TAVERN_MOBILE_CHAT_WINDOW__;
            const mobileWindow = (0, react.useSyncExternalStore)(
                (0, react.useCallback)(notify => mobileBridge?.subscribe(notify) || (() => {}), [mobileBridge]),
                (0, react.useCallback)(() => mobileBridge?.enabled(sessionId) !== false, [mobileBridge, sessionId]));
            const order = (0, react.useMemo)(() => selectMobileChatWindow(fullOrder, mobileWindow), [fullOrder, mobileWindow]);`)
 once('() => mergeTurnRailItems(turnNavigationItems, turnOutline), [turnNavigationItems, turnOutline]',
  '() => mobileChatWindowNavigation(mergeTurnRailItems(turnNavigationItems, turnOutline), order, mobileWindow), [turnNavigationItems, turnOutline, order, mobileWindow]')
 once('const hasMore = useSession((s) => s.hasMore);','const hasMore = useSession((s) => !mobileWindow && s.hasMore);')
 once('const loadOlderAnchored = () => {','const loadOlderAnchored = () => {\n                if (mobileWindow) return;')
 once('const navigateToTurn = (0, react.useCallback)((item) => {','const navigateToTurn = (0, react.useCallback)((item) => {\n                if (mobileWindow && (item.anchor.kind !== "loaded" || !order.includes(item.anchor.key))) return;')
 once('}, [loadingOlder, loadThrough]);','}, [loadingOlder, loadThrough, mobileWindow, order]);')
 // Keep process folding conservative when the beginning of a turn is clipped.
 once('historyIncomplete: hasMore,','historyIncomplete: hasMore || mobileWindow && fullOrder.length > order.length,')
 return source
}


/** Pinned in-memory SDK registry adapter. Caller owns Harmony-only admission:
 * ctx.inject(['clientModules'], child => child.effect(() =>
 *   installMobileChatWindowClientModules(child.get('clientModules'))))
 * Recompose immutable URLs instead of changing bytes behind an advertised rev.
 * Reapply on graph/HMR changes; restore only a record still owned by this adapter.
 */
export function installMobileChatWindowClientModules(registry) {
 if(!(registry?.table instanceof Map) || ['compose','notifyGraphChanged','onGraphChanged'].some(key=>typeof registry[key]!=='function')) throw new Error('MOBILE_CHAT_WINDOW_REGISTRY_DRIFT')
 const stopComposer=installMobileComposerClientModules(registry)
 const id='@deepseek-ai/dsh-client-ui-chat', owned=new Map()
 function publish() { registry.composed=registry.compose(); registry.notifyGraphChanged() }
 function patch() {
  const record=registry.table.get(id)
  if(!record)return
  const original=record.bundle
  if(!Buffer.isBuffer(original))throw new Error('MOBILE_CHAT_WINDOW_REGISTRY_DRIFT')
  const text=original.toString('utf8'),next=patchMobileChatWindowClient(text)
  if(next===text)return
  const bundle=Buffer.from(next),before={entry:record.entry,bundle:original,sourceMap:record.sourceMap}
  const rev=createHash('sha256').update('mobile-chat-window-v1\0').update(bundle).digest('hex').slice(0,12)
  record.entry={...record.entry,rev};record.bundle=bundle
  // Original mappings no longer describe this transformed source.
  delete record.sourceMap
  owned.set(record,{before,bundle})
  publish()
 }
 patch()
 const stop=registry.onGraphChanged(patch)
 return () => {
  stop();stopComposer();let changed=false
  for(const [record,{before,bundle}] of owned)if(registry.table.get(id)===record && record.bundle===bundle){
   record.entry=before.entry;record.bundle=before.bundle
   if(before.sourceMap===undefined)delete record.sourceMap;else record.sourceMap=before.sourceMap
   changed=true
  }
  if(changed)publish()
 }
}
