// Declarative field semantics adapted from DSH Tavern v3.4 (81924d7),
// tavern-plugin/lib/domain/opening-setup.js. Mobile renders host controls only.
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { inspectWorldBookDocument, updateWorldBookDocument } from './worldbook-resource.js'

function parseOpeningScriptStart(value) {
  if (plain(value) && Object.keys(value).length === 1 && value.mode === 'story') return { mode:'story' }
  if (plain(value) && Object.keys(value).length === 1 && Number.isSafeInteger(value.chunk) && value.chunk >= 1) return { chunk:value.chunk }
  fail('剧本起点须为从 1 开始的块号或自由故事')
}

export const MOBILE_OPENING_DATA_DEPTH = 24
export const MOBILE_OPENING_DATA_NODES = 20000
export const MOBILE_OPENING_VALUES_LIMIT = 48000
export const MOBILE_OPENING_STATE_LIMIT = 128000

const KEY = /^[a-z][a-z0-9_]{0,31}$/
const PATH = /^[^.\s]+(\.[^.\s]+)*$/
const forbidden = key => key.includes('\0') || key === 'prototype' || Object.hasOwn(Object.prototype, key)
const safePath = path => PATH.test(path) && !path.split('.').some(forbidden)
const PLACEHOLDER = /\{\{\s*([Uu][Ss][Ee][Rr]|[Cc][Hh][Aa][Rr])\s*\}\}|\{([a-z][a-z0-9_]{0,31})(?:\.(label|text))?(?:\|([^{}]*))?\}/g
const VALUE_TYPES = new Set(['name', 'text', 'choice', 'multi', 'slider', 'toggle'])
const COMMON = ['key', 'type', 'label', 'help', 'required', 'default', 'when', 'variable', 'variables']
const EXTRA = { name: ['maxLength', 'placeholder'], text: ['maxLength', 'multiline', 'placeholder'], choice: ['options'], multi: ['options', 'min', 'max'], slider: ['min', 'max', 'step'], toggle: ['text'], note: ['text', 'fold'], group: ['points'] }
const OPTION_KEYS = ['value', 'label', 'desc', 'image', 'text', 'variables', 'scriptStart', 'worldbook']

function fail(message) { throw new Error('开局设置：' + message) }
function plain(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function primitive(value) { return typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) }
function text(value, max, where, required = false) {
  if (value === undefined && !required) return
  if (typeof value !== 'string' || (required && value.trim() === '') || value.length > max) fail(where + (required ? '须为非空文字' : '须为文字') + '，最长 ' + max + ' 字')
}
function onlyKeys(object, allowed, where) {
  for (const key of Object.keys(object)) if (!allowed.includes(key)) fail(where + '不认识「' + key + '」（可用：' + allowed.join('、') + '）')
}
function fieldName(field, index) { return '第 ' + (index + 1) + ' 个字段' + (field && typeof field.label === 'string' ? '「' + field.label + '」' : '') }

export function openingSetupOptions(field) {
  return (Array.isArray(field.options) ? field.options : []).map(option => typeof option === 'string'
    ? { value: option, label: option }
    : { ...option, value: option.value === undefined ? option.label : option.value, label: option.label === undefined ? String(option.value) : option.label })
}

function placeholders(value, out = []) {
  if (typeof value === 'string') for (const match of value.matchAll(PLACEHOLDER)) { if (match[2]) out.push(match[2]) }
  else if (Array.isArray(value)) value.forEach(item => placeholders(item, out))
  else if (plain(value)) Object.values(value).forEach(item => placeholders(item, out))
  return out
}

function checkVariables(variables, keys, where) {
  if (variables === undefined) return
  if (!plain(variables)) fail(where + '的 variables 须为 { 点路径: 值 }')
  for (const [path, value] of Object.entries(variables)) {
    if (path.length > 200 || !safePath(path)) fail(where + '的变量路径「' + path + '」不是 stat_data 下的点路径')
    if (!primitive(value) && value !== null && !Array.isArray(value) && !plain(value)) fail(where + '的变量「' + path + '」值不受支持')
    for (const key of placeholders(value)) if (!keys.has(key)) fail(where + '的变量「' + path + '」引用了不存在的字段 {' + key + '}')
  }
}

