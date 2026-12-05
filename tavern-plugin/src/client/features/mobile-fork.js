// Phone story forks: preview is read-only; only explicit confirmation commits.
// This module deliberately has no navigation, generation, or desktop RPC seam.
function createMobileForkComponent(React, call, storage) {
 const h = React.createElement;
 const prefix = 'dsh-tavern.mobile-fork.v1:';
 const outboxEvent = 'dsh-tavern-mobile-fork-outbox';
 const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
 const terminal = fork => fork?.phase === 'completed' || fork?.phase === 'failed';
 const phases = { received: '已登记', staged: '已暂存', publishing: '发布中', completed: '已完成', failed: '已失败' };
 // A request names the reply the player tapped ({ turn, messageId }): that round
 // is previewed directly and the reply identity travels with the preview.
 const initial = (sessionId, request) => ({ sessionId, turns: null, turn: request ? String(request.turn) : '', preview: null, records: [], results: {},
  busy: false, storageReady: false, notice: '', error: '', opening: '', openError: '', opened: '' });
 const store = () => storage === undefined ? globalThis.localStorage : storage;
 const key = sessionId => prefix + encodeURIComponent(sessionId);
 const validRequest = value => value && Number.isSafeInteger(value.turn) && value.turn > 0 &&
  typeof value.messageId === 'string' && value.messageId.length > 0 && value.messageId.length <= 256;
 function readRecords(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 160) throw Error('请选择有效的剧情会话。');
  const text = store().getItem(key(sessionId));
  if (text === null) return [];
  let records;
  try { records = JSON.parse(text); } catch (_) { throw Error('分支请求记录损坏，请保留数据，不要覆盖。'); }
  const seen = new Set();
  if (!Array.isArray(records) || records.some(record => {
   if (!record || Object.keys(record).sort().join() !== 'requestId,sessionId,ticket' ||
       !uuid.test(record.requestId) || record.sessionId !== sessionId ||
       typeof record.ticket !== 'string' || !record.ticket || record.ticket.length > 160 || seen.has(record.requestId)) return true;
   seen.add(record.requestId); return false;
  })) throw Error('分支请求记录损坏，请保留数据，不要覆盖。');
  return records;
 }
 return function MobileFork(props) {
  const request = validRequest(props.request) ? { turn: props.request.turn, messageId: props.request.messageId } : null;
  const requestKey = request ? request.turn + ':' + request.messageId : '';
  const [state, setState] = React.useState(() => initial(props.sessionId, request));
  const currentProps = React.useRef(props), active = React.useRef(null), notified = React.useRef(new Set()), opening = React.useRef(null), created = React.useRef('');
  currentProps.current = props;
  // Hide the previous session's state during the render before effect cleanup.
  const view = state.sessionId === props.sessionId ? state : initial(props.sessionId, request);
  React.useEffect(() => {
   active.current = null; opening.current = null; created.current = '';
   const next = initial(props.sessionId, request);
   try { next.records = readRecords(props.sessionId); next.storageReady = true; }
   catch (_) { next.error = '分支请求存储不可用或记录损坏；请保留数据，读取持久请求后再操作。'; }
   setState(next);
   return () => { active.current = null; opening.current = null; };
  }, [props.sessionId, requestKey]);
  const amend = change => setState(previous => previous.sessionId === props.sessionId ? { ...previous, ...change } : previous);
  // Another entry (the reply-row dialog) may persist a request for this source
  // while this panel is open. Re-read the outbox only; nothing is queried or recovered.
  React.useEffect(() => {
   function refresh(event) {
    const sessionId = currentProps.current.sessionId;
    if (event.detail?.sessionId !== sessionId || active.current) return;
    try {
     const records = readRecords(sessionId);
     setState(previous => previous.sessionId === sessionId ? { ...previous, records, storageReady: true } : previous);
    } catch (_) { /* The explicit re-read reports a damaged store; keep its warning. */ }
   }
   window.addEventListener(outboxEvent, refresh);
   return () => window.removeEventListener(outboxEvent, refresh);
  }, []);
  async function act(work) {
   if (active.current) return;
   const operation = { sessionId: props.sessionId };
   active.current = operation;
   const current = () => active.current === operation && currentProps.current.sessionId === operation.sessionId;
   const patch = value => {
    if (current()) setState(previous => previous.sessionId === operation.sessionId ? { ...previous, ...value } : previous);
   };
   patch({ busy: true, error: '', notice: '' });
   try { await work({ sessionId: operation.sessionId, current, patch }); }
   catch (err) {
    // Do not echo arbitrary transport/server messages (which can contain data).
    const known = /^MOBILE_FORK_[A-Z_]+$/.test(err?.code || err?.message || '') ? (err.code || err.message) : '';
    const historical = ['MOBILE_FORK_HISTORY_STATE', 'MOBILE_FORK_STATIC_STATE'].includes(known);
    patch({ error: historical ? '该轮缺少可用的历史状态或静态状态校验未通过（' + known + '）。请选择其他已完成轮次。' :
      known === 'MOBILE_FORK_REPLY' ? '所选回复已不是这一轮当前显示的回复（可能已重新生成或回退），没有改到其他轮次。请回到正文重新选择。' :
      known ? '分支操作未完成（' + known + '）。已提交请求请核对原身份；未提交请重新预览。' : '操作未完成或响应丢失。已提交请求只能核对原身份；存储不可用时不会提交。' });
   } finally {
    if (current()) { patch({ busy: false }); active.current = null; }
   }
  }
  function outstanding(records) { return records.some(record => !terminal(view.results[record.requestId])); }
  // `consumed` marks the request just committed from the open preview: only then
  // is that preview spent. Checking another identity leaves a tapped reply previewed.
  async function accept(result, saved, context, consumed = false) {
   if (!context.current()) return;
   if (result === null || result?.fork === null) {
    context.patch({ results: { ...view.results, [saved.requestId]: null }, notice: '原请求尚无服务端记录；保留原身份继续核对，不会重新提交或换新身份。' });
    return;
   }
   const fork = result?.fork;
   if (!fork || fork.requestId !== saved.requestId || !Object.hasOwn(phases, fork.phase)) throw Error('MOBILE_FORK_RESPONSE');
   // Creating never switches games; opening is a separate, explicit step.
   const canOpen = typeof currentProps.current.onOpen === 'function';
   // "Created" is only said about the request this entry committed, never about an older one it checked.
   const own = consumed || saved.requestId === created.current;
   context.patch({ results: { ...view.results, [saved.requestId]: fork }, preview: consumed ? null : view.preview,
    notice: fork.phase === 'completed' ? (canOpen ? (own ? '新对话已创建；仍留在原局。' : '已核对旧请求：它创建的新对话已存在，可在该行打开。') : '到会话库打开新局') : fork.phase === 'failed' ? '原请求已失败；请重新预览，再以新身份确认创建。' : '原请求待确认；核对只读状态，显式恢复才会补完原请求。',
    error: fork.phase === 'failed' ? '分支失败' + (/^MOBILE_FORK_[A-Z_]+$/.test(fork.errorCode || '') ? '（' + fork.errorCode + '）' : '') + '；原局未由此界面修改。' : '' });
   if (fork.phase === 'completed' && !notified.current.has(saved.requestId)) {
    notified.current.add(saved.requestId);
    // Optional completion notification only. No implicit selection or send.
    try { await currentProps.current.onCreated?.(fork); }
    catch (_) { context.patch({ error: '分支已完成，但完成通知失败；请到会话库查看，不要重新提交。' }); }
   }
  }
  function list(keepTurn) { return act(async context => {
   context.patch({ preview: null, turns: null, turn: keepTurn ? view.turn : '' });
   const result = await call('listMobileForkTargets', { sessionId: context.sessionId });
   if (!context.current()) return;
   if (result?.requiresInheritedHistoryReadOnly !== true || !Array.isArray(result.turns) || result.turns.some(row => !Number.isSafeInteger(row.turn) || row.turn < 1) || new Set(result.turns.map(row => row.turn)).size !== result.turns.length) throw Error('MOBILE_FORK_TARGETS');
   const kept = keepTurn && result.turns.some(row => row.turn === Number(view.turn));
   context.patch({ turns: result.turns, turn: kept ? view.turn : (result.turns.length ? String(result.turns[0].turn) : '') });
  }); }
  function preview() { return act(async context => {
   context.patch({ preview: null });
   // The tapped reply is bound only while this panel shows that reply. Once the
   // player moves on to the turn picker, the choice is the turn alone.
   const bound = request !== null && view.turns === null;
   const turn = Number(bound ? request.turn : view.turn);
   if (!bound && !view.turns?.some(row => row.turn === turn)) throw Error('MOBILE_FORK_TURN');
   const result = await call('prepareMobileFork', bound ?
    { sessionId: context.sessionId, turn, messageId: request.messageId } : { sessionId: context.sessionId, turn });
   if (!context.current()) return;
   if (typeof result?.ticket !== 'string' || !result.ticket || result.ticket.length > 160 || result.target?.sessionId !== context.sessionId ||
       result.summary?.turn !== turn || result.summary.requiresInheritedHistoryReadOnly !== true ||
       !Number.isSafeInteger(result.summary.messageCount) || result.summary.messageCount < 0 || typeof result.summary.title !== 'string' ||
       ((result.summary.scriptCursor !== undefined || result.summary.scriptTotal !== undefined) &&
        (!Number.isSafeInteger(result.summary.scriptCursor) || result.summary.scriptCursor < 0 ||
         !Number.isSafeInteger(result.summary.scriptTotal) || result.summary.scriptTotal < 1 || result.summary.scriptCursor > result.summary.scriptTotal))) throw Error('MOBILE_FORK_PREVIEW');
   context.patch({ preview: { ticket: result.ticket, summary: result.summary } });
  }); }
  // Tapping a reply previews it; no request exists until an explicit confirm.
  React.useEffect(() => { if (request) void preview(); }, [props.sessionId, requestKey]);
  function commit() { return act(async context => {
   if (!view.preview || !view.storageReady) return;
   const records = readRecords(context.sessionId);
   context.patch({ records });
   if (outstanding(records)) throw Error('MOBILE_FORK_PENDING');
   // The shared helper: a page that is not a secure context has no crypto.randomUUID.
   const requestId = tavernRequestId();
   if (!uuid.test(requestId) || records.some(record => record.requestId === requestId)) throw Error('MOBILE_FORK_IDENTITY');
   const saved = { requestId, sessionId: context.sessionId, ticket: view.preview.ticket };
   created.current = requestId;
   const next = [...records, saved], encoded = JSON.stringify(next);
   // No await between reading and appending; never remove terminal identities.
   // Only this session's dedicated key is touched; no localStorage enumeration.
   store().setItem(key(context.sessionId), encoded);
   context.patch({ records: next, preview: null });
   if (store().getItem(key(context.sessionId)) !== encoded) throw Error('MOBILE_FORK_STORAGE');
   // Entries already open for this source (the settings panel) re-read the outbox. Read-only.
   window.dispatchEvent(new CustomEvent(outboxEvent, { detail: { sessionId: context.sessionId } }));
   await accept(await call('commitMobileFork', { sessionId: context.sessionId, request: saved }), saved, context, true);
  }); }
  function lookup(record, recover = false) { return act(async context => {
   // Identity always comes from the durable outbox, never from a new preview.
   const records = readRecords(context.sessionId), saved = records.find(row => row.requestId === record.requestId);
   context.patch({ records, storageReady: true });
   if (!saved) throw Error('MOBILE_FORK_IDENTITY');
   await accept(await call(recover ? 'recoverMobileFork' : 'queryMobileFork', { sessionId: context.sessionId, requestId: saved.requestId }), saved, context);
  }); }
  async function openNew(record) {
   const fork = view.results[record.requestId];
   // Only a completion receipt offers opening, and opening never creates anything.
   if (!fork || fork.phase !== 'completed' || typeof fork.sessionId !== 'string' || !fork.sessionId ||
       typeof currentProps.current.onOpen !== 'function' || opening.current) return;
   const operation = { sessionId: props.sessionId };
   opening.current = operation;
   amend({ opening: record.requestId, openError: '' });
   try { await currentProps.current.onOpen(fork); }
   catch (_) {
    // The receipt stays; the only retry offered is opening again.
    if (opening.current === operation) opening.current = null
    if (currentProps.current.sessionId === operation.sessionId)
     amend({ opening: '', openError: '新对话已创建，但没能打开。可重试打开，不会重新创建；也可以稍后到会话库打开。' });
    return;
   }
   if (opening.current !== operation || currentProps.current.sessionId !== operation.sessionId) return;
   opening.current = null;
   amend({ opening: '', opened: record.requestId });
   // The new conversation is showing; a sheet about the old one has nothing left to do.
   currentProps.current.onOpened?.();
  }
  const pending = outstanding(view.records);
  const button = (label, onClick, disabled = false) => h('button', { type: 'button', className: 'dsh-tavern-btn', disabled: view.busy || disabled, onClick }, label);
  // Message entry until the player falls back to the picker: the tapped round stands alone.
  const tapped = request !== null && view.turns === null;
  return h('section', { role: 'region', 'aria-label': '手机剧情分支', style: { padding: '8px 12px', overflowWrap: 'anywhere' } },
   h('h3', null, tapped ? '从这一轮创建分支' : '剧情分支'),
   h('p', null, tapped ? '创建后仍留在原局，由你决定是否打开新对话。' : '分支前历史只读；不改原局；不自动请求模型。完成后由你到会话库打开新局。'),
   tapped ? h('p', { 'data-fork-turn': request.turn }, '第' + request.turn + '轮') : null,
   // Say why choosing and confirming are greyed out, and what unblocks them.
   pending ? h('p', { 'data-fork-pending': '' }, '有尚待核对的分支请求。先点「核对原请求」，核对后才可选择或确认；不会换新身份绕过。') : null,
   tapped ? button('选择其他轮次', () => list(true), !props.sessionId || pending) : button('选择分支轮次', () => list(), !props.sessionId || pending),
   button('读取持久请求', () => act(async context => { const records = readRecords(context.sessionId); context.patch({ records, storageReady: true }); })),
   view.turns ? h(React.Fragment, null,
    view.turns.length ? h('label', null, '分支轮次', h('select', { 'aria-label': '分支轮次', value: view.turn, disabled: view.busy || pending,
     onChange: event => setState(previous => ({ ...previous, turn: event.target.value, preview: null, error: '', notice: '' })) },
    view.turns.map(row => h('option', { key: row.turn, value: String(row.turn) }, '第' + row.turn + '轮' + (Number.isSafeInteger(row.messageCount) ? ' · ' + row.messageCount + '条消息' : ''))))) : h('p', null, '暂无可分支的已完成轮次。'),
    button('预览分支', preview, !view.turn || pending)) : null,
   view.preview ? h('div', { role: 'region', 'aria-label': '分支预览' },
    h('p', null, '第' + view.preview.summary.turn + '轮 · ' + view.preview.summary.messageCount + '条消息'),
    view.preview.summary.scriptCursor !== undefined ? h('p', null,
      view.preview.summary.scriptCursor >= view.preview.summary.scriptTotal ? '分支中的剧本已结束' :
        '分支将从剧本第 ' + (view.preview.summary.scriptCursor + 1) + ' / ' + view.preview.summary.scriptTotal + ' 块继续') : null,
    h('p', null, view.preview.summary.title || '未命名对话'),
    h('p', null, '分支前历史只读；不改原局；不自动请求。确认后仅创建新局，不自动切换或发送。'),
    button('确认创建分支', commit, pending || !view.storageReady)) : null,
   view.records.length ? h('div', { role: 'region', 'aria-label': '持久分支请求' },
    h('p', null, '保留全部请求身份。响应丢失只能核对原请求；不会自动重发。'),
    view.records.map(record => h('div', { key: record.requestId, 'data-fork-request': record.requestId },
     h('p', null, record.requestId + ' · ' + (phases[view.results[record.requestId]?.phase] || '待核对')),
     button('核对原请求', () => lookup(record)),
     button('显式恢复原请求', () => lookup(record, true), terminal(view.results[record.requestId])),
     view.results[record.requestId]?.phase === 'completed' && view.results[record.requestId].sessionId && typeof props.onOpen === 'function' ?
      button(view.openError ? '重试打开新对话' : '打开新对话', () => openNew(record), view.opening === record.requestId || view.opened === record.requestId) : null,
     view.opened === record.requestId ? h('span', { role: 'status' }, '已打开新对话。') : null))) : null,
   view.busy ? h('p', { role: 'status' }, '处理中…') : null,
   view.notice ? h('p', { role: 'status' }, view.notice) : null,
   view.error ? h('p', { role: 'alert' }, view.error) : null,
   view.openError ? h('p', { role: 'alert' }, view.openError) : null);
 };
}

