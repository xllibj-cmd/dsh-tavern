import { createHash } from 'node:crypto'
import { sessionEvents } from './session-events.js'

// Phone-safe, read-only context overview. No model calls, no HTTP, no console:
// the meter prices the projected surface, attribution only follows provenance
// the plugin itself recorded on surface messages, and every view carries the
// sessionId + branch/revision + request identity + timestamp binding so a stale
// render can never be mistaken for the current one.
const READ_CAP_BYTES = 32 * 1024
const SECTIONS = Object.freeze([
  Object.freeze({ id: 'card', title: '人物卡快照' }),
  Object.freeze({ id: 'guide', title: '本局 Guide' }),
  Object.freeze({ id: 'preference', title: '长期偏好' }),
  Object.freeze({ id: 'worldbook', title: '静态世界书' }),
  Object.freeze({ id: 'preset', title: '本局预设' }),
  Object.freeze({ id: 'summary', title: '历史摘要/压缩' }),
  Object.freeze({ id: 'retained', title: '保留原文轮数' }),
  Object.freeze({ id: 'unclassified', title: '未分类' })
])
const SECTION_IDS = new Set(SECTIONS.map(section => section.id))
const STABLE_SECTION_SOURCES = Object.freeze({
  'tavern:character-card': 'card',
  'tavern:card-system-prompt': 'card',
  'tavern:user-preference': 'preference',
  'tavern:constant-worldbook': 'worldbook',
  'tavern:runtime-preset-front': 'preset',
  'tavern:runtime-preset-middle': 'preset',
  'tavern:runtime-preset-back': 'preset'
})

function str(value) {
  return typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
}

const error = code => Object.assign(new Error(code), { code })
const invalid = () => { throw error('MOBILE_CONTEXT_INVALID') }
const digestOf = value => createHash('sha256').update(value).digest('hex').slice(0, 16)
const finite = value => Number.isFinite(value) ? value : null

function bytesOf(text) {
  return Buffer.byteLength(str(text), 'utf8')
}

// Model-visible surface seqs. Live hosts expose session.surface.nodes; a folded
// fallback replays the same append/replace surfaceOp contract for detached logs.
function surfaceSeqs(session, events) {
  if (Array.isArray(session?.surface?.nodes)) return [...session.surface.nodes]
  const nodes = []
  for (const event of events) {
    const op = event?.surfaceOp
    if (op === undefined) continue
    if (op === 'append') { nodes.push(event.seq); continue }
    const start = op.startSeq ?? op.start, end = op.endSeq ?? op.end
    const from = nodes.indexOf(start), to = nodes.indexOf(end)
    if (from < 0 || to < from) continue
    nodes.splice(from, to - from + 1, event.seq)
  }
  return nodes
}

// The per-node projection rule of dsh-session's deriveEventMessage, read-only.
function messageOf(event) {
  if (event?.type === 'user/message') return event.data
  if (event?.type === 'system/message' || event?.type === 'assistant/message') {
    const message = event.data?.message
    return Array.isArray(message?.content) && message.content.length ? message : null
  }
  if (event?.type === 'tool/result') return event.data?.message ?? null
  return null
}

function textOf(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter(block => block?.type === 'text')
    .map(block => str(block.text)).join('')
}

// Align recorded frame sections against the body exactly like the desktop
// request-context view: sequential match, gaps stay unattributed, and any
// ambiguity keeps the whole message unclassified. Attribution is never guessed.
function frameParts(text, sections) {
  const parts = []
  let cursor = 0, aligned = true
  for (const section of sections) {
    const piece = typeof section?.text === 'string' ? section.text : ''
    if (!piece) continue
    const start = text.indexOf(piece, cursor)
    if (start < 0 || text.indexOf(piece, start + piece.length) >= 0) { aligned = false; break }
    if (start > cursor) parts.push({ section: 'unclassified', text: text.slice(cursor, start) })
    const slot = /^tavern:foreground:([a-zA-Z]+):\d+$/.exec(str(section.name))?.[1]
    parts.push({ section: slot === 'cardContext' ? 'card' : slot === 'guide' ? 'guide' : 'unclassified', text: piece })
    cursor = start + piece.length
  }
  if (!aligned) return null
  if (cursor < text.length) parts.push({ section: 'unclassified', text: text.slice(cursor) })
  return parts
}

