import { layoutMobileScriptSnapshot, MOBILE_SCRIPT_BYTE_LIMIT } from './mobile-script-snapshot.js'
import { chunkOffsets } from './script-layout.js'
import { checkMobileNativeAnchors, mobileNativeTurnIndex } from './mobile-native-anchors.js'
import { mobileForkBoundary } from './mobile-fork-boundary.js'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { applyOpeningVariables, readMobileOpeningSetup, resolveMobileOpening,
  MOBILE_OPENING_DATA_DEPTH, MOBILE_OPENING_DATA_NODES, MOBILE_OPENING_VALUES_LIMIT, MOBILE_OPENING_STATE_LIMIT
} from './mobile-opening-setup.js'
import { isTavernSurfaceEdit } from './session-surface-mutations.js'
import { nativeOpeningMessageId } from './native-opening.js'
import { cardAssetSource, isPng } from './card-assets.js'
import * as zlib from 'node:zlib'
import { buildGameSave, readGameSave, GAME_SAVE_FORMAT, GAME_SAVE_FORMAT_VERSION } from './game-save.js'
import { readZipEntries, writeZipEntries } from './zip-entries.js'

// Pure opt-in sidecar: no filesystem, profiles, credentials, native services or
// image decoders. Input is an idle/CAS snapshot collected by the caller.
// Static card/worldbook surfaces use the supplied harmonyos-basic capabilities.
// Native message text (including system prompts and quoted markup) is inert
// prose. Native V3 time/surface/stream/request metadata is retained structurally.
// Non-allowlisted fields are excluded with path-only `warnings`; builders put
// them in manifest.mobileProjection and readers return them. Callers MUST show
// these warnings before promising restoration. Unsupported execution/replay
// surfaces fail closed. PNG bytes are preserved, not re-encoded; unknown PNG
// chunks/embedded fields fail rather than smuggling unprojected metadata.
// Static preset phases/inspection documents and prepared-book v2 metadata are
// allowlisted; disabled entries are checked too. Pending native inbox is rejected.
// Still excluded: scripted presets, MVU and variables outside declared opening state,
// runtime import checkpoints, scene archives/images, CHARX, model attachments,
// tool execution history, unknown tool declarations and opaque provider replayState.
// Auxiliary title requests become fixed ignorable markers without reading data. Unknown event types
// variants outside the reviewed bounded failure taxonomy are rejected. V2-shaped data gets an explicit
// migration warning; this module does not run DSH's session-format migrations.
// SHA-256 inventory detects corruption, NOT authenticity or encryption.
const fail = (path, reason) => { throw Object.assign(new Error(`Mobile save ${path}: ${reason}`), {
  code: 'TAVERN_MOBILE_SAVE_UNSUPPORTED', fieldPath: path
}) }
const string = (value, path) => typeof value === 'string' && value.length <= 2 * 1024 * 1024 ? value : fail(path, 'expected string up to 2 Mi characters')
const number = (value, path) => typeof value === 'number' && Number.isFinite(value) ? value : fail(path, 'expected finite number')
const list = schema => (value, path) => Array.isArray(value) && value.length <= 20000 ? value.map((item, index) => schema(item, `${path}[${index}]`)) : fail(path, 'expected array')
// Only read named own data properties. Excluded getters are never evaluated.
const OMITTED = new WeakMap()
function record(fields, required = [], ignored = []) {
  return (value, path) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected object')
    const result = {}
    OMITTED.set(result, Object.keys(value).filter(key => !Object.hasOwn(fields, key) && !ignored.includes(key))
      .map(key => ({ code: 'TAVERN_MOBILE_SAVE_FIELD_OMITTED', fieldPath: path + '.' + key, reason: 'Field is outside the reviewed structural allowlist' })))
    for (const [key, schema] of Object.entries(fields)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor) { if (required.includes(key)) fail(path + '.' + key, 'missing field'); continue }
      if (!Object.hasOwn(descriptor, 'value')) fail(path + '.' + key, 'accessor is not JSON')
      if (descriptor.value !== undefined) result[key] = schema(descriptor.value, path + '.' + key)
      else if (required.includes(key)) fail(path + '.' + key, 'missing field')
    }
    return result
  }
}
const boolean = (value, path) => typeof value === 'boolean' ? value : fail(path, 'expected boolean')
const nullable = schema => (value, path) => value === null ? null : schema(value, path)
const fields = (names, schema) => Object.fromEntries(names.split(' ').map(name => [name, schema]))
const scalar = (value, path) => value === null || ['string', 'boolean'].includes(typeof value) ? value : number(value, path)
const integer = (value, path) => Number.isSafeInteger(value) && value >= 0 ? value : fail(path, 'expected nonnegative safe integer')
const oneOf = (...values) => (value, path) => values.includes(value) ? value : fail(path, 'unsupported value')
const emptyArray = (value, path) => Array.isArray(value) && value.length === 0 ? [] : fail(path, 'expected an empty static container')
const emptyObject = (value, path) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0
  ? {} : fail(path, 'expected an empty inert object')
// Match the capability service's exact canonical inert export containers.
// They are data, not a permission to import even disabled/nonempty scripts.
const inertContainers = { regex_scripts: emptyArray, TavernHelper_scripts: emptyArray,
  tavern_helper: record({ scripts: emptyArray, variables: emptyObject }, ['scripts', 'variables']) }
const entryExtensions = record({ ...inertContainers,
  ...fields('position depth role display_index displayIndex probability use_probability useProbability selective_logic selectiveLogic case_sensitive caseSensitive match_whole_words matchWholeWords scan_depth scanDepth exclude_recursion excludeRecursion prevent_recursion preventRecursion delay_until_recursion delayUntilRecursion sticky cooldown delay group group_override groupOverride group_weight groupWeight use_group_scoring useGroupScoring automation_id automationId vectorized match_persona_description matchPersonaDescription match_character_description matchCharacterDescription match_character_personality matchCharacterPersonality match_character_depth_prompt matchCharacterDepthPrompt match_scenario matchScenario match_creator_notes matchCreatorNotes outlet_name ignore_budget', scalar),
  triggers: list(string)
})
// Closed JSON data projection for declarative forms and their initial values.
function openingJson(input, path, maxChars, shared) {
  const budget = { nodes:0, chars:0 }
  function copy(value, depth) {
    if (++budget.nodes > MOBILE_OPENING_DATA_NODES || depth > MOBILE_OPENING_DATA_DEPTH) fail(path, 'opening data structure exceeds bounds')
    if (typeof value === 'string') {
      if ((budget.chars += value.length) > maxChars) fail(path, 'opening data exceeds size limit')
      return value
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value
    if (!value || typeof value !== 'object') fail(path, 'expected opening JSON data')
    const keys = Object.keys(value)
    if (Array.isArray(value)) {
      if (keys.length !== value.length || keys.length > MOBILE_OPENING_DATA_NODES) fail(path, 'invalid opening array')
      return Array.from(keys, (key, index) => {
        if (key !== String(index)) fail(path, 'invalid opening array entry')
        return copy(own(value, key), depth + 1)
      })
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== null && proto !== Object.prototype) fail(path, 'expected plain opening object')
    if (keys.length > MOBILE_OPENING_DATA_NODES) fail(path, 'opening object exceeds field limit')
    const result = {}
    for (const key of keys) {
      if (Object.hasOwn(Object.prototype, key) || key === 'prototype' || key.includes('\0')) fail(path, 'unsafe opening field')
      if ((budget.chars += key.length) > maxChars) fail(path, 'opening data exceeds size limit')
      result[key] = copy(own(value, key), depth + 1)
    }
    return result
  }
  const result = copy(input, 0)
  const chars = JSON.stringify(result).length
  if (chars > maxChars) fail(path, 'opening data exceeds size limit')
  if (shared) {
    shared.chars += chars
    shared.nodes += budget.nodes
    if (shared.chars > 8 * 1024 * 1024 || shared.nodes > 250000) fail(path, 'aggregate opening state exceeds save bounds')
  }
  return result
}
function openingSetup(value, path) {
  const spec = openingJson(value, path, 1024 * 1024)
  try { readMobileOpeningSetup({ extensions:{ dsh_tavern:{ openingSetup:spec } } }) }
  catch { fail(path, 'invalid declarative opening form') }
  return spec
}
function openingVariables(value, path, shared) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected opening variables')
  const keys = Object.keys(value)
  if (!keys.length) return emptyObject(value, path)
  const stat = own(value, 'stat_data')
  if (keys.length !== 1 || !stat || typeof stat !== 'object' || Array.isArray(stat)) fail(path, 'only declarative stat_data is portable')
  return { stat_data:openingJson(stat, path + '.stat_data', MOBILE_OPENING_STATE_LIMIT, shared) }
}
function openingFormOf(snapshot) { return readMobileOpeningSetup(snapshot?.raw || snapshot) }
function assertOpeningPlacement(chat, path) {
  const messages = own(chat, 'messages')
  if (!Array.isArray(messages) || messages.length > 20000) fail(path, 'expected bounded message list')
  for (const [i, message] of messages.entries()) {
    const vars = own(message, 'variables')
    if (vars === undefined) continue
    if (!Array.isArray(vars) || vars.length > 20000) fail(path, 'expected bounded swipe list')
    const selected = own(message, 'swipeId')
    for (let j = 0; j < vars.length; j++) {
      const item = own(vars, String(j))
      if (nonempty(item) && (i !== 0 || own(message, 'greeting') !== true || own(message, 'role') !== 'assistant' || selected !== j)) {
        fail(path, 'opening variable state is misplaced')
      }
    }
  }
}
function assertOpeningState(chat, capabilities) {
  const path = 'chat.variables'
  const bound = chat.variables?.stat_data, review = chat.mobileOpeningReview
  const greeting = chat.messages[0]?.greeting ? chat.messages[0] : null
  const greetingValues = greeting?.variables?.some(nonempty)
  if (bound === undefined && !greetingValues && !review) return
  const form = openingFormOf(chat.cardDefinitionSnapshot)
  if (!form || !bound || !review || chat.mvu?.enabled !== false) fail(path, 'requires reviewed declarative opening state with MVU disabled')
  if (!review.userName.trim() || review.userName.length > 80) fail(path, 'invalid reviewed opening name')
  const captured = {}
  let expected, start
  try {
    const resolved = resolveMobileOpening(form, { digest:review.digest, values:review.values }, {
      userName:review.userName, charName:chat.cardDefinitionSnapshot.name || chat.cardName || '',
      captureInput:(key, value) => { captured[key] = value }
    })
    expected = applyOpeningVariables({}, resolved.variables)
    start = resolved.scriptStart
  } catch { fail(path, 'opening review no longer resolves against the persisted form') }
  if (!isDeepStrictEqual(captured, review.values) || !isDeepStrictEqual(expected, chat.variables))
    fail(path, 'opening state does not match the reviewed initialization')
  if ((start?.chunk && (chat.mode !== 'script' || chat.scriptState.initialCursor !== start.chunk - 1)) ||
      (start?.mode === 'story' && chat.mode !== 'story'))
    fail(path, 'opening review contradicts the script starting point')
  capabilities.assertContent({ openingValues:bound, openingInput:review.values, userName:review.userName })
  if (greeting) {
    const selected = greeting.swipeId
    if (!greetingValues || !Number.isSafeInteger(selected) || selected < 0 || greeting.swipes?.length !== greeting.variables.length ||
      selected >= greeting.variables.length || !isDeepStrictEqual(greeting.variables[selected], chat.variables))
      fail(path, 'inconsistent declarative greeting variables')
  }
}
const cardExtensions = record({ ...inertContainers, dsh_tavern:record({ openingSetup }, ['openingSetup']), talkativeness: scalar, fav: scalar, world: string,
  depth_prompt: record({ prompt: string, depth: number, role: string }) })
