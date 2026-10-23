/** JSON-only declarations: safe to serialize to clients; profile config is server-owned. */
export function createMobileCapabilities(mode) {
  if (mode !== undefined && mode !== 'harmonyos-basic') {
    throw Object.assign(new Error('未知 mobileCapabilities 模式'), { code: 'TAVERN_MOBILE_MODE_UNKNOWN' })
  }
  const restricted = mode === 'harmonyos-basic'
  const declaration = Object.freeze({ mode: mode ?? 'desktop', restricted,
    jsonCards: true, pngCards: true, staticWorldbooks: true,
    javascript: !restricted, ejs: !restricted, mvu: !restricted,
    userPlugins: !restricted, unknownExtensions: !restricted })
  function deny(reason) {
    throw Object.assign(new Error('harmonyos-basic 不支持此动态能力：' + reason), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED' })
  }
  function assertContent(value) {
    if (!restricted) return
    let nodes = 0
    const seen = new Set()
    // A deliberately small static subset, not a JavaScript sandbox or an HTML sanitizer.
    // Unknown extensions are rejected, never stripped. Scan disabled entries as well.
    const staticEntryExtensions = new Set(['position', 'depth', 'role', 'display_index', 'probability',
      'use_probability', 'selective_logic', 'case_sensitive', 'match_whole_words', 'scan_depth',
      'exclude_recursion', 'prevent_recursion', 'sticky', 'cooldown', 'delay'])
    function visit(item, route, depth) {
      if (++nodes > 100000 || depth > 64) deny('内容结构超出静态检查范围')
      if (typeof item === 'string') {
        if (item.length > 2 * 1024 * 1024) deny('文本过大')
        if (/<%|<\/?[a-z!]|&#|&(?:lt|gt|colon|tab|newline);|(?:java|vb)script\s*:|data\s*:\s*text\/html|\bon\w+\s*=|```\s*(?:js|javascript|typescript)\b|\[\s*(?:GENERATE:|RENDER:|InitialVariables|Preprocessing)|@@|@INJECT/i.test(item)) deny('包含 JS/HTML/EJS 或动态世界书内容')
        return
      }
      if (!item || typeof item !== 'object') return
      if (seen.has(item)) deny('循环或重复对象引用')
      seen.add(item)
      for (const [key, child] of Object.entries(item)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) deny('不安全字段')
        if (/^(?:mvu|mvu_data|stat_data|tavern_helper|TavernHelper_scripts|regex_scripts|regexScripts|helperScripts|scripts|plugins|javascript|ejs)$/i.test(key)) {
          // Runtime projections contain empty script arrays and a disabled MVU descriptor.
          if (key === 'mvu' && child?.enabled === false && Object.keys(child).every(k => k === 'enabled')) continue
          if (['regexScripts', 'helperScripts', 'scripts', 'plugins'].includes(key) && Array.isArray(child) && child.length === 0) continue
          deny('含执行扩展 ' + key)
        }
        if (key === 'extensions') {
          if (!child || typeof child !== 'object' || Array.isArray(child)) deny('扩展格式错误')
          for (const [extension, setting] of Object.entries(child)) {
            const entry = /(?:character_book|entries)\./.test(route)
            if (!entry || !staticEntryExtensions.has(extension) || !['string', 'number', 'boolean'].includes(typeof setting)) deny('未知或非静态扩展 ' + extension)
          }
        }
        visit(child, route + '.' + key, depth + 1)
      }
      seen.delete(item)
    }
    visit(value, '$', 0)
  }
  function createStaticTemplateRuntime() {
    if (!restricted) throw new Error('Static runtime requires harmonyos-basic')
    const inert = value => structuredClone(value)
    const checked = value => { assertContent(value); return structuredClone(value) }
    // Dialogue prose is data, even when it quotes HTML or a template. Only the
    // executable template/worldbook surfaces remain subject to assertContent.
    const checkedRequest = request => {
      const projected = inert(request)
      if (projected.system !== undefined) assertContent(projected.system)
      return projected
    }
    const render = async (text, context = {}) => ({ ok: true, text: checked(text), scopes: inert(context.scopes || {}), activationRequests: [] })
    const session = Object.freeze({
      historyContext: 'session',
      connect: async () => ({ ready: true, executor: 'static' }),
      command: async () => deny('EJS 命令'),
      render, renderProjection: render,
      renderProjections: async (items, context) => Promise.all(items.map(item => render(item.template, context))),
      renderInput: async (text, context = {}) => ({ scopes: inert(context.scopes || {}),
        message: { mes: inert(text), swipes: [inert(text)], swipe_id: 0, variables: [{}] } }),
      renderMessages: async (messages, context = {}) => ({ messages: inert(messages), scopes: inert(context.scopes || {}) }),
      prepareWorldbook: async (entries, context = {}) => ({ entries: checked(entries), scopes: inert(context.scopes || {}) }),
      prepareWorldbookProjection: async (entries, context = {}) => ({ entries: checked(entries), scopes: inert(context.scopes || {}) }),
      initializeVariables: async () => deny('动态变量初始化'),
      projectRequest: async request => checkedRequest(request),
      projectRequestProjection: async request => checkedRequest(request)
    })
    return Object.freeze({ forSession: () => session, synchronize: async () => ({}),
      inspect: async () => ({ executor: 'static', present: false, ready: true, busy: false }),
      cancel() {}, dispose() {} })
  }
  return Object.freeze({ declaration, assertContent, deny, createStaticTemplateRuntime })
}