function checkWhen(field, index, earlier, where) {
  if (field.when === undefined) return
  if (!plain(field.when) || Object.keys(field.when).length === 0) fail(where + '的 when 须为 { 字段: 值 }')
  for (const [key, expected] of Object.entries(field.when)) {
    if (!earlier.has(key)) fail(where + '的 when 只能引用它前面的字段，「' + key + '」不在前面')
    const values = Array.isArray(expected) ? expected : [expected]
    if (values.length === 0 || !values.every(primitive)) fail(where + '的 when.' + key + ' 须为值或值的数组')
  }
}

function checkOptions(field, keys, where) {
  const options = field.options
  if (!Array.isArray(options) || options.length === 0 || options.length > 40) fail(where + '须有 1–40 个选项')
  const seen = new Set()
  options.forEach((option, index) => {
    const at = where + '的第 ' + (index + 1) + ' 个选项'
    if (typeof option === 'string') { text(option, 60, at, true) }
    else {
      if (!plain(option)) fail(at + '须为文字或对象')
      onlyKeys(option, OPTION_KEYS, at)
      if (option.value === undefined && option.label === undefined) fail(at + '须有 value 或 label')
      if (option.value !== undefined && !primitive(option.value)) fail(at + '的 value 须为文字、数字或布尔')
      text(option.label, 60, at + '的 label')
      text(option.desc, 200, at + '的 desc')
      text(option.text, 8000, at + '的 text')
      if (option.image !== undefined) fail(at + '：手机暂不支持选项图片')
      checkVariables(option.variables, keys, at)
      if (option.scriptStart !== undefined) {
        if (field.type !== 'choice') fail(at + '：只有 choice 字段的选项可以带 scriptStart')
        try { parseOpeningScriptStart(option.scriptStart) } catch (error) { fail(at + '：' + error.message) }
      }
      if (option.worldbook !== undefined) {
        if (!plain(option.worldbook) || !Object.keys(option.worldbook).length) fail(at + '的 worldbook 须为 { 条目标题前缀: true|false }')
        for (const [prefix, on] of Object.entries(option.worldbook)) if (forbidden(prefix) || prefix.trim() === '' || prefix.length > 120 || typeof on !== 'boolean') fail(at + '的 worldbook 须为 { 条目标题前缀: true|false }')
      }
    }
    const value = typeof option === 'string' ? option : (option.value === undefined ? option.label : option.value)
    if (seen.has(value)) fail(where + '的选项值「' + value + '」重复')
    seen.add(value)
  })
}