const bookEntry = record({ ...inertContainers,
  ...fields('id uid insertion_order order position depth probability selectiveLogic', scalar),
  ...fields('name comment content ref title group', string),
  ...fields('role displayIndex scanDepth sticky cooldown delay delayUntilRecursion groupWeight', scalar),
  ...fields('useProbability caseSensitive matchWholeWords excludeRecursion preventRecursion vectorized groupOverride useGroupScoring', scalar),
  ...fields('enabled disable constant selective case_sensitive use_regex', boolean),
  ...fields('keys secondary_keys key keysecondary primaryKeys secondaryKeys', list(string)), extensions: entryExtensions
}, ['content'])
const bookEntries = (value, path) => {
  if (Array.isArray(value)) return list(bookEntry)(value, path)
  if (!value || typeof value !== 'object') fail(path, 'expected worldbook entries')
  const out = {}
  for (const key of Object.keys(value)) {
    if (!/^\d+$/.test(key)) fail(path, 'unsupported worldbook entry key')
    out[key] = bookEntry(value[key], path + '.' + key)
  }
  return out
}
function book(value, path) {
  return record({ ...inertContainers, name: string, description: string, scan_depth: number, token_budget: number,
    recursive_scanning: boolean, entries: bookEntries, extensions: record({}), originalData: nullable(book) }, ['entries'])(value, path)
}
function languageNotes(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 100) fail(path, 'invalid language notes')
  const result = {}
  for (const key of Object.keys(value)) {
    if (!/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(key)) fail(path, 'invalid language code')
    result[key] = string(own(value, key), path + '.' + key)
  }
  return result
}
const staticV3 = { nickname: string, source: list(string), creation_date: integer, modification_date: integer,
  creator_notes_multilingual: languageNotes,
  assets: list(record({ type: oneOf('icon'), name: oneOf('main'), uri: oneOf('ccdefault:'), ext: oneOf('png') }, ['type', 'name', 'uri', 'ext'])) }
const cardData = record({ ...staticV3, ...inertContainers,
  ...fields('name description personality scenario first_mes mes_example creator_notes system_prompt post_history_instructions creator character_version', string),
  ...fields('alternate_greetings group_only_greetings tags', list(string)),
  character_book: nullable(book), extensions: cardExtensions
})
const cardDocument = record({ ...staticV3, ...inertContainers,
  ...fields('name description personality scenario first_mes mes_example creator_notes system_prompt post_history_instructions creator character_version spec', string),
  spec_version: string, data: cardData, character_book: nullable(book), extensions: cardExtensions,
  ...fields('alternate_greetings group_only_greetings tags', list(string))
})
const cardSnapshot = record({ ...inertContainers,
  ...fields('name path description personality scenario firstMessage exampleMessages systemPrompt postHistoryInstructions creatorNotes', string),
  ...fields('first_mes mes_example creator_notes system_prompt post_history_instructions creator character_version', string),
  ...fields('alternate_greetings group_only_greetings tags', list(string)),
  character_book: nullable(book), extensions: cardExtensions,
  kind: oneOf('dsh-tavern-character-workspace'), version: oneOf(1), meta: record({ name: string, path: string, fileName: string }),
  raw: cardDocument, data: cardData, worldBook: nullable(book)
})
function bookSource(value, path) {
  const kind = own(value, 'kind')
  const required = kind === 'card' ? ['kind', 'cardPath'] : kind === 'standalone' ? ['kind', 'path'] : ['kind', 'sources']
  return record({ kind: oneOf('card', 'standalone', 'merged'), cardPath: string, cardName: string, path: string, name: string, sources: list(bookSource) }, required)(value, path)
}
function bookBinding(value, path) {
  return record({ kind: oneOf('none', 'default', 'embedded', 'standalone', 'multiple'), source: nullable(bookSource), name: string, available: boolean,
    cardPath: string, path: string, books: list(bookBinding), sources: list(record({ kind: oneOf('embedded', 'standalone'), cardPath: string, path: string, available: boolean })) }, ['kind'])(value, path)
}
const mergedBookSources = list(record({ source: bookSource, name: string, entries: list(record({ originalUid: integer, uid: integer }, ['originalUid', 'uid'])) }, ['source', 'entries']))
const openingBook = record({ version: number, libraryDigest: string, source: nullable(bookSource), document: nullable(book),
  mergedSources: mergedBookSources, binding: bookBinding }, ['version', 'document'])
const checkpoint = record({ id: string, turn: number, beforeRevision: number, userText: string, committedAt: number,
  basedOn: record({ branchId: string, revision: number }), importMessageCount: number }, ['beforeRevision'])
const promptSnapshot = record({ schemaVersion: oneOf(1), text: string, version: string, rendered: string }, ['schemaVersion', 'text', 'version', 'rendered'])
const trace = record({ ...fields('frameId chatId branchId operationId', string), basedOnRevision: integer, turn: integer, cardSystemPromptSnapshot: promptSnapshot })
const sectionSource = record({ stage: oneOf('context-plan', 'player-input', 'preset'), sectionKind: string, index: integer, path: string, entryKey: string })
const sourceShape = record({ kind: oneOf('user', 'model', 'plugin'), plugin: oneOf('dsh-tavern', '@deepseek-ai/dsh-system-prompt', 'dsh-tavern-failed-turn-cleanup', 'dsh-tavern-regeneration-abort', 'dsh-tavern-surface-restore', 'dsh-tavern-regen'),
  provider: string, model: string,
  form: oneOf('foreground-frame', 'worldbook-snapshot', 'card-system-prompt-update', 'synthetic-trajectory', 'snapshot', 'session-prefix', 'instructions', 'catalog', 'notice', 'recall', 'relay'), summary: string, version: oneOf(1), trace,
  sections: list(record({ name: string, text: string, source: sectionSource }, ['name', 'text'])),
  worldbookSnapshot: record({ schemaVersion: integer, text: string, version: string, rendered: string })
}, ['kind'])
function source(value, path) {
  if (own(value, 'kind') === 'plugin' && ['compact', 'dsh-compaction-basic'].includes(own(value, 'plugin'))) {
    // Keep the model-visible summary marker, never the old device's operation IDs.
    const projected = record({ kind: oneOf('plugin'), plugin: oneOf('compact', 'dsh-compaction-basic') },
      ['kind', 'plugin'], ['compactionId', 'sourceCommandId'])(value, path)
    projected.plugin = 'compact'
    return projected
  }
  return sourceShape(value, path)
}
const block = record({ type: oneOf('text', 'reasoning'), text: string }, ['type', 'text'])
const messageShape = record({ id: string, role: oneOf('user', 'assistant', 'system'), content: list(block), source,
  turn: integer, step: integer, tavernRestoredSurfaceSeqs: list(integer) }, ['id', 'role', 'content'])
const inertNativeSources = new Set(['dsh-tavern-failed-turn-cleanup','dsh-tavern-regeneration-abort','dsh-tavern-surface-restore','dsh-tavern-regen'])
function message(value, path) {
  const out = messageShape(value,path)
  if (inertNativeSources.has(out.source?.plugin)) {
    if (out.source.kind !== 'plugin' || out.role !== 'user' || Object.keys(out.source).some(key=>!['kind','plugin'].includes(key))) fail(path, 'invalid inert native source envelope')
    if (out.source.plugin === 'dsh-tavern-regen') {
      if (!out.content.length || out.content.some(block=>block.type !== 'text')) fail(path, 'regeneration input must be inert text')
    } else if (out.content.length) fail(path, 'native cleanup/restore source must be an empty user tombstone')
  }
  return out
}
const surfaceOp = (value, path) => typeof value === 'string' ? oneOf('append')(value, path)
  : record({ op: oneOf('replace'), ...fields('startSeq endSeq start end', integer) }, ['op'])(value, path)