function partsOf(message) {
  const source = message?.source
  const text = textOf(message)
  if (source?.compactionId !== undefined || ['compact','dsh-compaction-basic'].includes(source?.plugin)) return text ? [{ section: 'summary', text }] : []
  if (source?.plugin === 'dsh-tavern') {
    if (source.form === 'snapshot' || source.form === 'session-prefix') {
      // Released stable prefixes carry their text in source sections only.
      const sections = Array.isArray(source.sections) ? source.sections.filter(item => typeof item?.text === 'string' && item.text) : []
      if (!sections.length) return text ? [{ section: 'unclassified', text }] : []
      return sections.map(item => ({ section: STABLE_SECTION_SOURCES[str(item.name)] || 'unclassified', text: item.text }))
    }
    if (source.form === 'foreground-frame' && text) {
      const sections = Array.isArray(source.sections) ? source.sections : []
      const parts = sections.length ? frameParts(text, sections) : null
      return parts || [{ section: 'unclassified', text }]
    }
    return text ? [{ section: 'unclassified', text }] : []
  }
  if (!text) return []
  const kind = str(source?.kind)
  if (message.role === 'user' && (kind === '' || kind === 'user' || kind === 'human')) return [{ section: 'retained', text }]
  if (message.role === 'assistant' && (kind === '' || kind === 'model')) return [{ section: 'retained', text }]
  return [{ section: 'unclassified', text }]
}

function usageOf(record) {
  const usage = record?.usage ?? record?.response?.usage ?? record?.response?.finish?.usage
  const input = finite(Number(usage?.inputTokens ?? usage?.promptTokens))
  const output = finite(Number(usage?.outputTokens ?? usage?.completionTokens))
  const total = finite(Number(usage?.totalTokens))
  return input === null && output === null && total === null ? null : { inputTokens: input, outputTokens: output, totalTokens: total }
}

function targetModelOf(session, projections) {
  const previous = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
  let state
  try { state = projections?.stateOf(session, 'modelSelection') } catch { state = undefined }
  const target = state?.pending ?? previous?.config ?? state?.lastUsed ?? null
  return { previous, target: target && str(target.provider) && str(target.model) ? target : null }
}

function retainedVersion(parts) {
  const rounds = new Set(), turns = new Set()
  let messages = 0
  for (const part of parts) {
    messages++
    const turn = Number(part.turn)
    if (Number.isSafeInteger(turn) && turn > 0) turns.add(turn)
    if (part.role === 'assistant') rounds.add(part.turn)
  }
  return { messages, rounds: rounds.size, lastTurn: turns.size ? Math.max(...turns) : null }
}

function versionOf(id, chat, parts) {
  if (id === 'card') return {
    revision: Math.max(0, Number(chat.cardContextRevision) || 0),
    digest: str(chat.cardContextSnapshot) ? digestOf(chat.cardContextSnapshot) : null
  }
  if (id === 'guide') {
    const guides = Array.isArray(chat.guides) ? chat.guides : []
    return {
      count: guides.length,
      updatedAt: guides.reduce((latest, guide) => Math.max(latest, Number(guide?.createdAt) || 0), 0) || null,
      digest: guides.length ? digestOf(JSON.stringify(guides.map(guide => ({ id: guide?.id, text: guide?.text, createdAt: guide?.createdAt })))) : null
    }
  }
  if (id === 'preference') return {
    enabled: chat.userProfileEnabled === true,
    profileId: str(chat.userProfileId) || 'default',
    revision: Math.max(0, Number(chat.userProfileRevision) || 0)
  }
  if (id === 'worldbook') {
    const snapshot = chat.openingWorldbookSnapshot
    return snapshot ? { version: Number(snapshot.version) || null, digest: str(snapshot.libraryDigest) || null } : null
  }
  if (id === 'summary') {
    const state = chat.contextCompaction || null
    return { operationStatus: str(state?.operation?.status) || null, warning: str(state?.warning) || null, fragments: parts.length }
  }
  if (id === 'retained') return retainedVersion(parts)
  return { fragments: parts.length }
}