/** Validates a version 2 document once, when it enters a card. Throws one readable Chinese error. */
export function validateOpeningSetupSpec(spec) {
  if (!plain(spec) || spec.version !== 2) fail('须为 { version: 2, fields, message }')
  onlyKeys(spec, ['version', 'title', 'intro', 'fields', 'message'], '')
  if (JSON.stringify(spec).length > 1024 * 1024) fail('整份设置超过 1 MB')
  text(spec.title, 60, 'title')
  text(spec.intro, 400, 'intro')
  if (!Array.isArray(spec.fields) || spec.fields.length === 0 || spec.fields.length > 40) fail('fields 须有 1–40 个字段')
  const keys = new Set(), valued = new Map()
  let names = 0, starts = 0
  spec.fields.forEach((field, index) => {
    const where = fieldName(field, index)
    if (!plain(field)) fail(where + '须为对象')
    if (!Object.hasOwn(EXTRA, field.type)) fail(where + '的 type「' + field.type + '」不受支持（可用：' + Object.keys(EXTRA).join('、') + '）')
    onlyKeys(field, [...COMMON, ...EXTRA[field.type]], where)
    if (field.key !== undefined || VALUE_TYPES.has(field.type)) {
      if (typeof field.key !== 'string' || (!KEY.test(field.key) || forbidden(field.key))) fail(where + '的 key 须为小写字母开头的英文、数字或下划线（≤ 32 字）')
      if (keys.has(field.key)) fail('字段 key「' + field.key + '」重复')
    }
    if (field.type === 'note') text(field.text, 4000, where + '的 text', true)
    else text(field.label, 60, where + '的 label', true)
    text(field.help, 200, where + '的 help')
    if (field.required !== undefined && typeof field.required !== 'boolean') fail(where + '的 required 须为 true/false')
    if (field.fold !== undefined) text(field.fold, 60, where + '的 fold')
    if (field.placeholder !== undefined) text(field.placeholder, 80, where + '的 placeholder')
    checkWhen(field, index, valued, where)
    if (field.variable !== undefined && (!VALUE_TYPES.has(field.type) || typeof field.variable !== 'string' || field.variable.length > 200 || !safePath(field.variable))) fail(where + '的 variable 须为 stat_data 下的点路径')
    if (field.type === 'name') { if (++names > 1) fail('至多一个 name 字段') }
    if (field.type === 'name' || field.type === 'text') {
      const limit = field.type === 'name' ? 80 : 4000
      if (field.maxLength !== undefined && !(Number.isInteger(field.maxLength) && field.maxLength >= 1 && field.maxLength <= limit)) fail(where + '的 maxLength 须为 1–' + limit)
      if (field.multiline !== undefined && typeof field.multiline !== 'boolean') fail(where + '的 multiline 须为 true/false')
      if (field.default !== undefined) text(field.default, field.maxLength || limit, where + '的 default')
    }
    if (field.type === 'choice' || field.type === 'multi') {
      checkOptions(field, new Set([...keys, ...(field.key ? [field.key] : [])]), where)
      const values = openingSetupOptions(field).map(option => option.value)
      if (field.type === 'choice' && field.default !== undefined && !values.includes(field.default)) fail(where + '的 default 不是它的选项')
      if (field.type === 'multi') {
        if (field.default !== undefined && !(Array.isArray(field.default) && field.default.every(value => values.includes(value)))) fail(where + '的 default 须为它的选项值数组')
        for (const key of ['min', 'max']) if (field[key] !== undefined && !(Number.isInteger(field[key]) && field[key] >= 0 && field[key] <= values.length)) fail(where + '的 ' + key + ' 须为 0–' + values.length)
        if (field.min !== undefined && field.max !== undefined && field.min > field.max) fail(where + '的 min 大于 max')
      }
      if (openingSetupOptions(field).some(option => option.scriptStart !== undefined)) starts++
    }
    if (field.type === 'slider') {
      if (![field.min, field.max].every(Number.isFinite) || field.min >= field.max) fail(where + '须有 min < max')
      if (field.step !== undefined && !(Number.isFinite(field.step) && field.step > 0)) fail(where + '的 step 须为正数')
      if (field.default !== undefined && !(Number.isFinite(field.default) && field.default >= field.min && field.default <= field.max)) fail(where + '的 default 须在 min–max 之间')
    }
    if (field.type === 'toggle') {
      text(field.text, 8000, where + '的 text')
      if (field.default !== undefined && typeof field.default !== 'boolean') fail(where + '的 default 须为 true/false')
    }
    if (field.type === 'group' && field.points !== undefined && !(Number.isInteger(field.points) && field.points >= 0)) fail(where + '的 points 须为非负整数')
    if (field.key !== undefined) keys.add(field.key)
    checkVariables(field.variables, keys, where)
    if (VALUE_TYPES.has(field.type)) valued.set(field.key, field)
  })
  if (starts > 1) fail('至多一个 choice 字段的选项带 scriptStart')
  if (typeof spec.message === 'string') text(spec.message, 20000, 'message', true)
  else if (!plain(spec.message)) fail('message 须为文字或 JSON 对象')
  else if (JSON.stringify(spec.message).length > 40000) fail('message 超过 40000 字')
  for (const key of placeholders(spec.message)) if (!valued.has(key)) fail('message 引用了不存在的字段 {' + key + '}')
  return spec
}

// ---- player submit ----------------------------------------------------------------------------

function matches(actual, expected) {
  const values = Array.isArray(expected) ? expected : [expected]
  return Array.isArray(actual) ? actual.some(value => values.includes(value)) : values.includes(actual)
}