const intent = record({ surfaceOp, sourceEventSeqs: list(integer) })
const lifecycle = record({ turn: integer, step: integer }, ['turn', 'step'])
const usage = record({ ...fields('inputTokens outputTokens totalTokens cacheReadTokens cacheWriteTokens reasoningTokens', integer) }, ['inputTokens', 'outputTokens'])
// Error diagnostics are NOT story prose. Never copy provider message/stack or
// opaque request/header objects: emit a fixed display message and path warnings.
const failureCodes = oneOf('ABORTED','AUTH','RATE_LIMIT','SERVER','TIMEOUT','TRANSPORT','UNKNOWN','NO_ADAPTER','NO_MODEL','MODEL_NOT_FOUND','CONTEXT_WINDOW_EXCEEDED','CONTEXT_LENGTH_EXCEEDED','CONTEXT_OVERFLOW','EMPTY_RESPONSE','SAFETY','VALIDATION','INVALID_REQUEST','BAD_REQUEST','OVERLOADED','MAX_TOKENS','INVARIANT')
function failure(value,path) {
  const out = record({code:failureCodes,status:(value,path)=>{integer(value,path);return value>=100&&value<=599?value:fail(path,'unsupported HTTP status')},providerRetryAfterMs:integer},['code'],['message'])(value,path)
  out.message = 'Model request failed'
  if (Object.hasOwn(value,'message')) OMITTED.get(out).push({code:'TAVERN_MOBILE_SAVE_ERROR_TEXT_OMITTED',fieldPath:path+'.message',reason:'Provider diagnostic text replaced; it may contain request credentials'})
  return out
}
function cancelCause(value,path) {
  const out=record({kind:oneOf('user','parent','disposed','legacy','hook')},['kind'])(value,path)
  if(out.kind==='hook') out.reason='Canceled by hook'
  return out
}
function finish(value,path) {
  return own(value,'kind')==='error' || own(value,'kind')==='aborted'
    ? record({kind:oneOf('error','aborted'),failure},['kind','failure'])(value,path)
    : record({kind:oneOf('stop','max-tokens')},['kind'])(value,path)
}
function turnEndReason(value,path) {
  if(own(value,'kind')==='error') return record({kind:oneOf('error'),error:failure},['kind','error'])(value,path)
  if(own(value,'kind')==='aborted') return record({kind:oneOf('aborted'),reason:cancelCause},['kind','reason'])(value,path)
  return record({kind:oneOf('completed','blocked','max-tokens','interrupted','cancelled')},['kind'])(value,path)
}
function streamChunk(value, path) {
  const type = own(value, 'type')
  if (type === 'block-start') return record({ type: oneOf(type), index: integer, blockType: oneOf('text', 'reasoning') }, ['type', 'index', 'blockType'])(value, path)
  if (type === 'block-end') return record({ type: oneOf(type), index: integer, block }, ['type', 'index', 'block'])(value, path)
  if (type === 'usage') return record({ type: oneOf(type), usage }, ['type', 'usage'])(value, path)
  if (type === 'finish') {
    if (nonempty(own(value, 'replayState'))) fail(path, 'opaque provider replay state is not supported')
    return record({ type: oneOf(type), reason: finish }, ['type', 'reason'])(value, path)
  }
  fail(path, 'unsupported native stream chunk')
}
function streamRecord(value, path) {
  const type = own(value, 'type')
  if (type === 'chunk') return record({ type: oneOf(type), time: integer, chunk: streamChunk }, ['type', 'time', 'chunk'])(value, path)
  if (type !== 'text-chunks' && type !== 'reasoning-chunks') fail(path, 'unsupported native stream record')
  const result = record({ type: oneOf(type), time0: integer, index: integer, dt: list(integer), texts: list(string) }, ['type', 'time0', 'index', 'dt', 'texts'])(value, path)
  if (!result.texts.length || result.texts.length !== result.dt.length + 1 || !Number.isSafeInteger(result.time0 + result.dt.reduce((sum, dt) => sum + dt, 0))) fail(path, 'invalid timed stream run')
  return result
}
const modelSelection = record({ provider: string, model: string, reasoningEffort: string }, ['provider', 'model'])
const callConfig = record({ provider: string, model: string, reasoningEffort: string, temperature: number, maxTokens: integer, stop: list(string) }, ['provider', 'model'])
// These declarations are emitted by a supported static Tavern foreground
// request. They are NOT imported tool registrations. Never inspect/copy their
// description or parameter payloads (which may contain provider/user secrets).
// Tool events and tool-call content/stream blocks still fail the event allowlist
// for the entire save, so a declaration can be removed only from text-only history.
const staticForegroundToolNames = new Set([
  'tavern_read_skill_reference', 'tavern_read_variables',
  'tavern_recall_history', 'worldbook_search', 'tavern_read_script'
])
function requestHeader(value, path) {
  const tools = own(own(value, 'header'), 'tools')
  if (tools !== undefined) {
    if (!Array.isArray(tools) || tools.length > staticForegroundToolNames.size) fail(path + '.header.tools', 'unsupported tool declarations')
    const seen = new Set()
    for (let index = 0; index < tools.length; index++) {
      const tool = own(tools, String(index))
      const field = path + '.header.tools[' + index + ']'
      if (!tool || typeof tool !== 'object' || Array.isArray(tool) ||
          Object.keys(tool).some(key => !['name', 'description', 'parameters'].includes(key)) ||
          !['name', 'description', 'parameters'].every(key => Object.hasOwn(tool, key))) fail(field, 'unsupported built-in tool envelope')
      const name = own(tool, 'name')
      if (!staticForegroundToolNames.has(name) || seen.has(name)) fail(field + '.name', 'unknown or duplicate tool declaration')
      seen.add(name)
    }
  }
  const result = record({ header: record({ config: callConfig,
    adapterDefaults: record({ reasoningEffort: oneOf(true), maxTokens: oneOf(true) }) }, ['config'], ['tools']),
    reason: oneOf('initial', 'resume', 'change', 'series'), startsSeries: oneOf(true) }, ['header', 'reason'])(value, path)
  // Native V3 canonical headers must OMIT tools rather than carry tools: [].
  // The resumed host assembles fresh tools; archived schemas must not enable any.
  if (tools?.length) OMITTED.get(result.header).push({
    code: 'TAVERN_MOBILE_SAVE_STATIC_TOOL_DECLARATIONS_OMITTED',
    fieldPath: path + '.header.tools',
    reason: 'Known built-in declaration payloads excluded without reading descriptions/parameters; only text-only history is supported, tools are assembled by the destination host'
  })
  return result
}
// Title records are log-only native metadata, not model messages or plugin
// execution. Keep their own tagged source vocabulary separate from message.source.
const titleProvider = oneOf('session-title-first-prompt-llm')
const titleRoute = record({ provider: string, model: string }, ['provider', 'model'])
function titleSource(value, path) {
  return own(value, 'kind') === 'provider'
    ? record({ kind: oneOf('provider'), provider: titleProvider, model: titleRoute }, ['kind', 'provider'])(value, path)
    : record({ kind: oneOf('user', 'fallback') }, ['kind'])(value, path)
}
const redactedTitleRequestType = 'dsh-tavern/mobile-save-redacted-title-request-v1'
const redactedCompactionType = 'dsh-tavern/mobile-save-redacted-compaction-v1'
const eventSchemas = {
  'user/message': message,
  'assistant/message': record({ turn: integer, step: integer, message, stream: list(streamRecord), usage, interrupted: oneOf(true), tavernRestoredSurfaceSeqs:list(integer) }, ['turn', 'step', 'message']),
  'system/message': record({ turn: integer, step: integer, message, tavernRestoredSurfaceSeqs:list(integer) }, ['turn', 'step', 'message']),
  'turn/start': record({ turn: integer }, ['turn']),
  'turn/end': record({ turn: integer, reason: turnEndReason }, ['turn', 'reason']),
  'step/start': lifecycle, 'step/end': lifecycle,
  'agent/inbox/spliced': record({ target: oneOf('next-turn', 'next-step'), start: integer, removedCount: integer, inserted: list(message), outcome: oneOf('canceled') }, ['target', 'start', 'inserted']),
  'assistant/attempt': record({ turn: integer, step: integer, stream: list(streamRecord) }, ['turn', 'step', 'stream']),
  'request/header': requestHeader,
  'request/context': record({ provider: string, model: string, contextWindow: integer, systemPromptUpdate: oneOf('in-history') }, ['provider', 'model']),
  'model/selection': modelSelection,
  // Native ordinary Tavern sessions record this inert preset identity before
  // their first turn. Never import an arbitrary preset/plugin composition.
  'agent-preset/selected': record({ agentPreset: oneOf('tavern') }, ['agentPreset']),
  'session/title': record({ title: string, messageSeqs: list(integer), source: titleSource }, ['title', 'messageSeqs', 'source']),
  [redactedCompactionType]: record({ version: oneOf(1) }, ['version']),
  [redactedTitleRequestType]: record({ version: oneOf(1) }, ['version']),
  'session/end-seed': record({ inherited: oneOf(true) }),
  'dsh-tavern/required-session-patch-v1': record({version:oneOf(1),hostVersion:oneOf('0.1.5-rc.2')},['version','hostVersion'])
}
function event(value, path) {
  const base = record({ seq: integer, ts: number, time: integer, ignorable: oneOf(true), type: string, intent, surfaceOp, sourceEventSeqs: list(integer) }, ['seq', 'type'], ['data'])(value, path)
  if (['compaction/start', 'compaction/summary', 'compaction/end'].includes(base.type)) {
    if (base.intent !== undefined || base.surfaceOp !== undefined || base.sourceEventSeqs !== undefined) fail(path, 'compaction log must be log-only')
    // Preserve seq references; do not inspect summary call provenance/raw outputs.
    // The effective summary is already in the replacement user/message.
    base.type = redactedCompactionType
    base.ignorable = true
    base.data = { version: 1 }
    return base
  }
  if (base.type === redactedCompactionType && (base.ignorable !== true || base.intent !== undefined || base.surfaceOp !== undefined || base.sourceEventSeqs !== undefined)) fail(path, 'compaction marker must be ignorable and log-only')
  if (base.type === 'session/title-llm-request') {
    // Request logs are explicitly outside the backup boundary. Do NOT inspect
    // value.data, even its descriptor: it can contain prompts, routes or secrets.
    // Preserve every seq/time and inherited cut with a distinct inert marker,
    // never masquerade as a valid native title request or delete cited events.
    if (base.intent !== undefined || base.surfaceOp !== undefined || base.sourceEventSeqs !== undefined) fail(path, 'title request must be log-only')
    base.type = redactedTitleRequestType
    base.ignorable = true
    base.data = { version: 1 }
    OMITTED.get(base).push({ code: 'TAVERN_MOBILE_SAVE_TITLE_REQUEST_REDACTED',
      fieldPath: path + '.data', reason: 'Auxiliary title request log replaced without reading its contents; request prompts, messages and routing are not restored' })
    return base
  }
  if (base.type === redactedTitleRequestType && (base.ignorable !== true || base.intent !== undefined || base.surfaceOp !== undefined || base.sourceEventSeqs !== undefined)) fail(path, 'redacted title marker must be ignorable and log-only')
  if (!Object.hasOwn(eventSchemas, base.type)) fail(path + '.type', 'unsupported native event type ' + base.type)
  base.data = record({ data: eventSchemas[base.type] }, ['data'])(value, path).data
  const msg = base.type === 'user/message' ? base.data : base.data.message
  if (msg && !msg.id) fail(path, 'missing native message identity')
  if (msg && msg.role !== base.type.split('/')[0]) fail(path, 'native message role mismatch')
  const op = base.surfaceOp ?? base.intent?.surfaceOp
  if (op && typeof op === 'object') {
    const start = op.startSeq ?? op.start, end = op.endSeq ?? op.end
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= base.seq || end >= base.seq) fail(path, 'invalid surface replacement range')
  }
  return base
}
const presetSource = record({ ...fields('path entryKey identifier name', string), phase: oneOf('front', 'middle', 'back') })
const presetPhase = record({ entries: list(record({ id: string, name: string, role: oneOf('system', 'user', 'assistant'), content: string, source: presetSource }, ['id', 'role', 'content'])), text: string }, ['entries', 'text'])
const presetDiagnostic = record({ severity: oneOf('warning', 'error', 'info'), code: string, message: string, entryKeys: list(string) }, ['code', 'message'])
const draftPresetEntry = record({ id: string, name: string, order: integer, role: oneOf('system', 'user', 'assistant'), enabled: boolean,
  type: oneOf('text', 'material'), content: string, material: nullable(oneOf('character.description', 'character.personality', 'character.scenario', 'player.description', 'character.dialogueExamples', 'worldbook.before', 'worldbook.after')),
  source: record({ identifier: string, sourcePromptIndex: nullable(integer), marker: boolean, ...fields('injectionPosition injectionDepth injectionOrder', nullable(number)) }) }, ['id', 'role', 'type'])
const draftPreset = record({ schema: oneOf('dsh.preset.draft/v1'), title: string, sourceOrderGroup: integer,
  front: list(draftPresetEntry), middle: list(draftPresetEntry), back: list(draftPresetEntry), regex: emptyArray }, ['schema', 'front', 'middle', 'back'])
const inspectedPresetEntry = record({ ...fields('identifier name content entryKey', string), role: oneOf('system', 'user', 'assistant'),
  ...fields('enabled marker systemPrompt ordered forbidOverrides injectable', boolean),
  ...fields('injectionPosition injectionDepth injectionOrder sourcePromptIndex sourceOrderGroupIndex sourceOrderItemIndex', nullable(number)),
  edit: record({ promptPath: string, enabledPaths: list(string) }) }, ['identifier', 'content', 'role'])
