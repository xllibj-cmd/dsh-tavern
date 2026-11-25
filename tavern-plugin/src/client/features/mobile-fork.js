// Phone story forks: preview is read-only; only explicit confirmation commits.
// This module deliberately has no navigation, generation, or desktop RPC seam.
function createMobileForkComponent(React, call, storage) {
 const h = React.createElement;
 const prefix = 'dsh-tavern.mobile-fork.v1:';
 const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
 const terminal = fork => fork?.phase === 'completed' || fork?.phase === 'failed';
 const phases = { received: '已登记', staged: '已暂存', publishing: '发布中', completed: '已完成', failed: '已失败' };
 const initial = sessionId => ({ sessionId, turns: null, turn: '', preview: null, records: [], results: {}, busy: false, storageReady: false, notice: '', error: '' });
 const store = () => storage === undefined ? globalThis.localStorage : storage;
 const key = sessionId => prefix + encodeURIComponent(sessionId);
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
  const [state, setState] = React.useState(() => initial(props.sessionId));
  const currentProps = React.useRef(props), active = React.useRef(null), notified = React.useRef(new Set());
  currentProps.current = props;
  // Hide the previous session's state during the render before effect cleanup.
  const view = state.sessionId === props.sessionId ? state : initial(props.sessionId);
  React.useEffect(() => {
   active.current = null;
   const next = initial(props.sessionId);
   try { next.records = readRecords(props.sessionId); next.storageReady = true; }
   catch (_) { next.error = '分支请求存储不可用或记录损坏；请保留数据，读取持久请求后再操作。'; }
   setState(next);
   return () => { active.current = null; };
  }, [props.sessionId]);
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
      known ? '分支操作未完成（' + known + '）。已提交请求请核对原身份；未提交请重新预览。' : '操作未完成或响应丢失。已提交请求只能核对原身份；存储不可用时不会提交。' });
   } finally {
    if (current()) { patch({ busy: false }); active.current = null; }
   }
  }
  function outstanding(records) { return records.some(record => !terminal(view.results[record.requestId])); }
  async function accept(result, request, context) {
   if (!context.current()) return;
   if (result === null || result?.fork === null) {
    context.patch({ results: { ...view.results, [request.requestId]: null }, notice: '原请求尚无服务端记录；保留原身份继续核对，不会重新提交或换新身份。' });
    return;
   }
   const fork = result?.fork;
   if (!fork || fork.requestId !== request.requestId || !Object.hasOwn(phases, fork.phase)) throw Error('MOBILE_FORK_RESPONSE');
   context.patch({ results: { ...view.results, [request.requestId]: fork }, preview: null,
    notice: fork.phase === 'completed' ? '到会话库打开新局' : fork.phase === 'failed' ? '原请求已失败；请重新预览，再以新身份确认创建。' : '原请求待确认；核对只读状态，显式恢复才会补完原请求。',
    error: fork.phase === 'failed' ? '分支失败' + (/^MOBILE_FORK_[A-Z_]+$/.test(fork.errorCode || '') ? '（' + fork.errorCode + '）' : '') + '；原局未由此界面修改。' : '' });
   if (fork.phase === 'completed' && !notified.current.has(request.requestId)) {
    notified.current.add(request.requestId);
    // Optional completion notification only. No implicit selection or send.
    try { await currentProps.current.onCreated?.(fork); }
    catch (_) { context.patch({ error: '分支已完成，但完成通知失败；请到会话库查看，不要重新提交。' }); }
   }
  }
  function list() { return act(async context => {
   context.patch({ preview: null, turns: null, turn: '' });
   const result = await call('listMobileForkTargets', { sessionId: context.sessionId });
   if (!context.current()) return;
   if (result?.requiresInheritedHistoryReadOnly !== true || !Array.isArray(result.turns) || result.turns.some(row => !Number.isSafeInteger(row.turn) || row.turn < 1) || new Set(result.turns.map(row => row.turn)).size !== result.turns.length) throw Error('MOBILE_FORK_TARGETS');
   context.patch({ turns: result.turns, turn: result.turns.length ? String(result.turns[0].turn) : '' });
  }); }
  function preview() { return act(async context => {
   context.patch({ preview: null });
   const turn = Number(view.turn);
   if (!view.turns?.some(row => row.turn === turn)) throw Error('MOBILE_FORK_TURN');
   const result = await call('prepareMobileFork', { sessionId: context.sessionId, turn });
   if (!context.current()) return;
   if (typeof result?.ticket !== 'string' || !result.ticket || result.ticket.length > 160 || result.target?.sessionId !== context.sessionId ||
       result.summary?.turn !== turn || result.summary.requiresInheritedHistoryReadOnly !== true ||
       !Number.isSafeInteger(result.summary.messageCount) || result.summary.messageCount < 0 || typeof result.summary.title !== 'string' ||
       ((result.summary.scriptCursor !== undefined || result.summary.scriptTotal !== undefined) &&
        (!Number.isSafeInteger(result.summary.scriptCursor) || result.summary.scriptCursor < 0 ||
         !Number.isSafeInteger(result.summary.scriptTotal) || result.summary.scriptTotal < 1 || result.summary.scriptCursor > result.summary.scriptTotal))) throw Error('MOBILE_FORK_PREVIEW');
   context.patch({ preview: { ticket: result.ticket, summary: result.summary } });
  }); }
  function commit() { return act(async context => {
   if (!view.preview || !view.storageReady) return;
   const records = readRecords(context.sessionId);
   context.patch({ records });
   if (outstanding(records)) throw Error('MOBILE_FORK_PENDING');
   const requestId = globalThis.crypto.randomUUID();
   if (!uuid.test(requestId) || records.some(record => record.requestId === requestId)) throw Error('MOBILE_FORK_IDENTITY');
   const request = { requestId, sessionId: context.sessionId, ticket: view.preview.ticket };
   const next = [...records, request], encoded = JSON.stringify(next);
   // No await between reading and appending; never remove terminal identities.
   // Only this session's dedicated key is touched; no localStorage enumeration.
   store().setItem(key(context.sessionId), encoded);
   context.patch({ records: next, preview: null });
   if (store().getItem(key(context.sessionId)) !== encoded) throw Error('MOBILE_FORK_STORAGE');
   await accept(await call('commitMobileFork', { sessionId: context.sessionId, request }), request, context);
  }); }
  function lookup(request, recover = false) { return act(async context => {
   // Identity always comes from the durable outbox, never from a new preview.
   const records = readRecords(context.sessionId), saved = records.find(row => row.requestId === request.requestId);
   context.patch({ records, storageReady: true });
   if (!saved) throw Error('MOBILE_FORK_IDENTITY');
   await accept(await call(recover ? 'recoverMobileFork' : 'queryMobileFork', { sessionId: context.sessionId, requestId: saved.requestId }), saved, context);
  }); }
  const pending = outstanding(view.records);
  const button = (label, onClick, disabled = false) => h('button', { type: 'button', className: 'dsh-tavern-btn', disabled: view.busy || disabled, onClick }, label);
  return h('section', { role: 'region', 'aria-label': '手机剧情分支', style: { padding: '8px 12px', overflowWrap: 'anywhere' } },
   h('h3', null, '剧情分支'),
   h('p', null, '分支前历史只读；不改原局；不自动请求模型。完成后由你到会话库打开新局。'),
   button('选择分支轮次', list, !props.sessionId || pending),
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
    view.records.map(request => h('div', { key: request.requestId, 'data-fork-request': request.requestId },
     h('p', null, request.requestId + ' · ' + (phases[view.results[request.requestId]?.phase] || '待核对')),
     button('核对原请求', () => lookup(request)),
     button('显式恢复原请求', () => lookup(request, true), terminal(view.results[request.requestId]))))) : null,
   view.busy ? h('p', { role: 'status' }, '处理中…') : null,
   view.notice ? h('p', { role: 'status' }, view.notice) : null,
   view.error ? h('p', { role: 'alert' }, view.error) : null);
 };
}