function fieldState(field, raw, userName) {
  const label = '「' + field.label + '」'
  if (field.type === 'name' || field.type === 'text') {
    const value = (raw === undefined ? (field.type === 'name' ? (field.default ?? userName) : (field.default ?? '')) : raw)
    if (typeof value !== 'string') fail(label + '须为文字')
    const trimmed = value.trim()
    const max = field.maxLength || (field.type === 'name' ? 40 : 200)
    if ((field.type === 'name' || field.required) && trimmed === '') fail(label + '还没填')
    if (trimmed.length > max) fail(label + '最长 ' + max + ' 字')
    return { value: trimmed }
  }
  const options = openingSetupOptions(field)
  if (field.type === 'choice') {
    const value = raw === undefined ? (field.default ?? options[0].value) : raw
    const option = options.find(item => item.value === value)
    if (!option) fail(label + '的选项不存在')
    return { value, option }
  }
  if (field.type === 'multi') {
    const value = raw === undefined ? (field.default || []) : raw
    if (!Array.isArray(value) || new Set(value).size !== value.length) fail(label + '须为选项的列表')
    const chosen = options.filter(item => value.includes(item.value))
    if (chosen.length !== value.length) fail(label + '的选项不存在')
    if (field.min !== undefined && chosen.length < field.min) fail(label + '至少选 ' + field.min + ' 项')
    if (field.max !== undefined && chosen.length > field.max) fail(label + '至多选 ' + field.max + ' 项')
    if (field.required && chosen.length === 0) fail(label + '还没选')
    return { value: chosen.map(item => item.value), options: chosen }
  }
  if (field.type === 'slider') {
    const value = raw === undefined ? (field.default ?? field.min) : raw
    const step = field.step || 1
    if (!Number.isFinite(value) || value < field.min || value > field.max) fail(label + '须在 ' + field.min + '–' + field.max + ' 之间')
    if (Math.abs((value - field.min) / step - Math.round((value - field.min) / step)) > 1e-9) fail(label + '须按 ' + step + ' 递增')
    return { value }
  }
  const value = raw === undefined ? (field.default ?? false) : raw
  if (typeof value !== 'boolean') fail(label + '须为开或关')
  return { value }
}

function partText(field, state, part) {
  if (!state) return ''
  if (field.type === 'choice') return part === 'label' ? String(state.option.label) : part === 'text' ? String(state.option.text ?? '') : String(state.value)
  if (field.type === 'multi') return part === 'label' ? state.options.map(option => option.label).join('、') : part === 'text' ? state.options.map(option => option.text || '').filter(Boolean).join('\n') : state.value.join('、')
  if (field.type === 'toggle') return part === 'text' ? (state.value ? String(field.text || '') : '') : (state.value ? '是' : '否')
  return String(state.value)
}

function renderTemplate(value, context) {
  if (typeof value === 'string') {
    const whole = /^\{([a-z][a-z0-9_]{0,31})\}$/.exec(value)
    if (whole && context.fields.has(whole[1])) {
      const state = context.states.get(whole[1])
      const result = state ? state.value : ''
      context.rendered += JSON.stringify(result).length
      if (context.rendered > 128000) fail('开局设置生成内容过大')
      return result
    }
    const charge = value => {
      context.rendered += value.length
      if (context.rendered > 128000) fail('开局设置生成内容过大')
      return value
    }
    return charge(value.replace(PLACEHOLDER, (all, macro, key, part, fallback) => {
      if (macro) return charge(macro.toLowerCase() === 'user' ? context.userName : context.charName)
      const field = context.fields.get(key)
      if (!field) return all
      const result = partText(field, context.states.get(key), part)
      return charge(result === '' && fallback !== undefined ? fallback : result)
    }))
  }
  if (Array.isArray(value)) return value.map(item => renderTemplate(item, context))
  if (plain(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderTemplate(item, context)]))
  return value
}

/**
 * Turns submitted values into the v1 start payload: { playerName, variables, message, scriptStart?, worldbook? }.
 * requireMessage false: a start that keeps its greeting (a stage opening page) needs no message, so '' is allowed.
 */