const rawPresetPrompt = record({ ...fields('identifier name content', string), role: oneOf('system', 'user', 'assistant'),
  ...fields('enabled marker system_prompt forbid_overrides', boolean), ...fields('injection_position injection_depth injection_order', nullable(number)) }, ['identifier'])
const presetDocument = record({ prompts: list(rawPresetPrompt), prompt_order: list(record({ character_id: scalar,
  order: list(record({ identifier: string, enabled: boolean }, ['identifier', 'enabled'])) }, ['order'])),
  extensions: record({ ...inertContainers }), ...fields('temperature top_p frequency_penalty presence_penalty openai_max_context openai_max_tokens', number) }, ['prompts'])
const inspectedPreset = record({ ...fields('revision path title conversionStatus warning error', string),
  ...fields('valid recognized', boolean), ...fields('promptCount enabledCount regexCount enabledRegexCount orderGroupIndex', integer),
  dshPreset: nullable(draftPreset), conversionDiagnostics: list(presetDiagnostic), entries: list(inspectedPresetEntry), regexScripts: emptyArray, rootKeys: list(string) })
const staticPreset = record({ ...fields('presetPath presetName text digest', string), createdAt: integer,
  front: presetPhase, middle: presetPhase, back: presetPhase, sources: list(presetSource), regexScripts: emptyArray, regexSources: emptyArray,
  compatibilityPreset: inspectedPreset, compatibilityPresetDocument: presetDocument }, ['front', 'middle', 'back', 'text'])
const preparedBook = record({ schemaVersion: oneOf(2), turn: integer, branchId: string, revision: integer, mode: oneOf('keywords', 'skip', 'error'), refs: list(string),
  diagnostics: list(record({ ref: string, reason: string, stage: string, limit: scalar }, ['ref', 'reason'])) }, ['schemaVersion', 'mode', 'refs'])
const positiveInteger = (value, path) => integer(value, path) > 0 ? value : fail(path, 'expected positive safe integer')
function nativeTurnMap(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > 20000) fail(path, 'expected bounded native turn map')
  const result = {}
  for (const key of Object.keys(value)) {
    if (!/^[1-9][0-9]*$/.test(key) || !Number.isSafeInteger(Number(key))) fail(path, 'invalid logical turn key')
    result[key] = positiveInteger(own(value, key), path + '.' + key)
  }
  return result
}
// Pure presentation/context references: never import bodyEdit or request receipts.
const nativeAnchor = record({ turn: positiveInteger, input: integer, reply: integer }, ['turn', 'input', 'reply'])
const generationOverride = record({ ...fields('provider model reasoningEffort', string), maxTokens: positiveInteger }, ['provider', 'model'])
const generationCandidate = (value, path) => value === 'inherit' ? value : generationOverride(value, path)
const generationSettings = record({ schema: oneOf(1), foreground: nullable(generationOverride),
  candidate: nullable(generationCandidate), foregroundBase: nullable(generationOverride), updatedAt: number }, ['schema'])
const scriptText = (value, path) => {
  if (typeof value !== 'string' || value.length > MOBILE_SCRIPT_BYTE_LIMIT || Buffer.byteLength(value) > MOBILE_SCRIPT_BYTE_LIMIT)
    fail(path, 'expected bounded script text')
  return value
}
const mobileScriptSource = record({ version:oneOf(1), path:string, text:scriptText }, ['version','path','text'])
const committedScript = record({
  cursor:integer, initialCursor:integer, sourceOffset:integer, totalChunks:positiveInteger,
  scriptVersion:oneOf(0), chunkingVersion:oneOf('han-v1'), chunkSize:oneOf(500), title:string,
  prepared:oneOf(null), recalledChunkIds:list(string),
  lastReference:nullable(record({
    chunkId:string, order:integer, text:scriptText, userText:string, recalledAt:integer, chunkingVersion:oneOf('han-v1')
  }, ['chunkId','order','text','userText','recalledAt','chunkingVersion']))
}, ['cursor','initialCursor','sourceOffset','totalChunks','scriptVersion','chunkingVersion','title','prepared','recalledChunkIds','lastReference'])

function assertPinnedScript(value, current, layout, offsets) {
  const cursor = value.scriptState
  if (value.mode !== current.mode) fail('chat.mode', 'revision mode mismatch')
  if (value.mode !== 'script') return
  if (!cursor || !isDeepStrictEqual(value.mobileScriptSnapshot, current.mobileScriptSnapshot))
    fail('chat.mobileScriptSnapshot', 'missing or changed pinned script across revisions')
  const { chunks, title } = layout
  if (cursor.title !== title || cursor.totalChunks !== chunks.length || cursor.initialCursor >= chunks.length ||
      cursor.initialCursor !== current.scriptState.initialCursor || cursor.cursor < cursor.initialCursor ||
      cursor.cursor > chunks.length || cursor.sourceOffset !== offsets[cursor.cursor] ||
      cursor.recalledChunkIds.length > cursor.cursor - cursor.initialCursor)
    fail('chat.scriptState', 'inconsistent committed script cursor')
  // Candidates can advance or finish without consuming chunks. The recalled
  // sequence is a strictly increasing subset, not every chunk before cursor.
  const orders = new Map(chunks.map(chunk => [chunk.id, chunk.order]))
  let lastOrder = cursor.initialCursor - 1
  for (const id of cursor.recalledChunkIds) {
    const order = orders.get(id)
    if (order === undefined || order <= lastOrder || order >= cursor.cursor)
      fail('chat.scriptState.recalledChunkIds', 'invalid recalled chunk order')
    lastOrder = order
  }
  const last = cursor.lastReference
  // A recovered rollback may legitimately lack a previous excerpt. If there
  // is one, it must be exactly the most recently consumed immutable chunk.
  if (last && (lastOrder < cursor.initialCursor || last.order !== lastOrder ||
      chunks[lastOrder]?.id !== last.chunkId || chunks[lastOrder]?.text !== last.text))
    fail('chat.scriptState.lastReference', 'excerpt does not match the pinned script')
}

function state(input, path, shared) {
  const vars = (value, path) => openingVariables(value, path, shared)
  assertOpeningPlacement(input, path + '.messages.variables')
  const scripted = own(input, 'mode') === 'script'
  if (!scripted && ['scriptState','mobileScriptSnapshot'].some(field => nonempty(own(input, field))))
    fail(path + '.scriptState', 'unexpected script state outside a script game')
  return record({ mobileForkBoundary: record({schema:oneOf(1),messageCount:positiveInteger,turn:positiveInteger,atSeq:integer},['schema','messageCount','turn','atSeq']), id: string, sessionId: string, cardPath: string, cardName: string, mode: string,
  _storageRevision: number, title: string,
  guides: list(record({ id: string, text: string, createdAt: number }, ['id','text'])),
  userProfileEnabled: boolean, userProfileId: string, userProfileRevision: integer,
  userProfileContextSnapshot: string, cardContextRevision: integer,
  ...fields('createdAt updatedAt lastOpenedAt cardContextSnapshotVersion', number),
  ...fields('cardContextSnapshot cardContentDigest worldbookLibraryDigest preparedWorldBookContext', string),
  cardDefinitionSnapshot: nullable(cardSnapshot), openingWorldbookSnapshot: nullable(openingBook),
  runtimePresetSnapshot: nullable(staticPreset), runtimePresetPath: string,
  mobileGenerationSettings: nullable(generationSettings), generationConfigRevision: integer,
  preparedWorldBook: nullable(preparedBook), lastWorldBookRecall: nullable(preparedBook),
  ...(scripted ? { mobileScriptSnapshot:mobileScriptSource, scriptState:committedScript } : {}),
  variables: vars, mobileOpeningReview: record({ version:oneOf(1), digest:string, userName:string,
    values:(value,path) => openingJson(value,path,MOBILE_OPENING_VALUES_LIMIT,shared) }, ['version','digest','userName','values']),
  mvu: record({ enabled: oneOf(false) }, ['enabled']),
  regeneratedDshTurns: nativeTurnMap, suppressedDshTurns: list(positiveInteger),
  messages: list(record({ role: string, turn: number, text: string,
    nativeAnchor, mobileBodyProjection: oneOf(true),
    ...fields('sourceText projectionText sessionText displayText displayMode name', string),
    ...fields('ts swipeId', number), ...fields('native greeting hidden incomplete', boolean), swipes: list(string), variables: list(vars), displayParts: list(record({kind:oneOf('markdown','html'),text:string},['kind','text']))
  }, ['role', 'text'])),
  timeline: record({ schemaVersion: number, branchId: string, revision: number, updatedAt: number, checkpoints: list(checkpoint) })
}, ['id', 'sessionId', 'cardPath', 'mode', 'messages'])(input, path)
}
// Structural projection shared by the phone fork preparer. This is NOT a
// capability grant: that caller must validate live and historical static
// resources before and after projection, and must never publish from this alone.
// Unknown fields are not read, so old receipts/queues/credentials stay outside.
export function projectMobileForkChatState(input, { source = input, capabilities } = {}) {
  const result = state(input, '$.chat')
  const mode = own(source, 'mode')
  if (!['story','script'].includes(mode) || result.mode !== mode) fail('chat.mode', 'fork mode mismatch')
  if (mode === 'script') {
    const current = {
      mode,
      mobileScriptSnapshot:mobileScriptSource(own(source, 'mobileScriptSnapshot'), 'source.mobileScriptSnapshot'),
      scriptState:committedScript(own(source, 'scriptState'), 'source.scriptState')
    }
    const layout = layoutMobileScriptSnapshot(current.mobileScriptSnapshot)
    if (!layout) fail('chat.mobileScriptSnapshot', 'invalid pinned script source')
    capabilities.assertContent(current.mobileScriptSnapshot.text)
    const offsets = chunkOffsets(layout.chunks)
    assertPinnedScript(current, current, layout, offsets)
    assertPinnedScript(result, current, layout, offsets)
  }
  assertOpeningState(result, capabilities)
  if (mode === 'script' || result.mobileOpeningReview) projectPortablePlayerName(result, input, capabilities)
  else if (own(input, 'macroState') !== undefined) result.macroState = record({ userName: string, local: emptyObject, global: emptyObject })(own(input, 'macroState'), '$.chat.macroState')
  if (own(input, 'disabledWritingSkills') !== undefined) result.disabledWritingSkills = list(string)(own(input, 'disabledWritingSkills'), '$.chat.disabledWritingSkills')
  if (own(input, 'hiddenDshErrorTurns') !== undefined) result.hiddenDshErrorTurns = list(positiveInteger)(own(input, 'hiddenDshErrorTurns'), '$.chat.hiddenDshErrorTurns')
  return result
}