function textOfParts(parts) {
  return parts.map(part => part.text).filter(Boolean).join('\n\n')
}

function byteSlice(text, offset, cap) {
  const buffer = Buffer.from(text, 'utf8')
  if (offset < buffer.length && (buffer[offset] & 0xc0) === 0x80) throw error('MOBILE_CONTEXT_RANGE')
  let end = Math.min(buffer.length, offset + cap)
  while (end < buffer.length && end > offset && (buffer[end] & 0xc0) === 0x80) end--
  return { text: buffer.subarray(offset, end).toString('utf8'), bytes: end - offset }
}

/** Read-only phone overview of one session's model context. */
export function createMobileContextOverview(options = {}) {
  const readChat = options.readChat ?? options.chatForSession
  const sessionFor = options.sessionFor
  const llm = options.llm
  const meter = options.meter
  const projections = options.projections
  const requestLog = options.requestLog
  const now = typeof options.now === 'function' ? options.now : Date.now

  function sessionIdOf(input) {
    const sessionId = str(input?.sessionId).trim()
    if (!sessionId || sessionId.length > 128) invalid()
    return sessionId
  }

  async function modelOf(sessionId) {
    const chat = await readChat(sessionId)
    // A legacy chat document may predate its sessionId field; selector-scoped
    // readers already bind the row to the session.
    if (!chat || (str(chat.sessionId) !== '' && str(chat.sessionId) !== sessionId)) throw error('MOBILE_CONTEXT_SESSION')
    const session = sessionFor ? await sessionFor(sessionId) : null
    const events = sessionEvents(session)
    const bySeq = new Map(events.map(event => [event.seq, event]))
    const rows = []
    for (const seq of surfaceSeqs(session, events)) {
      const event = bySeq.get(seq)
      const message = event ? messageOf(event) : null
      if (!message) continue
      for (const part of partsOf(message)) {
        if (!part.text) continue
        rows.push({ ...part, seq, role: message.role, turn: Number(event?.data?.turn) || Number(event?.data?.message?.turn) || null })
      }
    }
    const parts = Object.fromEntries(SECTIONS.map(section => [section.id, []]))
    for (const row of rows) parts[row.section].push(row)
    const sections = SECTIONS.map(section => {
      const owned = parts[section.id]
      const text = textOfParts(owned)
      const estimatedTokens = owned.reduce((sum, part) =>
        sum + (meter?.estimateMessage ? meter.estimateMessage({ role: 'user', content: [{ type: 'text', text: part.text }] }) : 0), 0)
      return {
        id: section.id,
        title: section.title,
        present: owned.length > 0,
        fragments: owned.length,
        estimatedTokens,
        bytes: bytesOf(text),
        version: versionOf(section.id, chat, owned)
      }
    })
    return {
      chat, session, sections, parts,
      binding: {
        sessionId,
        chatId: str(chat.id),
        branchId: str(chat.timeline?.branchId) || null,
        revision: Math.max(0, Number(chat._storageRevision) || 0),
        generatedAt: now()
      }
    }
  }

  async function projectionOf(model, pendingMessages = []) {
    const { previous, target } = targetModelOf(model.session, projections)
    let info = null
    if (target && llm?.resolveModelInfo) {
      try { info = await llm.resolveModelInfo(target.provider, target.model) } catch { info = null }
    }
    const capacity = Number(info?.context?.contextWindow)
    const known = Number.isFinite(capacity) && capacity > 0
    const envelope = previous && target ? { ...previous, config: { ...previous.config, ...target } } : target ? { config: { ...target } } : undefined
    const measurement = meter && model.session ? meter.measure(model.session, envelope) : null
    const inputTokens = finite(Number(measurement?.totalTokens))
    const reservedOutputTokens = finite(Number(target?.maxTokens ?? info?.defaultMaxTokens)) ?? 0
    const projection = {
      basis: 'session-surface',
      sessionSeq: Number.isSafeInteger(Number(model.session?.seq)) ? model.session.seq : null,
      pendingMessages: pendingMessages.length,
      measurementKind: str(measurement?.baseline?.kind) || (inputTokens === null ? 'none' : 'unavailable'),
      inputTokens,
      reservedOutputTokens,
      remainingTokens: known && inputTokens !== null ? capacity - inputTokens - reservedOutputTokens : null,
      usedPercent: known && inputTokens !== null ? 100 * inputTokens / capacity : null,
      usage: measurement?.baseline?.kind === 'usage' ? usageOf({ usage: measurement.baseline.usage }) : null
    }
    return {
      projection,
      window: {
        known,
        provider: target ? str(target.provider) : null,
        model: target ? str(target.model) : null,
        contextWindow: known ? capacity : null,
        defaultMaxTokens: finite(Number(info?.defaultMaxTokens))
      }
    }
  }

  async function actualOf(model, sessionId) {
    if (!requestLog?.latestForSession) return null
    const record = await requestLog.latestForSession(sessionId, '', model.binding.chatId).catch(() => null)
    if (!record || record.unchanged === true) return record?.unchanged === true ? { requestId: record.id, unchanged: true } : null
    const config = record.request?.config
    return {
      requestId: str(record.id) || null,
      turn: finite(Number(record.turn)),
      step: finite(Number(record.step)),
      createdAt: finite(Number(record.createdAt)),
      status: str(record.status) || null,
      scope: str(record.scope) || null,
      task: str(record.task) || null,
      provider: str(config?.provider ?? record.request?.provider) || null,
      model: str(config?.model ?? record.request?.model) || null,
      usage: usageOf(record)
    }
  }

  async function overview(input = {}) {
    const sessionId = sessionIdOf(input)
    const pendingMessages = Array.isArray(input.pendingMessages) ? input.pendingMessages : []
    const model = await modelOf(sessionId)
    const { projection, window } = await projectionOf(model, pendingMessages)
    const actual = await actualOf(model, sessionId)
    return Object.freeze({
      ...model.binding,
      window,
      projection,
      actual,
      sources: model.sections
    })
  }

  async function sections(input = {}) {
    const sessionId = sessionIdOf(input)
    const model = await modelOf(sessionId)
    return Object.freeze({ ...model.binding, sections: model.sections })
  }

  async function readSection(input = {}) {
    const sessionId = sessionIdOf(input)
    const sectionId = str(input.sectionId)
    if (!SECTION_IDS.has(sectionId)) throw error('MOBILE_CONTEXT_SECTION')
    const offset = input.offset === undefined ? 0 : input.offset
    if (!Number.isSafeInteger(offset) || offset < 0) invalid()
    const model = await modelOf(sessionId)
    const text = textOfParts(model.parts[sectionId])
    const totalBytes = bytesOf(text)
    if (offset > totalBytes) throw error('MOBILE_CONTEXT_RANGE')
    const piece = byteSlice(text, offset, READ_CAP_BYTES)
    const truncated = offset + piece.bytes < totalBytes
    return Object.freeze({
      ...model.binding,
      sectionId,
      title: SECTIONS.find(section => section.id === sectionId).title,
      offset,
      bytes: piece.bytes,
      totalBytes,
      truncated,
      nextOffset: truncated ? offset + piece.bytes : null,
      readCapBytes: READ_CAP_BYTES,
      text: piece.text
    })
  }

  return Object.freeze({ overview, sections, readSection })
}