export function resolveOpeningSetup(spec, values = {}, { userName = '你', charName = '', requireMessage = true, captureInput } = {}) {
  if (!plain(values)) fail('提交的内容须为对象')
  const fields = new Map(spec.fields.filter(field => VALUE_TYPES.has(field.type)).map(field => [field.key, field]))
  const states = new Map()
  const context = { fields, states, userName, charName, rendered: 0 }
  let playerName = userName, scriptStart, worldbook, group, spent = 0
  const variables = {}
  const finishGroup = () => { if (group?.points !== undefined && spent > group.points) fail('「' + group.label + '」最多分配 ' + group.points + ' 点（现在 ' + spent + ' 点）') }
  for (const field of spec.fields) {
    if (field.type === 'group') { finishGroup(); group = field; spent = 0 }
    if (!VALUE_TYPES.has(field.type)) continue
    const visible = !field.when || Object.entries(field.when).every(([key, expected]) => states.has(key) && matches(states.get(key).value, expected))
    if (!visible) continue
    const state = fieldState(field, values[field.key], userName)
    if (captureInput && Object.hasOwn(values, field.key)) captureInput(field.key, values[field.key])
    states.set(field.key, state)
    if (field.type === 'name') context.userName = playerName = state.value
    if (field.type === 'slider' && group) spent += state.value - field.min
    if (field.variable) variables[field.variable] = state.value
    for (const [path, value] of Object.entries(field.variables || {})) variables[path] = renderTemplate(value, context)
    for (const option of state.options || (state.option ? [state.option] : [])) {
      for (const [path, value] of Object.entries(option.variables || {})) variables[path] = renderTemplate(value, context)
      if (option.scriptStart) scriptStart = parseOpeningScriptStart(option.scriptStart)
      if (option.worldbook) worldbook = { ...worldbook, ...option.worldbook }
    }
  }
  finishGroup()
  const rendered = renderTemplate(spec.message, context)
  const message = (typeof rendered === 'string' ? rendered : JSON.stringify(rendered, null, 2)).trim()
  if (!message && requireMessage) fail('开局内容为空')
  return { playerName, variables, message, ...(scriptStart ? { scriptStart } : {}), ...(worldbook ? { worldbook } : {}) }
}

/** Writes resolved { dot.path: value } into a floor's variables under stat_data; MVU's [value, description] keeps its description. */
export function applyOpeningVariables(all, variables) {
  const next = structuredClone(plain(all) ? all : {})
  const root = plain(next.stat_data) ? next.stat_data : (next.stat_data = {})
  for (const [path, value] of Object.entries(variables || {})) {
    if (!safePath(path)) fail('变量路径不安全')
    const keys = path.split('.')
    let node = root
    for (const key of keys.slice(0, -1)) node = plain(node[key]) ? node[key] : (node[key] = {})
    const last = keys[keys.length - 1]
    if (Array.isArray(node[last]) && node[last].length === 2 && typeof node[last][1] === 'string') node[last] = [structuredClone(value), node[last][1]]
    else node[last] = structuredClone(value)
  }
  return next
}

/** Entry title → enabled, by the longest matching prefix; entries no prefix matches are unchanged. */
export function openingWorldbookEnabled(title, worldbook) {
  let best
  for (const prefix of Object.keys(worldbook)) if (String(title).startsWith(prefix) && (best === undefined || prefix.length > best.length)) best = prefix
  return best === undefined ? undefined : worldbook[best]
}

// ---- display ----------------------------------------------------------------------------------

function checkJson(value, depth = 0, budget = { nodes:0 }) {
  if (depth > MOBILE_OPENING_DATA_DEPTH || ++budget.nodes > MOBILE_OPENING_DATA_NODES) fail('字段结构过大')
  if (Array.isArray(value) || plain(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (forbidden(key)) fail('字段名称不安全')
      checkJson(child, depth + 1, budget)
    }
  } else if (value !== null && !primitive(value)) fail('字段不是 JSON 数据')
}

export function readMobileOpeningSetup(card) {
  const spec = (card?.data || card)?.extensions?.dsh_tavern?.openingSetup
  if (spec === undefined) return null
  checkJson(spec)
  validateOpeningSetupSpec(spec)
  return { spec, digest: createHash('sha256').update(JSON.stringify(spec)).digest('hex') }
}