const payload = (value, path) => {
  if (own(value, 'kind') === 'png') return record({ kind: oneOf('png'), name: string, fileB64: pngBase64, b64: cardBase64 }, ['kind', 'fileB64'])(value, path)
  if (value?.kind !== 'text') fail(path, 'only JSON text or PNG card payloads are supported')
  const result = record({ kind: string, name: string, text: string }, ['kind', 'text'])(value, path)
  const document = cardDocument(parseJson(result.text, path + '.text'), path + '.text')
  if (!(document.data?.name || document.name)?.trim()) fail(path + '.text', 'missing portable card name')
  OMITTED.get(result).push(...collectWarnings(document))
  result.text = JSON.stringify(document)
  return result
}
function shape(input, path) {
  const shared = { chars:0, nodes:0 }
  const projectState = (value, path) => state(value, path, shared)
  return record({ chat: projectState, revisions: list(record({ revision: number, state:projectState }, ['revision', 'state'])),
  session: record({ header: record({ id: string, version: number, createdAt: integer, isSeeded: boolean, agentPreset: oneOf('tavern') }, ['id']), inheritedEventCount: number, events: list(event) }, ['header', 'events']),
  card: nullable(record({ path: string, payload }, ['payload'])),
  tavernVersion: string, exportedAt: number, warnings: list(record({ code: string, fieldPath: string, reason: string }, ['code', 'fieldPath', 'reason']))
}, ['chat', 'revisions', 'session'], ['manifest'])(input, path)
}

/** Project only reviewed fields; deliberately not a lossless desktop export. */
export function projectMobileGameSave(input, { capabilities } = {}) {
  if (capabilities?.declaration?.mode !== 'harmonyos-basic' || typeof capabilities.assertContent !== 'function') fail('capabilities', 'harmonyos-basic capabilities required')
  const revisions = own(input, 'revisions')
  if (!Array.isArray(revisions) || revisions.length > 400) fail('revisions', 'expected at most 400 revisions')
  for (const item of [own(input, 'chat'), ...revisions.map(row => own(row, 'state'))]) {
    for (const field of ['cardDefinitionSnapshot', 'openingWorldbookSnapshot', 'preparedWorldBook', 'runtimePresetSnapshot', 'cardContextSnapshot', 'preparedWorldBookContext']) {
      const content = own(item, field)
      if (content != null) capabilities.assertContent(content)
    }
  }
  const cardPayload = own(own(input, 'card'), 'payload')
  if (own(cardPayload, 'kind') === 'text') capabilities.assertContent(parseJson(own(cardPayload, 'text'), '$.card.payload.text'))
  if (own(cardPayload, 'kind') === 'png') validatePngPayload(cardPayload, capabilities)
  if (nonempty(own(input, 'script'))) fail('script', 'scripts are not portable on mobile')
  assertNoScene(input, capabilities)
  const projected = shape(input, '$')
  validateProjection(projected, input, capabilities)
  if (projected.session.header.version !== 3) {
    projected.warnings = [...(projected.warnings || []), { code: 'TAVERN_MOBILE_SAVE_LEGACY_SESSION', fieldPath: '$.session',
      reason: 'Legacy envelope retained as data; pinned Session restore requires external format migration' }]
  }
  projected.warnings = collectWarnings(projected)
  return projected
}

function parseJson(text, path) {
  try { if (typeof text !== 'string' || Buffer.byteLength(text) > 8 * 1024 * 1024) fail(path, 'JSON exceeds 8 MiB'); return JSON.parse(text) } catch { fail(path, 'invalid JSON') }
}

function own(value, key) {
  const descriptor = value && Object.getOwnPropertyDescriptor(value, key)
  if (descriptor && !Object.hasOwn(descriptor, 'value')) fail(key, 'accessor is not JSON')
  return descriptor?.value
}
const nonempty = value => value != null && value !== false && value !== '' &&
  (typeof value !== 'object' || Object.keys(value).length > 0)

function projectPortablePlayerName(value, raw, capabilities) {
  const macro = own(raw, 'macroState')
  if (macro === undefined) return
  // Only the name participates in rendering; never read the macro stores.
  const name = string(own(macro, 'userName'), 'chat.macroState.userName')
  if (!name.trim() || name.length > 80) fail('chat.macroState.userName', 'invalid player name')
  capabilities.assertContent(name)
  value.macroState = { userName:name, local:{}, global:{} }
  const warnings = OMITTED.get(value)
  if (warnings) OMITTED.set(value, warnings.filter(item => !item.fieldPath.endsWith('.macroState')))
}

function validateProjection(save, original, capabilities) {
  const { chat, revisions, session } = save
  const identity = (value, path) => /^[a-zA-Z0-9_-]{1,160}$/.test(string(value, path)) ? value : fail(path, 'invalid identity')
  identity(chat.id, '$.chat.id'); identity(chat.sessionId, '$.chat.sessionId')
  if (session.header.id !== chat.sessionId) fail('session.header.id', 'session identity mismatch')
  if (session.header.version !== undefined && ![2, 3].includes(session.header.version)) fail('session.header.version', 'unsupported native session version')
  resourcePath(chat.cardPath, 'chat.cardPath')
  if (save.card?.payload?.name !== undefined && (!save.card.payload.name || /[\\\/\0]/.test(save.card.payload.name))) fail('card.payload.name', 'expected a filename')
  if (save.card?.path !== undefined && save.card.path !== chat.cardPath) fail('card.path', 'card identity mismatch')
  if (!save.card?.payload && !chat.cardDefinitionSnapshot) fail('card', 'missing portable card')
  if (revisions.length > 400) fail('revisions', 'at most 400 revisions')
  const known = new Set()
  integer(chat._storageRevision, 'chat._storageRevision')
  for (const row of revisions) {
    integer(row.revision, 'revisions.revision')
    if (known.has(row.revision) || row.revision >= chat._storageRevision || row.revision !== row.state._storageRevision) fail('revisions', 'duplicate, future or inconsistent revision')
    if (known.size && row.revision < Math.max(...known)) fail('revisions', 'revisions must be ascending')
    known.add(row.revision)
  }
  const anchorTurns = mobileNativeTurnIndex(session.events)
  const nativeTurns = new Set(session.events.filter(event => event.type === 'turn/start').map(event => event.data.turn))
  if (!['story','script'].includes(chat.mode)) fail('chat.mode', 'unsupported portable game mode')
  const layout = chat.mode === 'script' ? layoutMobileScriptSnapshot(chat.mobileScriptSnapshot) : null
  if (chat.mode === 'script' && !layout) fail('chat.mobileScriptSnapshot', 'missing or invalid pinned text script')
  if (layout) capabilities.assertContent(chat.mobileScriptSnapshot.text)
  const offsets = layout && chunkOffsets(layout.chunks)
  for (const [index, value] of [chat, ...revisions.map(row => row.state)].entries()) {
    if(JSON.stringify(value.mobileForkBoundary)!==JSON.stringify(chat.mobileForkBoundary)) fail('chat.mobileForkBoundary','inconsistent inherited boundary across revisions')
    try { mobileForkBoundary(value) } catch { fail('chat.mobileForkBoundary','invalid inherited history boundary') }
    if(value.mobileForkBoundary){
      const boundary=value.mobileForkBoundary,tail=value.messages[boundary.messageCount-1]
      const ended=session.events.filter(event=>event.seq<=boundary.atSeq).findLast(event=>event.type==='turn/start'||event.type==='turn/end')
      if(boundary.messageCount>value.messages.length || tail?.role!=='assistant' || Number(tail.turn)!==boundary.turn ||
         boundary.atSeq>=session.events.length || ended?.type!=='turn/end' || ended.data?.reason?.kind!=='completed' ||
         ended.data.turn!==(value.regeneratedDshTurns?.[String(boundary.turn)]||boundary.turn)) fail('chat.mobileForkBoundary','invalid inherited history boundary')
    }
    assertPinnedScript(value, chat, layout, offsets)
    if (value.id !== chat.id || value.sessionId !== chat.sessionId || value.cardPath !== chat.cardPath) fail('revisions', 'state identity mismatch')
    if (value.timeline?.schemaVersion !== undefined && value.timeline.schemaVersion !== 1) fail('timeline.schemaVersion', 'unsupported timeline version')
    if ((value.guides || []).length > 20 || (value.guides || []).some(guide =>
      !guide.id || guide.id.length > 160 || !guide.text.trim() || guide.text.length > 2000) ||
      new Set((value.guides || []).map(guide=>guide.id)).size !== (value.guides || []).length) fail('guides', 'invalid bounded Guide snapshot')
    if ((value.userProfileContextSnapshot || '').length > 4096 || value.userProfileEnabled === true && !value.userProfileContextSnapshot?.trim()) fail('userProfileContextSnapshot', 'invalid local preference snapshot')
    capabilities.assertContent(value.guides || [])
    capabilities.assertContent(value.userProfileContextSnapshot || '')
    const regenerated = Object.entries(value.regeneratedDshTurns || {})
    if (new Set(regenerated.map(([, physical]) => physical)).size !== regenerated.length ||
      regenerated.some(([logical, physical]) => !nativeTurns.has(Number(logical)) || !nativeTurns.has(physical) || physical <= Number(logical))) fail('regeneratedDshTurns', 'invalid native turn mapping')
    const suppressed = value.suppressedDshTurns || []
    if (new Set(suppressed).size !== suppressed.length || suppressed.some(turn => !nativeTurns.has(turn))) fail('suppressedDshTurns', 'invalid native turn references')
    if (!checkMobileNativeAnchors(value, session.events, anchorTurns)) fail('nativeAnchor', 'invalid native anchor references')
    for (const msg of value.messages) {
      if (msg.mobileBodyProjection !== undefined && msg.role !== 'assistant') fail('mobileBodyProjection', 'only assistant bodies may force presentation')
      if (!['user', 'assistant'].includes(msg.role)) fail('chat.messages.role', 'unsupported story message role')
      if (msg.displayMode !== undefined && !['markdown', 'text', 'html'].includes(msg.displayMode)) fail('chat.messages.displayMode', 'unsupported story display mode')
      try {
        if (msg.displayMode === 'html') capabilities.assertContent(msg.displayText ?? msg.text)
        for (const part of msg.displayParts || []) if (part.kind === 'html') capabilities.assertContent(part.text)
      } catch { fail('chat.messages.displayMode', 'active HTML display is not supported') }
    }
    const raw = index === 0 ? original.chat : original.revisions[index - 1].state
    const mvu = own(raw, 'mvu')
    if (mvu !== undefined) capabilities.assertContent({ mvu })
    for (const key of ['scripts', 'plugins', 'tavern_helper', 'regexScripts', 'regex_scripts', 'TavernHelper_scripts', 'helperScripts', 'mvu_data', 'stat_data', 'javascript', 'ejs']) {
      const item = own(raw, key)
      if (item !== undefined) capabilities.assertContent({ [key]: item })
    }
    // No opaque runtime state is portable. Missing schema support is an error,
    // not a fabricated promise that rollback/continuation is lossless.
    for (const key of ['tavernPluginMetadata', 'tavernHelperScriptVariables', 'tavernScriptPrompts']) {
      if (nonempty(own(raw, key))) fail('chat.' + key, 'unsupported nonempty runtime snapshot')
    }
    assertOpeningState(value, capabilities)
    if (value.mode === 'script' || openingFormOf(value.cardDefinitionSnapshot)) projectPortablePlayerName(value, raw, capabilities)
    for (const cp of value.timeline?.checkpoints || []) {
      integer(cp.beforeRevision, 'checkpoint.beforeRevision')
      if (!known.has(cp.beforeRevision) || cp.beforeRevision >= value._storageRevision) fail('checkpoint.beforeRevision', 'missing or forward revision link')
    }
    for (const cp of own(own(raw, 'timeline'), 'checkpoints') || []) {
      if (nonempty(own(cp, 'importBefore'))) fail('checkpoint.importBefore', 'unsupported imported runtime checkpoint')
    }
    if (value.openingWorldbookSnapshot && value.openingWorldbookSnapshot.version !== 1) fail('openingWorldbookSnapshot.version', 'unsupported worldbook version')
  }
  for (const [index, row] of session.events.entries()) {
    const rawEvent = original.session.events[index]
    const rawMessage = row.type === redactedTitleRequestType ? undefined : row.type === 'user/message' ? own(rawEvent, 'data') : own(own(rawEvent, 'data'), 'message')
    const rawSource = own(rawMessage, 'source')
    if (rawSource) {
      // Check execution declarations, not arbitrary transport/config metadata.
      // Native source prose is inert; only execution declarations are denied.
      for (const key of ['scripts', 'plugins', 'javascript', 'ejs', 'mvu', 'stat_data', 'mvu_data',
        'tavern_helper', 'regex_scripts', 'regexScripts', 'TavernHelper_scripts', 'helperScripts']) {
        const value = own(rawSource, key)
        if (value !== undefined) capabilities.assertContent({ [key]: value })
      }
    }
    if (row.seq !== index) fail('session.events', 'native event sequence must be contiguous from zero')
    if (row.intent?.sourceEventSeqs?.some(seq => seq >= row.seq)) fail('session.events.intent', 'invalid native source sequence')
    const msg = row.type === 'user/message' ? row.data : row.data.message
    if (msg?.source?.kind === 'plugin' && !msg.source.plugin) fail('session.events.source', 'missing plugin identity')
    if (nonempty(own(rawSource, 'replayState'))) fail('session.events.source.replayState', 'opaque provider replay state is not supported')
    if (row.time !== undefined) {
      if (msg && (!row.surfaceOp || !msg.source)) fail('session.events', 'native message missing surfaceOp/source')
      if (row.type === 'assistant/message' && (!Array.isArray(row.data.stream) || msg.source.kind !== 'model' || !msg.source.provider || !msg.source.model)) fail('session.events', 'native assistant missing stream/provenance')
      if (!msg && (row.surfaceOp !== undefined || row.sourceEventSeqs !== undefined)) fail('session.events', 'surface metadata on log-only event')
    }
    if (row.sourceEventSeqs?.some(seq => seq >= row.seq)) fail('session.events.sourceEventSeqs', 'invalid source sequence')
  }
  if (session.inheritedEventCount !== undefined &&
    (!Number.isSafeInteger(session.inheritedEventCount) || session.inheritedEventCount < 0 || session.inheritedEventCount > session.events.length)) fail('session.inheritedEventCount', 'invalid inherited event count')
  const inbox = { 'next-turn': [], 'next-step': [] }
  for (const [index, event] of session.events.entries()) if (event.type === 'agent/inbox/spliced') {
    const { target, start, removedCount = 0, inserted } = event.data
    if (start > inbox[target].length || removedCount > inbox[target].length - start) fail('session.inbox', 'invalid inbox splice history')
    for (const [at, msg] of inserted.entries()) {
      if (msg.role !== 'user' || !(msg.source?.kind === 'user' || msg.source?.kind === 'plugin' && msg.source.plugin === 'dsh-tavern-regen')) fail('session.inbox', 'only static user or built-in regeneration inbox records are supported')
      const rawSource = own(original.session.events[index].data.inserted[at], 'source')
      for (const key of ['scripts', 'plugins', 'mvu', 'stat_data', 'mvu_data', 'tavern_helper', 'regex_scripts', 'regexScripts', 'TavernHelper_scripts', 'helperScripts', 'javascript', 'ejs']) {
        const value = own(rawSource, key)
        if (value !== undefined) capabilities.assertContent({ [key]: value })
      }
    }
    inbox[target].splice(start, removedCount, ...inserted.map(msg => msg.id))
  }
  if (Object.values(inbox).some(queue => queue.length)) fail('session.inbox', 'pending input must not be exported or replayed')
  if (session.header.version === 3) assertNativeSession(session)
  if (Buffer.byteLength(JSON.stringify(save)) > 150 * 1024 * 1024) fail('$', 'projection exceeds 150 MiB')
}

