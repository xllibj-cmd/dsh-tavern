import { readMobileOpeningSetup } from './mobile-opening-setup.js'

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
  function deny(reason, details = {}) {
    throw Object.assign(new Error('harmonyos-basic 不支持此动态能力：' + reason), { code: 'TAVERN_MOBILE_CAPABILITY_DENIED', ...details })
  }
  const executionExtension = /^(?:mvu|mvu_data|stat_data|tavern_helper|TavernHelper_scripts|regex_scripts|regexScripts|helperScripts|scripts|plugins|javascript|ejs)$/i
  function emptyExecutionContainer(key, value) {
    if (key === 'mvu' && value?.enabled === false && Object.keys(value).every(k => k === 'enabled')) return true
    if (['regex_scripts', 'TavernHelper_scripts', 'regexScripts', 'helperScripts', 'scripts', 'plugins'].includes(key)) {
      return Array.isArray(value) && value.length === 0
    }
    // Some exporters emit these even for cards without Helper code or state.
    // Do not strip or permit populated/unknown fields, including disabled scripts.
    return key === 'tavern_helper' && value && !Array.isArray(value) &&
      Object.keys(value).length === 2 && Object.hasOwn(value, 'scripts') && Object.hasOwn(value, 'variables') &&
      Array.isArray(value.scripts) && value.scripts.length === 0 &&
      value.variables !== null && typeof value.variables === 'object' && !Array.isArray(value.variables) &&
      Object.keys(value.variables).length === 0
  }
  function assertExecutionExtension(key, value, fieldPath) {
    if (!emptyExecutionContainer(key, value)) deny('含执行扩展 ' + fieldPath + '；当前仅支持静态卡，不执行其脚本',
      { capability: 'execution-extension', fieldPath })
  }
  // Prompt prose is inert data. Cards legitimately carry formatting tags and
  // {{user}}/{{char}} macros; only syntax that could execute when a future
  // client renders it is rejected here.
  const executableContentPattern = /<%|<\s*script\b|(?:java|vb)script\s*:|data\s*:\s*text\/html|\bon\w+\s*=|\x60\x60\x60\s*(?:js|javascript|typescript)\b|\[\s*(?:GENERATE:|RENDER:|InitialVariables|Preprocessing)|@@|@INJECT/i
  const staticCardExtensions = new Set(['talkativeness', 'fav', 'world', 'depth_prompt'])
  const staticEntryExtensions = new Set([
    'position', 'depth', 'role', 'display_index', 'displayIndex', 'probability', 'use_probability', 'useProbability',
    'selective_logic', 'selectiveLogic', 'case_sensitive', 'caseSensitive', 'match_whole_words', 'matchWholeWords',
    'scan_depth', 'scanDepth', 'exclude_recursion', 'excludeRecursion', 'prevent_recursion', 'preventRecursion',
    'delay_until_recursion', 'delayUntilRecursion', 'sticky', 'cooldown', 'delay', 'group', 'group_override',
    'groupOverride', 'group_weight', 'groupWeight', 'use_group_scoring', 'useGroupScoring', 'automation_id',
    'automationId', 'vectorized', 'match_persona_description', 'matchPersonaDescription',
    'match_character_description', 'matchCharacterDescription', 'match_character_personality',
    'matchCharacterPersonality', 'match_character_depth_prompt', 'matchCharacterDepthPrompt', 'match_scenario',
    'matchScenario', 'match_creator_notes', 'matchCreatorNotes', 'triggers'
  ])
  function staticScalar(value) {
    return value === null || ['string', 'number', 'boolean'].includes(typeof value)
  }
  function assertStaticExtension(key, value) {
    if (key === 'depth_prompt') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) deny('扩展 depth_prompt 必须是对象')
      for (const [field, setting] of Object.entries(value)) {
        if (!['prompt', 'depth', 'role'].includes(field)) deny('未知或非静态扩展 depth_prompt.' + field)
        if (!staticScalar(setting)) deny('扩展 depth_prompt.' + field + ' 不是静态值')
      }
      return
    }
    if (key === 'triggers') {
      if (Array.isArray(value) && value.length === 0) return
      deny('世界书触发器不是静态能力')
    }
    if (!staticScalar(value)) deny('扩展 ' + key + ' 不是静态值')
  }
  function assertContent(value) {
    if (!restricted) return
    let nodes = 0
    const seen = new Set()
    // A deliberately small static subset, not a JavaScript sandbox or an HTML sanitizer.
    // Unknown extensions are rejected, never stripped. Scan disabled entries as well.
    function visit(item, route, depth) {
      if (++nodes > 100000 || depth > 64) deny('内容结构超出静态检查范围')
      if (typeof item === 'string') {
        if (item.length > 2 * 1024 * 1024) deny('文本过大')
        if (executableContentPattern.test(item)) deny('包含 JS/HTML/EJS 或动态世界书内容', { capability: 'executable-content', fieldPath: route })
        return
      }
      if (!item || typeof item !== 'object') return
      if (seen.has(item)) deny('循环或重复对象引用')
      seen.add(item)
      for (const [key, child] of Object.entries(item)) {
        if (['__proto__', 'constructor', 'prototype'].includes(key)) deny('不安全字段')
        if (executionExtension.test(key)) {
          assertExecutionExtension(key, child, route + '.' + key)
          continue
        }
        if (key === 'extensions') {
          if (!child || typeof child !== 'object' || Array.isArray(child)) deny('扩展格式错误')
          const cardExtension = !/(?:character_book|entries)\./.test(route)
          for (const [extension, setting] of Object.entries(child)) {
            if (executionExtension.test(extension)) {
              assertExecutionExtension(extension, setting, route + '.extensions.' + extension)
              continue
            }
            if (!cardExtension && ((extension === 'outlet_name' && setting === '') ||
              (extension === 'ignore_budget' && setting === false))) continue
            if (cardExtension) {
              if (extension === 'dsh_tavern' && (route === '$' || route === '$.data' ||
                (value?.kind === 'dsh-tavern-character-workspace' && (route === '$.raw' || route === '$.raw.data')))) {
                const at = route + '.extensions.dsh_tavern'
                if (!setting || typeof setting !== 'object' || Array.isArray(setting)
                  || Object.keys(setting).length !== 1 || !Object.hasOwn(setting, 'openingSetup')) {
                  deny('dsh_tavern 仅支持声明式开局设置', { fieldPath: at })
                }
                try { readMobileOpeningSetup({ extensions: { dsh_tavern: setting } }) }
                catch (error) { deny(error.message, { fieldPath: at + '.openingSetup' }) }
                continue
              }
              if (!staticCardExtensions.has(extension)) deny('未知或非静态扩展 ' + extension + '（' + route + '）', { capability: 'unknown-extension', fieldPath: route + '.extensions.' + extension })
              assertStaticExtension(extension, setting)
              continue
            }
            if (!staticEntryExtensions.has(extension)) deny('未知或非静态扩展 ' + extension + '（' + route + '）', { capability: 'unknown-extension', fieldPath: route + '.extensions.' + extension })
            assertStaticExtension(extension, setting)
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