// The message entry runs in its own <dialog> with its own React root under the
// page, never in a seat of the windowed reply list: a reply scrolling out of
// the window cannot drop an open preview, a receipt or a pending confirm. One
// flow is open at a time; closing leaves every durable request where it was.
function createMobileForkHost(React, Component, openSession) {
 const h = React.createElement;
 const createRoot = require('react-dom/client').createRoot;
 let active = null;
 class Boundary extends React.Component {
  constructor(props) { super(props); this.state = { failed: false }; }
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
 }
 function close() { if (active) active.close(); }
 function open(input) {
  if (typeof document === 'undefined') return null;
  if (!input || typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId.length > 160 ||
      !Number.isSafeInteger(input.turn) || input.turn < 1 || typeof input.messageId !== 'string' || !input.messageId || input.messageId.length > 256)
   throw Error('请从正文下方的分支按钮选择要分支的回复。');
  // The dialog is modal, so a further request can only arrive programmatically.
  if (active) return active;
  const container = document.createElement('div');
  container.className = 'dsh-tavern-mobile-fork-host';
  const root = createRoot(container);
  const handle = { close() {
   if (active !== handle) return;
   active = null;
   root.unmount(); container.remove();
  } };
  active = handle;
  function Dialog() {
   const ref = React.useRef(null);
   React.useLayoutEffect(function () {
    const dialog = ref.current;
    if (typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal();
    // Closing through the element returns focus to the button that opened it.
    return function () { if (dialog.open) dialog.close(); };
   }, []);
   return h('dialog', { ref, className: 'dsh-tavern-prompt dsh-tavern-mobile-fork-dialog', 'aria-label': '从这一轮创建分支',
    onCancel: function (event) { event.preventDefault(); handle.close(); },
    // Only a press outside the sheet closes; the backdrop targets the dialog too.
    onClick: function (event) {
     const box = event.currentTarget.getBoundingClientRect();
     if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) handle.close();
    } },
    h('div', { className: 'dsh-tavern-prompt-panel' },
     h(Boundary, { fallback: h('p', { role: 'alert' }, '分支界面出错了；已提交的请求可在「本局设置 → 剧情分支」核对。') },
      h(Component, { sessionId: input.sessionId, request: { turn: input.turn, messageId: input.messageId },
       ...(typeof openSession === 'function' ? { onOpen: fork => openSession(fork), onOpened: handle.close } : {}) })),
     h('div', { className: 'dsh-tavern-prompt-actions' },
      h('button', { type: 'button', className: 'dsh-tavern-btn', onClick: handle.close }, '关闭'))));
  }
  document.body.append(container);
  root.render(h(Dialog));
  return handle;
 }
 return Object.freeze({ open, close, isOpen: () => active !== null });
}

// Reply-row buttons reach the dialog through this seam, so the action itself
// holds no state and never touches the desktop fork route.
const tavernMobileForkEntry = (function () {
 let host = null;
 return Object.freeze({
  bind: function (next) {
   host = next;
   return function () { if (host === next) host = null; };
  },
  request: function (input) {
   if (!host) return Promise.reject(new Error('分支界面尚未就绪，请刷新页面后重试'));
   return Promise.resolve().then(function () { host.open(input); });
  }
 });
})();