function assertNoScene(input, capabilities) {
  const scene = own(input, 'scene')
  if (!scene) return
  for (const item of own(scene, 'worldbooks') || []) {
    const content = own(item, 'content')
    capabilities.assertContent(parseJson(Buffer.isBuffer(content) ? content.toString('utf8') : content, 'scene.worldbooks'))
  }
  if (['files', 'worldbooks', 'attachments'].some(key => nonempty(own(scene, key)))) fail('scene', 'scene assets/archive references are not supported by this static subset')
}

/** Validate an import before resource preparation or native/session writes.
 * Export omits plugin stores without reading them; import rejects their presence.
 * Returns a detached allowlisted buildGameSave-shaped input (not a boolean).
 */
export function validateMobileGameSave(input, options = {}) {
  if (nonempty(own(input, 'plugins'))) fail('plugins', 'plugin content is not importable')
  return projectMobileGameSave(input, options)
}

const sha256 = value => createHash('sha256').update(value).digest('hex')
const zip = files => writeZipEntries([...files].map(([path, content]) => ({ path, content })), { readable: true, label: 'Mobile save' })

/** Original desktop ZIP/manifest format. Inventory is an optional manifest
 * extension; hashes detect corruption, NOT authenticity or encryption.
 */
export function buildMobileGameSave(input, { integrity = true, ...options } = {}) {
  const projected = projectMobileGameSave(input, options)
  const bytes = buildGameSave(projected)
  const files = readZipEntries(bytes)
  const manifest = parseJson(files.get('manifest.json').toString('utf8'), 'manifest')
  // v4 retains inherited fork guards; older phone readers reject rather than
  // silently dropping the boundary. Unmarked saves keep their v3 compatibility.
  // v2 adds local Guide/preference snapshots. Installed v25 rejects this
  // metadata version rather than silently dropping those fields.
  // v5 keeps the closed declarative v2 form and opening-only state.
  const card = projected.card?.payload
  const hasOpening = [projected.chat, ...projected.revisions.map(item => item.state)].some(item => openingFormOf(item.cardDefinitionSnapshot)) ||
    (card && readMobileOpeningSetup(cardAssetSource(card).card))
  manifest.mobileProjection = { version: projected.chat.mode === 'script' ? 6 : hasOpening ? 5 : projected.chat.mobileForkBoundary ? 4 : 3, warnings: projected.warnings }
  if (integrity) manifest.integrity = { algorithm: 'sha256', manifestSha256: sha256(JSON.stringify(manifest)),
    entries: [...files].filter(([path]) => path !== 'manifest.json').map(([path, data]) => ({ path, bytes: data.length, sha256: sha256(data) })) }
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)))
  return zip(files)
}

function checkInventory(files, manifest, requireIntegrity) {
  const inventory = manifest.integrity
  if (!inventory) { if (requireIntegrity) fail('integrity', 'missing integrity inventory'); return }
  if (inventory.algorithm !== 'sha256' || !Array.isArray(inventory.entries)) fail('integrity', 'invalid integrity inventory')
  const { integrity: ignored, ...base } = manifest
  if (sha256(JSON.stringify(base)) !== inventory.manifestSha256) fail('integrity', 'manifest integrity mismatch')
  const pending = new Set([...files.keys()].filter(path => path !== 'manifest.json'))
  for (const row of inventory.entries) {
    if (!row || !pending.delete(row.path)) fail('integrity', 'extra or duplicate integrity entry')
    const data = files.get(row.path)
    if (row.bytes !== data.length || row.sha256 !== sha256(data)) fail('integrity', 'entry integrity mismatch')
  }
  if (pending.size) fail('integrity', 'incomplete integrity inventory')
}

