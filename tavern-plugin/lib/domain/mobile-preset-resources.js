import { createHash } from 'node:crypto'
import { createMobileCapabilities } from './mobile-capabilities.js'
import { previewPresetConversion } from './preset-conversion-preview.js'

const capabilities = createMobileCapabilities('harmonyos-basic')

function error(code, message, cause) {
  return Object.assign(new Error(message), { code, ...(cause ? { cause } : {}) })
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function activeTextEntries(preview) {
  return ['front', 'middle', 'back'].flatMap(phase => (preview.phases?.[phase] || []))
    .filter(entry => entry?.enabled === true && entry.type === 'text')
}

function summaryOf(preview, digest, document) {
  return Object.freeze({
    title: preview.title,
    valid: preview.valid === true,
    recognized: preview.recognized === true,
    status: preview.status,
    digest,
    orderGroups: preview.orderGroups || [],
    selectedOrderGroupIndex: preview.selectedOrderGroupIndex,
    selectedOrderGroupLabel: preview.selectedOrderGroupLabel || '',
    phases: Object.fromEntries(['front', 'middle', 'back'].map(phase => [phase, {
      count: preview.phaseStats?.[phase]?.count || 0,
      enabledCount: preview.phaseStats?.[phase]?.enabledCount || 0,
      textCharacters: preview.phaseStats?.[phase]?.textCharacters || 0
    }])),
    summary: preview.summary || null,
    diagnostics: preview.diagnostics || [],
    regex: { count: Math.max(preview.regexCount || 0, Array.isArray(document.extensions?.regex_scripts) ? document.extensions.regex_scripts.length : 0), enabled: preview.summary?.enabledRegexRows || 0, applied: false },
    modelSettings: 'ignored'
  })
}

/** Phone presets are static prompt text only. Regex and preset model settings stay
 * inert data in the source file and are never projected or executed. */
export function inspectMobilePreset(text, filename = '未命名预设.json', options = {}) {
  const source = typeof text === 'string' ? text : ''
  const digest = createHash('sha256').update(source).digest('hex')
  const orderGroupIndex = integer(options.orderGroupIndex)
  const preview = previewPresetConversion(source, filename, orderGroupIndex === null ? {} : { orderGroupIndex })
  if (options.orderGroupIndex !== undefined && orderGroupIndex === null) {
    throw error('MOBILE_PRESET_INVALID', '预设顺序组编号无效')
  }
  if (orderGroupIndex !== null && !preview.orderGroups.some(group => group.index === orderGroupIndex)) {
    throw error('MOBILE_PRESET_INVALID', '预设不包含所选顺序组')
  }
  if (preview.valid !== true) throw error('MOBILE_PRESET_INVALID', preview.error || '预设不是有效的 JSON 文件')
  if (preview.recognized !== true) throw error('MOBILE_PRESET_INVALID', '预设没有可运行的 SillyTavern prompts 结构')
  if (preview.diagnostics.some(item => item.severity === 'error')) {
    const first = preview.diagnostics.find(item => item.severity === 'error')
    throw error('MOBILE_PRESET_INVALID', '预设结构未通过检查：' + first.message, Object.assign(new Error(first.message), { code: first.code }))
  }
  const document = JSON.parse(source)
  const active = activeTextEntries(preview)
  if (active.length === 0) throw error('MOBILE_PRESET_CAPABILITY', '所选预设没有启用的提示词条目')
  try {
    // Disabled and unselected entries may later be enabled: validate the entire
    // prompt collection, not just the chosen order group's active text.
    for (const entry of document.prompts || []) {
      capabilities.assertContent({ name: entry.name || '', role: entry.role || '', content: entry.content || '' })
      for (const match of String(entry.content || '').matchAll(/{{([\s\S]*?)}}/g)) {
        if (!/^(?:user|char)$/i.test(match[1].trim())) throw new Error('不支持的预设宏：' + match[1].trim())
      }
    }
    for (const [key, value] of Object.entries(document.extensions || {})) {
      if (key === 'regex_scripts') continue // Inert definitions, never projected.
      if (key === 'SPreset') {
        if (!value || typeof value !== 'object' || Object.keys(value).some(k => k !== 'RegexBinding') ||
            !value.RegexBinding || Object.keys(value.RegexBinding).some(k => k !== 'regexes') || !Array.isArray(value.RegexBinding.regexes)) throw new Error('未知 SPreset 扩展')
        continue
      }
      throw new Error('未知预设扩展：' + key)
    }
    for (const key of ['scripts', 'plugins', 'javascript', 'ejs', 'mvu']) if (Object.hasOwn(document, key)) capabilities.assertContent({ [key]: document[key] })
  } catch (cause) {
    throw error('MOBILE_PRESET_CAPABILITY', '预设包含动态或未知内容：' + String(cause?.message || cause), cause)
  }
  return summaryOf(preview, digest, document)
}

export function mobilePresetDigest(text) {
  return createHash('sha256').update(String(text ?? '')).digest('hex')
}
