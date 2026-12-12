import { installMobileComposerClientModules } from './mobile-composer-client.js'
import { createHash } from 'node:crypto'
import { selectMobileChatWindow, mobileChatWindowNavigation } from './mobile-chat-window.js'

// One controller per mounted ChatView. No persistence or model side effects.
export function createMobileReadingIntent(sessionId) {
 let revision = 0, activeThrough = 0, candidate = null
 return {
  userScroll(now, towardHistory) {
   activeThrough = now + 550
   if (towardHistory) revision++
  },
  userScrolling(now) { return now <= activeThrough && activeThrough !== 0 },
  begin(detail) {
   if (detail?.sessionId === sessionId && Number.isSafeInteger(detail.token)) candidate = { token: detail.token, revision }
  },
  accepted(detail) {
   if (!candidate || detail?.sessionId !== sessionId || detail.token !== candidate.token || !detail.requestId) return false
   const follow = candidate.revision === revision
   candidate = null
   return follow
  }
 }
}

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
 once('const ChatNodeList =',`${marker}\n${selectMobileChatWindow.toString()}\n${mobileChatWindowNavigation.toString()}\n${createMobileReadingIntent.toString()}\n\t\tconst ChatNodeList =`)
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
 // Keep the SDK's own anchored message window and bottom control. Only an
 // authenticated foreground acceptance (not its optimistic bubble) resumes follow.
 once('if (appendedUser || appendedSteering || appendedSubmission || tipMoved && atBottomRef.current)', 'if (tipMoved && atBottomRef.current)')
 once('const appendedUser = lastKey !== lastKeyRef.current && lastNode?.kind === "user";', '')
 once('const appendedSteering = lastSteeringId !== null && lastSteeringId !== lastSteeringIdRef.current;', '')
 once('const appendedSubmission = lastSubmissionId !== null && lastSubmissionId !== lastSubmissionIdRef.current;', '')
 once('const columnRef = (0, react.useRef)(null);', `const columnRef = (0, react.useRef)(null);
            const readIntent = (0, react.useMemo)(() => createMobileReadingIntent(sessionId), [sessionId]);`)
 once('scrollTop: scrollport.scrollTop','scrollTop: scrollport.scrollTop, anchorTurn: Number(row.dataset.chatTurn)')
 once('el.scrollTop = saved.scrollTop;\n\t\t\t\t\t\tconst row = anchorElement(local, saved.anchorKey);',
      `const row = phoneReadingAnchor(local, saved);
                        if (row === null) { toBottom(el); }
                        else { el.scrollTop = saved.scrollTop; }`)
 once('function openFailureMessage(error, fallback) {', `function phoneReadingAnchor(list, saved) {
            const exact = anchorElement(list, saved.anchorKey);
            if (exact) return exact;
            const rows = list.querySelectorAll("[data-chat-anchor-key][data-chat-turn]:not([hidden])");
            if (!Number.isSafeInteger(saved.anchorTurn)) return null;
            return Array.from(rows).reduce((nearest, row) => {
                const distance = Math.abs(Number(row.dataset.chatTurn) - saved.anchorTurn);
                return Number.isFinite(distance) && (!nearest || distance < nearest.distance) ? { row, distance } : nearest;
            }, null)?.row ?? null;
        }
        function openFailureMessage(error, fallback) {`)
 once('const floor = Math.max(0, el.scrollHeight - el.clientHeight);\n\t\t\t\tconst movedByReader', `if (!readIntent.userScrolling(performance.now())) return;
                const floor = Math.max(0, el.scrollHeight - el.clientHeight);
                const movedByReader`)
 once('const onScroll = () => {\n\t\t\t\t\tscrollSamplePendingRef.current = true;', `let touchY = null, draggingScroll = false;
                const wheel = event => {
                    if (event.ctrlKey || event.deltaY === 0 || event.target.closest?.("[data-input-scroll]")) return;
                    readIntent.userScroll(performance.now(), event.deltaY < 0);
                };
                const touchstart = event => { touchY = event.touches.length === 1 ? event.touches[0].clientY : null; };
                const touchmove = event => {
                    if (touchY === null || event.touches.length !== 1 || event.target.closest?.("[data-composer-seat]")) return;
                    const y = event.touches[0].clientY;
                    if (Math.abs(y - touchY) < 3) return;
                    readIntent.userScroll(performance.now(), y > touchY);
                    touchY = y;
                };
                const pointerdown = event => {
                    if (event.pointerType === "touch") return;
                    const onTrack = event.target === el || (el.clientWidth > 0 && event.clientX >= el.getBoundingClientRect().left + el.clientWidth);
                    if (!onTrack) return;
                    draggingScroll = true;
                    readIntent.userScroll(performance.now(), true);
                };
                const pointerend = () => { draggingScroll = false; };
                const keydown = event => {
                    const target = event.target;
                    if (target !== el && target !== local && (!el.contains?.(target) || target?.closest?.('input, textarea, select, [contenteditable="true"]'))) return;
                    if (["ArrowUp","PageUp","Home","ArrowDown","PageDown","End"," "].includes(event.key))
                        readIntent.userScroll(performance.now(), ["ArrowUp","PageUp","Home"].includes(event.key) || event.key === " " && event.shiftKey);
                };
                const begin = event => readIntent.begin(event.detail);
                const accepted = event => { if (readIntent.accepted(event.detail)) toBottom(el); };
                el.addEventListener("wheel", wheel, { passive: true });
                el.addEventListener("touchstart", touchstart, { passive: true });
                el.addEventListener("touchmove", touchmove, { passive: true });
                el.addEventListener("pointerdown", pointerdown, { passive: true });
                window.addEventListener("pointerup", pointerend, { passive: true });
                window.addEventListener("pointercancel", pointerend, { passive: true });
                el.addEventListener("keydown", keydown);
                window.addEventListener("dsh-tavern-composer-begin", begin);
                window.addEventListener("dsh-tavern-composer-accepted", accepted);
                const onScroll = () => {
                    if (draggingScroll) readIntent.userScroll(performance.now(), false);
                    if (!readIntent.userScrolling(performance.now())) return;
                    scrollSamplePendingRef.current = true;`)
 once('el.removeEventListener("scroll", onScroll);', `el.removeEventListener("scroll", onScroll);
                    el.removeEventListener("wheel", wheel);
                    el.removeEventListener("touchstart", touchstart);
                    el.removeEventListener("touchmove", touchmove);
                    el.removeEventListener("pointerdown", pointerdown);
                    window.removeEventListener("pointerup", pointerend);
                    window.removeEventListener("pointercancel", pointerend);
                    el.removeEventListener("keydown", keydown);
                    window.removeEventListener("dsh-tavern-composer-begin", begin);
                    window.removeEventListener("dsh-tavern-composer-accepted", accepted);`)
 once('scrollSamplePendingRef.current = false;\n\t\t\t\t};\n\t\t\t}, []);\n\t\t\tconst followRef',
      'scrollSamplePendingRef.current = false;\n\t\t\t\t};\n\t\t\t}, [readIntent]);\n\t\t\tconst followRef')
 once('const observer = new ResizeObserver(() => {\n\t\t\t\t\tfollowRef.current?.();\n\t\t\t\t\tactiveTurnRef.current?.();\n\t\t\t\t});', `const el = scrollerOf(local);
                let frame = 0;
                const reflow = () => {
                    if (frame) return;
                    frame = requestAnimationFrame(() => {
                        frame = 0;
                        if (scrollSamplePendingRef.current || readIntent.userScrolling(performance.now())) return;
                        if (atBottomRef.current) followRef.current?.();
                        else {
                            const saved = chatScroll.read();
                            if (!saved) return;
                            const row = phoneReadingAnchor(local, saved);
                            if (row) {
                                el.scrollTop += flowTop(row, el) - saved.anchorTop;
                                observedTopRef.current = el.scrollTop;
                            } else if (listRef.current?.querySelector("[data-chat-anchor-key]")) toBottom(el);
                        }
                        activeTurnRef.current?.();
                    });
                };
                const observer = new ResizeObserver(reflow);
                observer.observe(el);
                window.visualViewport?.addEventListener("resize", reflow);
                window.addEventListener("pageshow", reflow);
                document.addEventListener("visibilitychange", reflow);`)
 once('observer.disconnect();\n\t\t\t\t};\n\t\t\t}, []);\n\t\t\t(0, react.useEffect)(() => {\n\t\t\t\tif (!loadingOlder)', `observer.disconnect();
                    window.visualViewport?.removeEventListener("resize", reflow);
                    window.removeEventListener("pageshow", reflow);
                    document.removeEventListener("visibilitychange", reflow);
                    if (frame) cancelAnimationFrame(frame);
                };
            }, [readIntent, chatScroll]);
            (0, react.useEffect)(() => {
                if (!loadingOlder)`)
 // The host never offers the SDK's own branch: it forks straight into the live
 // store, before any durable publication. Tavern's action in the
 // assistant-actions slot carries the durable preview/commit flow instead.
 once('onBranch: () => {\n\t\t\t\t\t\tforkAt(closing.finalNode.seq);\n\t\t\t\t\t},', 'onBranch: void 0,')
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