// The shared ZIP reader normalizes names and coalesces duplicates. Refuse
// ambiguous central-directory names first instead of validating a lossy Map.
function checkArchiveNames(input, { compressedLimit, expandedLimit, entryLimit, entryNames, exactLayout }) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (bytes.length > compressedLimit) fail('archive', 'archive exceeds ' + (compressedLimit / (1024 * 1024)) + ' MiB')
  let end = -1
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 65557); offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50 && offset + 22 + bytes.readUInt16LE(offset + 20) === bytes.length) { end = offset; break }
  }
  if (end < 0) fail('archive', 'invalid ZIP directory')
  const count = bytes.readUInt16LE(end + 10), centralSize = bytes.readUInt32LE(end + 12), centralStart = bytes.readUInt32LE(end + 16)
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || bytes.readUInt16LE(end + 8) !== count) fail('archive', 'multi-disk ZIP is unsupported')
  if (count === 0xffff || centralSize === 0xffffffff || centralStart === 0xffffffff) fail('archive', 'ZIP64 directory is unsupported')
  if (count > entryLimit || centralStart + centralSize !== end) fail('archive', 'invalid ZIP central directory size/count')
  const metadata = new Map(), ranges = []
  let offset = centralStart, expanded = 0
  function extra(start, length, boundary) {
    const limit = start + length
    if (limit > boundary) fail('archive', 'extra data crosses ZIP directory boundary')
    while (start < limit) {
      if (start + 4 > limit) fail('archive', 'invalid ZIP extra field')
      const id = bytes.readUInt16LE(start), size = bytes.readUInt16LE(start + 2)
      if (id === 1) fail('archive', 'ZIP64 extra field is unsupported')
      start += 4 + size
      if (start > limit) fail('archive', 'invalid ZIP extra field length')
    }
  }
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) fail('archive', 'invalid ZIP central directory')
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10), crc = bytes.readUInt32LE(offset + 16)
    const compressed = bytes.readUInt32LE(offset + 20), size = bytes.readUInt32LE(offset + 24)
    const nameLength = bytes.readUInt16LE(offset + 28), extraLength = bytes.readUInt16LE(offset + 30), commentLength = bytes.readUInt16LE(offset + 32)
    const attributes = bytes.readUInt32LE(offset + 38), fileType = (attributes >>> 16) & 0xf000
    const local = bytes.readUInt32LE(offset + 42), next = offset + 46 + nameLength + extraLength + commentLength
    if (bytes.readUInt16LE(offset + 34)) fail('archive', 'multi-disk ZIP entry is unsupported')
    if ((fileType !== 0 && fileType !== 0x8000) || (attributes & (0x08 | 0x10 | 0x40 | 0x400))) fail('archive', 'symlink/special external attributes are unsupported')
    if ((flags & ~0x080e) || ![0, 8].includes(method) || method === 0 && (flags & 0x06)) fail('archive', 'encrypted or unsupported ZIP flags/compression')
    if (compressed === 0xffffffff || size === 0xffffffff || local === 0xffffffff) fail('archive', 'ZIP64 entry is unsupported')
    if (next > end) fail('archive', 'entry exceeds central directory')
    expanded += size
    if (expanded > expandedLimit) fail('archive', 'expanded archive exceeds ' + (expandedLimit / (1024 * 1024)) + ' MiB')
    if (method === 0 && compressed !== size) fail('archive', 'invalid stored ZIP sizes')
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength), name = nameBytes.toString('utf8')
    if (!name || !Buffer.from(name, 'utf8').equals(nameBytes) || /[\\\x00-\x1f\x7f]/.test(name) || name.split('/').some(segment => !segment || segment === '.' || segment === '..') || metadata.has(name)) fail('archive', 'ambiguous archive member')
    if (entryNames && !entryNames.has(name)) fail('archive', 'unsupported archive member')
    extra(offset + 46 + nameLength, extraLength, next)
    if (local + 30 > centralStart || bytes.readUInt32LE(local) !== 0x04034b50) fail('archive', 'invalid local header or local crosses central directory')
    const localNameLength = bytes.readUInt16LE(local + 26), localExtraLength = bytes.readUInt16LE(local + 28)
    const dataStart = local + 30 + localNameLength + localExtraLength, dataEnd = dataStart + compressed
    if (dataEnd > centralStart) fail('archive', 'local payload crosses central directory')
    if (!bytes.subarray(local + 30, local + 30 + localNameLength).equals(nameBytes) || bytes.readUInt16LE(local + 6) !== flags || bytes.readUInt16LE(local + 8) !== method) fail('archive', 'local/central name, flags or compression mismatch')
    extra(local + 30 + localNameLength, localExtraLength, dataStart)
    for (const [at, expected] of [[14, crc], [18, compressed], [22, size]]) {
      const actual = bytes.readUInt32LE(local + at)
      if (actual !== expected && (!(flags & 8) || actual !== 0)) fail('archive', 'local/central CRC or size mismatch')
    }
    let localEnd = dataEnd
    if (flags & 8) {
      const matches = at => at + 12 <= centralStart && bytes.readUInt32LE(at) === crc && bytes.readUInt32LE(at + 4) === compressed && bytes.readUInt32LE(at + 8) === size
      if (dataEnd + 16 <= centralStart && bytes.readUInt32LE(dataEnd) === 0x08074b50 && matches(dataEnd + 4)) localEnd += 16
      else if (matches(dataEnd)) localEnd += 12
      else fail('archive', 'local data descriptor mismatches central directory')
    }
    metadata.set(name, { size, crc })
    ranges.push({ start: local, end: localEnd })
    offset = next
  }
  if (offset !== end) fail('archive', 'central directory count/size is not exact')
  ranges.sort((left, right) => left.start - right.start)
  for (let index = 1; index < ranges.length; index++) if (ranges[index - 1].end > ranges[index].start) fail('archive', 'overlapping ZIP local entry intervals')
  if (exactLayout && (!ranges.length || ranges[0].start !== 0 || ranges.at(-1).end !== centralStart ||
      ranges.slice(1).some((range, index) => range.start !== ranges[index].end))) fail('archive', 'unexpected data outside archive members')
  return metadata
}
export function readBoundedMobileZip(bytes, {
  compressedLimit = 50 * 1024 * 1024, expandedLimit = 150 * 1024 * 1024,
  entryLimit = 10000, entryNames, exactLayout = false
} = {}) {
  const metadata = checkArchiveNames(bytes, { compressedLimit, expandedLimit, entryLimit, entryNames, exactLayout })
  const files = readZipEntries(bytes, { expandedLimit })
  if (files.size !== metadata.size) fail('archive', 'central directory file count mismatch')
  let expanded = 0
  for (const [name, expected] of metadata) {
    const actual = files.get(name)
    expanded += actual?.length || 0
    if (expanded > expandedLimit) fail('archive', 'expanded archive exceeds ' + (expandedLimit / (1024 * 1024)) + ' MiB')
    if (!actual || actual.length !== expected.size || pngCrc(actual) !== expected.crc) fail('archive', 'actual decompressed CRC/size mismatch: ' + name)
  }
  return files
}

/** Reads/validates bytes only. No calls to desktop import, no registration or
 * disk writes. Legacy packages without inventory are accepted unless required.
 */
export function readMobileGameSave(bytes, { requireIntegrity = false, tavernVersion, ...options } = {}) {
  const files = readBoundedMobileZip(bytes)
  const manifest = parseJson(files.get('manifest.json')?.toString('utf8'), 'manifest')
  if (manifest?.format !== GAME_SAVE_FORMAT || manifest.formatVersion !== GAME_SAVE_FORMAT_VERSION) fail('manifest', 'unsupported save format')
  checkInventory(files, manifest, requireIntegrity)
  assertManifestFields(manifest)
  const contents = manifest.contents
  if (!contents || !Array.isArray(contents.revisions) || contents.revisions.length > 400) fail('manifest.contents', 'invalid revision inventory')
  if (contents.script || contents.plugins || contents.sceneImages || contents.attachments) fail('manifest.contents', 'script/plugin/scene assets are not importable')
  const expected = new Set(['manifest.json', 'chat/current.json', 'session/foreground.json'])
  if (contents.card === true) expected.add('card/payload.json')
  for (const revision of contents.revisions) {
    integer(revision, 'manifest.contents.revisions')
    const path = 'chat/revisions/' + revision + '.json'
    if (expected.has(path)) fail('manifest.contents.revisions', 'duplicate revision')
    expected.add(path)
  }
  for (const path of [...expected].filter(path => path.startsWith('chat/'))) {
    const packed = parseJson(files.get(path)?.toString('utf8'), path)
    if (!packed || typeof packed !== 'object' || Array.isArray(packed)) fail(path, 'invalid packed state')
    for (const value of Object.values(packed)) {
      if (value && typeof value === 'object' && Object.hasOwn(value, '$dshSaveBlob')) {
        const hash = value.$dshSaveBlob, blobPath = 'blobs/' + hash + '.json'
        if (Object.keys(value).length !== 1 || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || !files.has(blobPath) || sha256(files.get(blobPath)) !== hash) fail(path, 'invalid or corrupt blob reference')
        expected.add(blobPath)
      }
    }
  }
  for (const path of files.keys()) if (!expected.has(path)) fail(path, 'unsupported archive member')
  for (const path of expected) if (!files.has(path)) fail(path, 'missing archive member')
  const input = readGameSave(bytes, { tavernVersion })
  for (const key of ['plugins', 'script', 'scene']) if (input[key] === null) delete input[key]
  if (manifest.mobileProjection !== undefined) {
    const metadata = record({ version: oneOf(1, 2, 3, 4, 5, 6), warnings: shapeWarnings }, ['version', 'warnings'])(manifest.mobileProjection, 'manifest.mobileProjection')
    input.warnings = metadata.warnings
  }
  const projected = validateMobileGameSave(input, options)
  if (projected.chat.mode === 'script' && manifest.mobileProjection?.version !== 6) fail('manifest.mobileProjection', 'pinned script requires mobile projection v6')
  for (const [key, value] of Object.entries({ chatId: projected.chat.id, sessionId: projected.chat.sessionId, cardPath: projected.chat.cardPath, mode: projected.chat.mode })) {
    if (manifest.source?.[key] !== value) fail('manifest.source.' + key, 'source identity mismatch')
  }
  return { ...projected, manifest }
}

/** Explicit identity rewrite only; returns buildGameSave input, never carries
 * a now-stale manifest/inventory. The caller owns resource paths and persistence.
 * revisionMap maps disk revisions (including current); logical timeline revision
 * and trace.basedOnRevision are NOT disk revisions. Optional messageIdMap maps
 * exact native message IDs; no substring replacement or recursive key guessing.
 */
export function remapMobileGameSave(input, mapping, options = {}) {
  const save = validateMobileGameSave(input, options)
  const target = record({ chatId: string, sessionId: string, cardPath: string, branchId: string }, ['chatId', 'sessionId', 'cardPath'])(mapping, 'mapping')
  for (const key of ['chatId', 'sessionId', 'branchId']) if (target[key] !== undefined && !/^[a-zA-Z0-9_-]{1,160}$/.test(target[key])) fail('mapping.' + key, 'invalid identity')
  const old = { chatId: save.chat.id, sessionId: save.chat.sessionId, cardPath: save.chat.cardPath, branchId: save.chat.timeline?.branchId }
  const revisionMap = own(mapping, 'revisionMap'), messageIdMap = own(mapping, 'messageIdMap')
  if (revisionMap !== undefined && !(revisionMap instanceof Map)) fail('mapping.revisionMap', 'expected Map')
  if (messageIdMap !== undefined && !(messageIdMap instanceof Map)) fail('mapping.messageIdMap', 'expected Map')
  const revision = value => {
    if (!revisionMap) return value
    if (!revisionMap.has(value)) fail('mapping.revisionMap', 'missing disk revision')
    return integer(revisionMap.get(value), 'mapping.revisionMap')
  }
  const branch = object => { if (object?.branchId === old.branchId && target.branchId !== undefined) object.branchId = target.branchId }
  const card = object => { if (object?.cardPath === old.cardPath) object.cardPath = target.cardPath }
  for (const item of [save.chat, ...save.revisions.map(row => row.state)]) {
    item.id = target.chatId; item.sessionId = target.sessionId; item.cardPath = target.cardPath
    item._storageRevision = revision(item._storageRevision)
    if (item.cardDefinitionSnapshot?.path === old.cardPath) item.cardDefinitionSnapshot.path = target.cardPath
    const mapBookSource = source => {
      card(source)
      for (const child of source?.sources || []) mapBookSource(child)
    }
    const mapBinding = binding => {
      card(binding); mapBookSource(binding?.source)
      for (const child of binding?.books || []) mapBinding(child)
      for (const child of binding?.sources || []) card(child)
    }
    mapBookSource(item.openingWorldbookSnapshot?.source)
    for (const source of item.openingWorldbookSnapshot?.mergedSources || []) mapBookSource(source.source)
    mapBinding(item.openingWorldbookSnapshot?.binding)
    branch(item.timeline)
    branch(item.preparedWorldBook); branch(item.lastWorldBookRecall)
    for (const checkpoint of item.timeline?.checkpoints || []) {
      checkpoint.beforeRevision = revision(checkpoint.beforeRevision)
      branch(checkpoint.basedOn)
    }
  }
  for (const row of save.revisions) row.revision = revision(row.revision)
  save.session.header.id = target.sessionId
  if (save.card) save.card.path = target.cardPath
  for (const row of save.session.events) {
    const message = row.type === 'user/message' ? row.data : row.data.message
    if (messageIdMap?.has(message?.id)) message.id = string(messageIdMap.get(message.id), 'mapping.messageIdMap')
    else if (message) message.id = remapInitializationId(message, old, target)
    const trace = message?.source?.trace
    if (trace && trace.frameId === `foreground:${old.chatId}:${old.branchId}:${trace.operationId}`) {
      trace.frameId = `foreground:${target.chatId}:${target.branchId ?? old.branchId}:${trace.operationId}`
    }
    if (trace?.chatId === old.chatId) trace.chatId = target.chatId
    branch(trace)
  }
  // Re-check links/order after mapping; reject incomplete or collapsing maps.
  return validateMobileGameSave(save, options)
}

