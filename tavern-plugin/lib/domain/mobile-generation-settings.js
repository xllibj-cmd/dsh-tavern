import { normalizeBackgroundModel } from './background-model-selection.js'

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function error(message, code) {
  return Object.assign(new Error(message), { code: code || 'MOBILE_GENERATION_SETTINGS_INVALID' })
}

export function normalizeGenerationOverride(value) {
  if (value === null || value === undefined) return null
  const input = object(value)
  if (Object.keys(input).some(key => !['provider', 'model', 'reasoningEffort', 'maxTokens'].includes(key))) throw error('生成设置包含未知字段')
  const provider = text(input.provider), model = text(input.model)
  if (!provider || !model) throw error('模型配置缺少供应商或模型')
  const reasoningEffort = text(input.reasoningEffort)
  const maxTokens = input.maxTokens
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)) throw error('输出长度必须是正整数')
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}) }
}

export function normalizeGenerationSettings(raw) {
  if (raw === null || raw === undefined) return null
  const input = object(raw)
  if (input.schema !== 1) throw error('生成设置版本不受支持')
  const foreground = normalizeGenerationOverride(input.foreground)
  let candidate = null
  if (input.candidate === 'inherit') candidate = 'inherit'
  else candidate = normalizeGenerationOverride(input.candidate)
  return { schema: 1, foreground, candidate, ...(input.foregroundBase ? { foregroundBase: normalizeGenerationOverride(input.foregroundBase) } : {}), updatedAt: Number(input.updatedAt) || 0 }
}

export async function validateGenerationOverride({ value, catalog, resolveModelInfo }) {
  const selection = normalizeGenerationOverride(value)
  if (!selection) return null
  if (!catalog.some(group => group.provider === selection.provider && group.models.some(model => model.id === selection.model))) {
    throw error('所选模型不可用', 'MOBILE_GENERATION_MODEL_UNAVAILABLE')
  }
  const info = await resolveModelInfo(selection.provider, selection.model)
  const efforts = info?.reasoning?.efforts || []
  if (selection.reasoningEffort !== undefined && !efforts.some(item => item.id === selection.reasoningEffort)) {
    throw error('所选推理强度不可用')
  }
  const contextWindow = Number(info?.context?.contextWindow)
  if (selection.maxTokens !== undefined) {
    if (!Number.isFinite(contextWindow) || contextWindow <= 0) throw error('该模型未公开上下文窗口，不能自定义输出长度')
    if (selection.maxTokens > contextWindow) throw error('输出长度不能超过模型上下文窗口')
  }
  return selection
}

export function readGenerationSettings({ chat, defaultSelection, legacyCandidate }) {
  const stored = normalizeGenerationSettings(chat?.mobileGenerationSettings)
  const fallback = stored?.foregroundBase || normalizeBackgroundModel(defaultSelection)
  const foreground = stored?.foreground || fallback
  const legacy = normalizeBackgroundModel(legacyCandidate)
  let candidateMode = 'inherit', candidateSource = 'foreground'
  let candidate = foreground
  if (stored?.candidate === 'inherit') {
    candidate = foreground
  } else if (stored?.candidate) {
    candidateMode = 'override'; candidateSource = 'mobile'; candidate = stored.candidate
  } else if (legacy) {
    candidateMode = 'legacy'; candidateSource = 'background'; candidate = legacy
  }
  return {
    schema: 1,
    revision: Number(chat?.generationConfigRevision) || 0,
    foreground: { default: fallback, override: stored?.foreground || null, effective: foreground },
    candidate: { mode: candidateMode, source: candidateSource, override: stored?.candidate || null, effective: candidate },
    preset: {
      path: chat?.runtimePresetSnapshot?.presetPath || '',
      name: chat?.runtimePresetSnapshot?.presetName || '',
      digest: chat?.runtimePresetSnapshot?.digest || ''
    }
  }
}

export function applyGenerationConfig(config, settings) {
  if (!config || typeof config !== 'object' || !settings) return config
  const next = { ...config }
  if (settings?.provider) next.provider = settings.provider
  if (settings?.model) next.model = settings.model
  if (settings?.reasoningEffort !== undefined) next.reasoningEffort = settings.reasoningEffort
  else delete next.reasoningEffort
  if (settings?.maxTokens !== undefined) next.maxTokens = settings.maxTokens
  else delete next.maxTokens
  return next
}