export function resolveMobileOpening(form, input, context) {
  if (!form || !plain(input) || Object.keys(input).some(key => !['digest','values'].includes(key))) fail('开局设置请求无效')
  if (input.digest !== form.digest) fail('开局设置已变化，请重新打开预览')
  const fields = new Set(form.spec.fields.filter(field => VALUE_TYPES.has(field.type)).map(field => field.key))
  if (!plain(input.values) || Object.keys(input.values).some(key => !fields.has(key))) fail('开局设置字段无效')
  checkJson(input.values)
  if (JSON.stringify(input.values).length > MOBILE_OPENING_VALUES_LIMIT) fail('开局设置输入过大')
  const result = resolveOpeningSetup(form.spec, input.values, context)
  if (result.message.length > 40000 || JSON.stringify(result.variables).length > MOBILE_OPENING_STATE_LIMIT) fail('开局设置生成内容过大')
  // Bound the nested representation that will be written to the Chat, not only
  // the flat dot-path map. The save reader enforces the same depth/size.
  const { stat_data } = applyOpeningVariables({}, result.variables)
  checkJson(stat_data)
  if (JSON.stringify(stat_data).length > MOBILE_OPENING_STATE_LIMIT) fail('开局设置生成内容过大')
  return result
}

/** Recompute only confirmed declarative inputs, never live templates or MVU. */
export function verifyReviewedMobileOpening(chat, capabilities) {
  const review = chat.mobileOpeningReview, bound = chat.variables?.stat_data
  const snapshot = chat.cardDefinitionSnapshot
  const form = readMobileOpeningSetup(snapshot?.raw || snapshot)
  if (!form || !bound || review?.version !== 1 || chat.mvu?.enabled !== false) fail('缺少已确认的静态开局状态')
  text(review.userName, 80, '开局称呼', true)
  const captured = {}
  const resolved = resolveMobileOpening(form, { digest:review.digest, values:review.values }, {
    userName:review.userName, charName:snapshot.name || chat.cardName || '',
    captureInput:(key, value) => { captured[key] = value }
  })
  const expected = applyOpeningVariables({}, resolved.variables)
  if (!isDeepStrictEqual(captured, review.values) || !isDeepStrictEqual(expected, chat.variables))
    fail('开局状态与确认记录不匹配')
  const start = resolved.scriptStart
  if (start?.chunk && (chat.mode !== 'script' || chat.scriptState?.initialCursor !== start.chunk - 1) ||
      start?.mode === 'story' && chat.mode !== 'story') fail('剧本起点与确认记录不匹配')
  capabilities.assertContent({ openingValues:bound, openingInput:review.values, userName:review.userName })
  return expected.stat_data
}

export function projectReviewedMobileOpeningState(chat, capabilities) {
  if (!chat.mobileOpeningReview) return null
  const state = verifyReviewedMobileOpening(chat, capabilities)
  const rows = []
  let truncated = false
  function walk(value, path) {
    if (rows.length >= 40) { truncated = true; return }
    if (plain(value) && Object.keys(value).length) {
      for (const [key,child] of Object.entries(value)) {
        walk(child,[...path,key])
        if (truncated) break
      }
      return
    }
    const valueText = JSON.stringify(value), pathText = JSON.stringify(path)
    const clipped = pathText.length > 320 || valueText.length > 480
    rows.push({
      path: pathText.length > 320 ? [path.join(' › ').slice(0,300).toWellFormed()+'…'] : path,
      value: valueText.length > 480 ? valueText.slice(0,480).toWellFormed()+'…' : valueText,
      truncated:clipped,
    })
  }
  for (const [key,value] of Object.entries(state)) {
    walk(value,[key])
    if (truncated) break
  }
  return { rows, truncated }
}

export function applyMobileOpening(preparation, resolved) {
  const snapshot = preparation.worldbookSnapshot
  let worldbookSnapshot = snapshot
  if (snapshot?.document && resolved.worldbook) {
    const entries = inspectWorldBookDocument(snapshot.document).entries
    const operations = entries.flatMap(entry => {
      const enabled = openingWorldbookEnabled(entry.title, resolved.worldbook)
      return enabled === undefined || enabled === entry.enabled ? [] : [{ op:'update', ref:entry.ref, patch:{ enabled } }]
    })
    if (operations.length) worldbookSnapshot = { ...snapshot, document:updateWorldBookDocument(snapshot.document, { operations }).document }
  }
  return { ...preparation, worldbookSnapshot, mobileDeclarative:true,
    variables: applyOpeningVariables(preparation.variables, resolved.variables),
    messageVariables: applyOpeningVariables(preparation.messageVariables, resolved.variables) }
}