function resourcePath(value, path) {
  string(value, path)
  if (!value || value.startsWith('/') || /[\\\0:]/.test(value) || value.split('/').some(part => !part || part === '.' || part === '..')) fail(path, 'expected relative resource path without traversal')
}

// Preserve PNG bytes, not an image re-encoding. Only bounded chunk framing and
// CRCs are inspected: IDAT is never inflated, sharp is never loaded.
const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})
const pngCrc = data => {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(data)
  let value = 0xffffffff
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}
const boundedBase64 = (value, limit, path) => {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4 || value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) fail(path, 'invalid or oversized base64')
  const padding = value.indexOf('=')
  if (padding !== -1 && !['=', '=='].includes(value.slice(padding))) fail(path, 'invalid base64 padding')
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.length > limit) fail(path, 'invalid or oversized base64')
  return value
}
const pngBase64 = (value, path) => boundedBase64(value, 25 * 1024 * 1024, path)
const cardBase64 = (value, path) => boundedBase64(value, 8 * 1024 * 1024, path)
function validatePngPayload(payload, capabilities) {
  const encoded = pngBase64(own(payload, 'fileB64'), 'PNG.fileB64')
  const bytes = Buffer.from(encoded, 'base64')
  if (!isPng(bytes)) fail('PNG', 'invalid PNG signature')
  const cards = new Map()
  let offset = 8, chunks = 0, image = false, ended = false
  while (offset < bytes.length) {
    if (++chunks > 4096 || offset + 12 > bytes.length) fail('PNG', 'invalid PNG chunk framing')
    const size = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8), end = offset + 12 + size
    if (end > bytes.length || pngCrc(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) fail('PNG', 'invalid PNG chunk length/CRC')
    const body = bytes.subarray(offset + 8, end - 4)
    if (chunks === 1 && (type !== 'IHDR' || size !== 13)) fail('PNG', 'missing PNG header')
    if (type === 'IHDR') {
      if (chunks !== 1 || size !== 13) fail('PNG', 'duplicate or invalid PNG header')
      const width = body.readUInt32BE(0), height = body.readUInt32BE(4)
      if (!width || !height || width > 8192 || height > 8192 || width * height > 32 * 1024 * 1024) fail('PNG', 'PNG dimensions exceed avatar bounds')
    } else if (type === 'IDAT') image = true
    else if (type === 'IEND') {
      if (size !== 0 || !image || end !== bytes.length) fail('PNG', 'invalid PNG ending')
      ended = true
    } else if (type === 'tEXt') {
      const separator = body.indexOf(0), keyword = body.toString('latin1', 0, separator)
      if (separator < 0 || !['ccv3', 'chara'].includes(keyword) || cards.has(keyword)) fail('PNG', 'unsupported or duplicate PNG metadata')
      const b64 = cardBase64(body.toString('latin1', separator + 1), 'PNG.card')
      // Reuse the existing extractor/decoder, rather than introducing another
      // interpretation of CCv2/CCv3 card data or executing import preparation.
      const { card } = cardAssetSource({ kind: 'png', b64 })
      capabilities.assertContent(card)
      const checked = cardDocument(card, 'PNG.card')
      if (!(checked.data?.name || checked.name)?.trim()) fail('PNG.card', 'missing portable card name')
      assertPreservedCard(card, checked, 'PNG.card')
      cards.set(keyword, card)
    } else if (!['PLTE', 'tRNS', 'sRGB', 'gAMA', 'cHRM', 'pHYs'].includes(type)) fail('PNG', 'unsupported PNG chunk ' + type)
    offset = end
  }
  if (!ended || !cards.size) fail('PNG', 'missing PNG ending or embedded character card')
  const extracted = cardAssetSource({ kind: 'png', fileB64: encoded }).card
  const fallback = own(payload, 'b64')
  if (fallback !== undefined) {
    const decoded = cardAssetSource({ kind: 'png', b64: cardBase64(fallback, 'PNG.b64') }).card
    capabilities.assertContent(decoded)
    if (JSON.stringify(decoded) !== JSON.stringify(extracted)) fail('PNG.b64', 'PNG card/fallback mismatch')
  }
}
export function assertExactMobileCardDocument(raw, capabilities) {
  capabilities.assertContent(raw)
  const checked = cardDocument(raw, 'card.json')
  assertPreservedCard(raw, checked, 'card.json')
}
function assertPreservedCard(raw, checked, path) {
  if (!raw || typeof raw !== 'object') return
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(checked, key)) fail(path + '.' + key, 'unsupported embedded field would survive in original PNG bytes')
    if (typeof raw[key] === 'object' && raw[key] !== null) assertPreservedCard(raw[key], checked[key], path + '.' + key)
  }
}

const shapeWarnings = list(record({ code: string, fieldPath: string, reason: string }, ['code', 'fieldPath', 'reason']))
function collectWarnings(value) {
  const found = new Map()
  const add = row => {
    found.set(row.code + ':' + row.fieldPath, row)
    if (found.size > 1000) fail('warnings', 'too many excluded fields')
  }
  for (const row of value.warnings || []) add(row)
  function visit(item) {
    if (!item || typeof item !== 'object') return
    for (const row of OMITTED.get(item) || []) add(row)
    for (const [key, child] of Object.entries(item)) if (key !== 'warnings') visit(child)
  }
  visit(value)
  return [...found.values()]
}

function remapInitializationId(message, old, target) {
  const id = message.id
  if (id === 'tavern-system-head:' + old.sessionId) return 'tavern-system-head:' + target.sessionId
  if (id === nativeOpeningMessageId(old.chatId)) return nativeOpeningMessageId(target.chatId)
  const prefix = 'tavern-session-prefix:' + old.sessionId
  if (id === prefix || id === prefix + ':system-migration' || id.startsWith(prefix + ':revision-') && /^\d+$/.test(id.slice((prefix + ':revision-').length))) return 'tavern-session-prefix:' + target.sessionId + id.slice(prefix.length)
  // Recognize only the initializer's released source+ID contract, including a
  // seed inherited from a fork parent. Never infer identity from arbitrary text.
  const seed = /^tavern-seed-trajectory:v1:([a-zA-Z0-9_-]{1,160}):([123])$/.exec(id)
  if (seed && message.source?.version === 1 && (message.source.form === 'synthetic-trajectory' || message.source.kind === 'model' && message.source.provider === 'dsh-tavern' && message.source.model === 'synthetic-trajectory')) return `tavern-seed-trajectory:v1:${target.sessionId}:${seed[2]}`
  return id
}

function assertNativeSession(session) {
  integer(session.header.createdAt, 'session.header.createdAt')
  boolean(session.header.isSeeded, 'session.header.isSeeded')
  integer(session.inheritedEventCount, 'session.inheritedEventCount')
  if (!session.header.isSeeded && session.inheritedEventCount !== 0) fail('session.inheritedEventCount', 'unseeded session cannot inherit events')
  if (session.header.isSeeded && (session.events[session.inheritedEventCount]?.type !== 'session/end-seed' || session.events[session.inheritedEventCount]?.data.inherited !== true)) fail('session.inheritedEventCount', 'missing native inherited seed-cut marker')
  const surface = []
  for (const event of session.events) {
    integer(event.time, 'session.events.time')
    if (event.intent !== undefined || event.ts !== undefined) fail('session.events', 'legacy envelope mixed into native V3')
    if (event.type === 'model/selection' || event.type === 'request/header' || event.type === 'request/context') {
      const config = event.type === 'request/header' ? event.data.header.config : event.data
      if (!config.provider.trim() || !config.model.trim()) fail('session.events.config', 'missing provider/model')
    }
    if (event.type === 'session/title') {
      const seqs = event.data.messageSeqs
      if (new Set(seqs).size !== seqs.length || seqs.some(seq => seq >= event.seq || session.events[seq]?.type !== 'user/message')) fail('session.events.messageSeqs', 'title metadata must cite earlier user messages')
    }
    const msg = event.type === 'user/message' ? event.data : event.data.message
    if (!msg) continue
    if (!msg.source || !event.surfaceOp) fail('session.events', 'native message missing source/surface operation')
    if(event.data.tavernRestoredSurfaceSeqs?.some(seq=>seq>=event.seq || !['user/message','assistant/message','system/message'].includes(session.events[seq]?.type))) fail('session.events','invalid restored surface marker')
    if (event.sourceEventSeqs !== undefined && new Set(event.sourceEventSeqs).size !== event.sourceEventSeqs.length) fail('session.events','duplicate surface provenance')
    if (event.type === 'assistant/message' && event.sourceEventSeqs !== undefined &&
      (event.surfaceOp?.op !== 'replace' || !isTavernSurfaceEdit({eventAt:seq=>session.events[seq],header:session.header},event,surface,()=> 'tavern'))) fail('session.events', 'unverified assistant replacement provenance')
    if (event.surfaceOp === 'append') surface.push(event.seq)
    else {
      const op = event.surfaceOp
      if (op.startSeq === undefined || op.endSeq === undefined) fail('session.events.surfaceOp', 'native replacement requires startSeq/endSeq')
      const start = surface.indexOf(op.startSeq), end = surface.indexOf(op.endSeq)
      if (start < 0 || end < start) fail('session.events.surfaceOp', 'replacement must cite live surface nodes')
      if (surface.slice(start, end + 1).some(seq => !event.sourceEventSeqs?.includes(seq))) fail('session.events.sourceEventSeqs', 'replacement missing shadowed surface sources')
      surface.splice(start, end - start + 1, event.seq)
    }
  }
}

function assertManifestFields(manifest) {
  const known = (value, names, path) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'invalid manifest record')
    const allowed = new Set(names.split(' '))
    for (const key of Object.keys(value)) if (!allowed.has(key)) fail(path + '.' + key, 'unsupported manifest field')
  }
  known(manifest, 'format formatVersion tavernVersion exportedAt source contents integrity mobileProjection', 'manifest')
  known(manifest.source, 'chatId sessionId cardPath cardName title mode turns', 'manifest.source')
  known(manifest.contents, 'revisions card script sceneImages attachments plugins', 'manifest.contents')
  if (manifest.integrity) {
    known(manifest.integrity, 'algorithm manifestSha256 entries', 'manifest.integrity')
    for (const row of manifest.integrity.entries) known(row, 'path bytes sha256', 'manifest.integrity.entries')
  }
  if (manifest.mobileProjection) {
    known(manifest.mobileProjection, 'version warnings', 'manifest.mobileProjection')
    for (const row of manifest.mobileProjection.warnings || []) known(row, 'code fieldPath reason', 'manifest.mobileProjection.warnings')
  }
}
