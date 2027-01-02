import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { isNode, parseDocument, visit } from 'yaml'
import { dshOfficialEfforts, dshOfficialProvider, isDshOfficialModel } from '../contracts/agents.ts'
import { DomainError } from './utils.ts'
import { isModelId, jsonFile, readModelFile, record } from '../harnesses/models.ts'
const reasoningLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const baseThinkingLevels = ['off', 'minimal', 'low', 'medium', 'high']
const deepseekThinkingLevels = ['off', 'high']
const completionsApi = 'openai-completions'
const thinkingFormats = [
  'openai',
  'deepseek',
  'openrouter',
  'together',
  'zai',
  'qwen',
  'string-thinking',
  'ant-ling'
]
const compatFlags = [
  'supportsReasoningEffort',
  'requiresReasoningContentOnAssistantMessages',
  'requiresThinkingAsText',
  'requiresToolResultName',
  'requiresAssistantAfterToolResult',
  'supportsDeveloperRole',
  'supportsUsageInStreaming'
] as const
const providerId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value)
const effortId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(value)
const piAiData = 'dist/providers/data/'
const modelId = (value: unknown): value is string =>
  isModelId(value) && value.split('/').every((part) => part && part !== '.' && part !== '..')
const standardTags = new Set(
  ['str', 'int', 'float', 'bool', 'null', 'seq', 'map'].map((tag) => 'tag:yaml.org,2002:' + tag)
)
async function profile(root: string, name: string) {
  const text = await readModelFile(root, 'profiles/' + name + '/cordis.patch.yml')
  const entries = new Map<string, Record<string, unknown>>()
  if (!text) return entries
  try {
    const doc = parseDocument(text, { logLevel: 'silent' })
    if (doc.errors.length || doc.warnings.some((w) => w.code !== 'TAG_RESOLVE_FAILED'))
      return entries
    // Keep unknown tags inert while preserving keys so invalid tagged endpoints still fail closed.
    visit(doc, (_key, node) => {
      if (isNode(node) && node.tag && !standardTags.has(node.tag)) return doc.createNode(null)
    })
    const rows: unknown = doc.toJS({ maxAliasCount: 20 })
    if (Array.isArray(rows)) {
      for (const item of rows) {
        const { id, config } = record(item)
        if (id === 'agent-default-model' || id === 'llm-pi-ai') entries.set(id, record(config))
      }
    }
  } catch {
    /* An unreadable or unsupported profile supplies no overrides. */
  }
  return entries
}

async function profiles(root: string) {
  const [headless, desktop, web] = await Promise.all(
    ['headless', 'desktop', 'web'].map((name) => profile(root, name))
  )
  const configured = [headless, desktop]
    .map((entries) => entries.get('agent-default-model'))
    .find((settings) => modelId(settings?.model))
  return { ordered: [web, desktop, headless], configured }
}

function baseURL(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) return
  try {
    const url = new URL(value)
    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    )
      return value
  } catch {
    /* Keep only plain HTTP endpoints without embedded credentials. */
  }
}

const modalities = (input: unknown) =>
  Array.isArray(input) && input.every((mode) => mode === 'text' || mode === 'image')
    ? input
    : undefined
function validEffortWire(level: string, wire: unknown): wire is string | null {
  return (
    (level === 'off' && (wire === null || wire === '')) ||
    (typeof wire === 'string' &&
      wire.length > 0 &&
      wire.length <= 256 &&
      !/[\x00-\x1f\x7f]/.test(wire))
  )
}
function reasoningEfforts(
  value: unknown
): Record<string, string | null> | false | null | undefined {
  if (value === undefined) return undefined
  if (value === false) return false
  const levels: Record<string, string | null> = {}
  let hasThinking = false
  for (const [level, wire] of Object.entries(record(value))) {
    if (!reasoningLevels.includes(level) || !validEffortWire(level, wire)) return null
    if (level !== 'off') hasThinking = true
    // The native schema represents an off level with no wire value as null.
    levels[level] = wire === '' ? null : wire
  }
  // Null is an invalid declaration marker, distinct from an omitted setting.
  return hasThinking ? levels : null
}
type Compat = Partial<Record<(typeof compatFlags)[number], boolean>> & {
  thinkingFormat?: string
  maxTokensField?: 'max_tokens' | 'max_completion_tokens'
}
function compatProfile(value: unknown) {
  const source = record(value),
    compat: Compat = {}
  const { thinkingFormat, maxTokensField } = source
  if (typeof thinkingFormat === 'string' && thinkingFormats.includes(thinkingFormat))
    compat.thinkingFormat = thinkingFormat
  if (maxTokensField === 'max_tokens' || maxTokensField === 'max_completion_tokens')
    compat.maxTokensField = maxTokensField
  for (const key of compatFlags) {
    const flag = source[key]
    if (typeof flag === 'boolean') compat[key] = flag
  }
  return Object.keys(compat).length ? compat : undefined
}
function modelFields(value: unknown, allowCompletionsCompat: boolean) {
  const model = record(value)
  return {
    input: modalities(model.input),
    contextWindow: positiveInteger(model.contextWindow),
    maxTokens: positiveInteger(model.maxTokens),
    reasoningEfforts: reasoningEfforts(model.reasoningEfforts),
    ...(allowCompletionsCompat ? { compat: compatProfile(model.compat) } : {})
  }
}
function modelProfile(value: unknown, allowCompletionsCompat: boolean) {
  const model = record(value),
    id = typeof value === 'string' ? value : model.id
  return modelId(id) ? [{ id, ...modelFields(model, allowCompletionsCompat) }] : []
}
function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

type Route = {
  baseURL?: string
  api?: string
  reasoning?: string
  apiKeyEnv?: string
  models?: ReturnType<typeof modelProfile>
  modelOverrides?: Record<string, ReturnType<typeof modelFields>>
  compat?: ReturnType<typeof compatProfile>
  defaultInput?: ReturnType<typeof modalities>
  defaultContextWindow?: number
  defaultMaxTokens?: number
}
type ModelFields = ReturnType<typeof modelFields>
function mergeModel(target: ModelFields, patch: ModelFields) {
  if (patch.input !== undefined) target.input = patch.input
  if (patch.contextWindow !== undefined) target.contextWindow = patch.contextWindow
  if (patch.maxTokens !== undefined) target.maxTokens = patch.maxTokens
  if (patch.reasoningEfforts !== undefined) target.reasoningEfforts = patch.reasoningEfforts
  if (patch.compat) target.compat = { ...target.compat, ...patch.compat }
}
type ProviderState = { route: Route; invalidUrl: boolean; invalidModels: Set<string> }

function mergeModels({ route, invalidModels }: ProviderState, config: Record<string, unknown>) {
  const compatible = route.api === undefined || route.api === completionsApi
  if (!compatible) {
    delete route.compat
    for (const model of route.models ?? []) delete model.compat
    for (const model of Object.values(route.modelOverrides ?? {})) delete model.compat
  } else {
    const compat = compatProfile(config.compat)
    if (compat) route.compat = { ...route.compat, ...compat }
  }

  // Only a complete, valid replacement (including an explicit []) resets previous model errors.
  let replaced = false
  if (Array.isArray(config.models)) {
    const models = config.models.flatMap((value) => modelProfile(value, compatible))
    const complete =
      models.length === config.models.length &&
      models.every((model) => model.reasoningEfforts !== null)
    if (models.length || !config.models.length) {
      replaced = true
      route.models = models
      delete route.modelOverrides
      if (complete) invalidModels.clear()
      for (const model of models) if (model.reasoningEfforts === null) invalidModels.add(model.id)
    }
  }
  const patches = new Map<string, ModelFields>()
  for (const [id, value] of Object.entries(record(config.modelOverrides))) {
    if (!modelId(id)) continue
    const patch = modelFields(value, compatible)
    if (patch.reasoningEfforts === null) invalidModels.add(id)
    // A same-layer nonempty replacement wins over overrides, as in native DSH.
    if (replaced && route.models?.length) continue
    if (patch.reasoningEfforts !== undefined && patch.reasoningEfforts !== null)
      invalidModels.delete(id)
    if (Object.values(patch).some((field) => field !== undefined)) patches.set(id, patch)
  }
  if (!patches.size) return
  if (route.models?.length) {
    for (const model of route.models) {
      const patch = patches.get(model.id)
      if (patch) mergeModel(model, patch)
    }
  } else {
    const overrides: NonNullable<Route['modelOverrides']> = (route.modelOverrides ??=
      Object.create(null))
    for (const [id, patch] of patches) {
      if (overrides[id]) mergeModel(overrides[id], patch)
      else overrides[id] = patch
    }
  }
}

function providerRoutes(ordered: Awaited<ReturnType<typeof profiles>>['ordered']) {
  const states = new Map<string, ProviderState>()
  for (const entries of ordered) {
    for (const [provider, value] of Object.entries(record(entries.get('llm-pi-ai')?.providers))) {
      if (!providerId(provider)) continue
      const config = record(value)
      let state = states.get(provider)
      if (!state) {
        state = { route: {}, invalidUrl: false, invalidModels: new Set() }
        states.set(provider, state)
      }
      const { route } = state
      if (Object.hasOwn(config, 'baseURL') || Object.hasOwn(config, 'baseUrl')) {
        const endpoint = baseURL(config.baseURL ?? config.baseUrl)
        state.invalidUrl = !endpoint
        if (endpoint) route.baseURL = endpoint
      }
      if (providerId(config.api)) route.api = config.api
      if (typeof config.reasoning === 'string' && reasoningLevels.includes(config.reasoning))
        route.reasoning = config.reasoning
      if (
        typeof config.apiKeyEnv === 'string' &&
        /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(config.apiKeyEnv)
      )
        route.apiKeyEnv = config.apiKeyEnv
      mergeModels(state, config)
      const defaultInput = modalities(config.defaultInput)
      if (defaultInput?.length) route.defaultInput = defaultInput
      for (const key of ['defaultContextWindow', 'defaultMaxTokens'] as const) {
        const number = positiveInteger(config[key])
        if (number !== undefined) route[key] = number
      }
    }
  }
  // Keep blocked states private until every layer has been processed.
  const routes = new Map<string, Route>()
  const invalid = new Map<string, string>()
  for (const [provider, { route, invalidUrl, invalidModels }] of states) {
    const model = invalidModels.values().next().value
    if (invalidUrl)
      invalid.set(
        provider,
        'DeepSeek Harness 的提供方 ' +
          provider +
          ' 配置了不支持的 baseURL，已阻止调用以免凭据错投。'
      )
    else if (model)
      invalid.set(
        provider,
        'DeepSeek Harness 模型 ' +
          provider +
          '/' +
          model +
          ' 的 reasoningEfforts 配置无效。请核对档位及对应的取值。'
      )
    else routes.set(provider, route)
  }
  return { routes, invalid }
}

function modelSelection(
  model: string | null,
  effort: string | null,
  configured: Record<string, unknown> | undefined
) {
  const fallbackProvider = providerId(configured?.provider)
    ? configured.provider
    : dshOfficialProvider
  let provider = fallbackProvider,
    selected = modelId(configured?.model) ? configured.model : 'deepseek-flash'
  if (model !== null) {
    const slash = model.indexOf('/')
    if (slash !== -1) {
      provider = model.slice(0, slash)
      selected = model.slice(slash + 1)
    } else {
      selected = model
      if (isDshOfficialModel(model)) provider = dshOfficialProvider
    }
  }
  if (!providerId(provider) || !modelId(selected))
    throw new DomainError('DeepSeek Harness 的模型须为有效的模型 ID 或 provider/model。')
  const reasoningEffort =
    effort ??
    (provider === fallbackProvider &&
    selected === configured?.model &&
    effortId(configured?.reasoningEffort)
      ? configured.reasoningEffort
      : null)
  return { provider, model: selected, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

function modelSettings(route: Route | undefined, model: string) {
  return route?.models?.length
    ? route.models.find((entry) => entry.id === model)
    : route?.modelOverrides?.[model]
}

function completionsCompat(
  native: Compat | undefined,
  route: Route | undefined,
  model: Compat | undefined,
  builtinApi = completionsApi
) {
  const effectiveApi = route?.api ?? builtinApi
  if (effectiveApi === completionsApi) return { ...native, ...route?.compat, ...model }
}

function usesDeepseekToggleOnly(compat: Compat | undefined) {
  return compat?.thinkingFormat === 'deepseek' && compat.supportsReasoningEffort !== true
}

type BundledModel = {
  api: string
  reasoning: boolean
  compat?: Compat
  thinkingLevelMap?: Record<string, unknown>
}
async function piAiRoot(root: string) {
  try {
    const scope = join(await realpath(root), 'profiles', 'node_modules', '@earendil-works')
    if ((await realpath(scope)) !== scope) return null
    const packageRoot = join(scope, 'pi-ai'),
      installed = await realpath(packageRoot)
    if (installed === packageRoot) return installed
    // DSH can link this dependency to the npx install cache on which its profile was built.
    const defaultCache =
      process.platform === 'win32' && process.env.LOCALAPPDATA
        ? join(process.env.LOCALAPPDATA, 'npm-cache')
        : join(homedir(), '.npm')
    const cache = process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || defaultCache
    if (!isAbsolute(cache)) return null
    const [npx, key, ...suffix] = relative(await realpath(cache), installed).split(sep)
    return npx === '_npx' &&
      /^[a-f0-9]{16}$/i.test(key ?? '') &&
      suffix.join('/') === 'node_modules/@earendil-works/pi-ai'
      ? installed
      : null
  } catch {
    return null
  }
}

async function bundledCatalog(root: string | null, provider: string, route: Route | undefined) {
  const file = root ? await jsonFile(root, piAiData + provider + '.json') : {}
  const models = new Map<string, BundledModel>()
  let hasReasoning = false,
    uniformDeepseek = true
  for (const [protocol, entries] of Object.entries(file)) {
    if (!providerId(protocol)) continue
    for (const [key, value] of Object.entries(record(entries))) {
      const { id, api, reasoning, compat, thinkingLevelMap } = record(value)
      if (!modelId(id) || id !== key || typeof reasoning !== 'boolean') continue
      const builtinApi = providerId(api) ? api : protocol
      const map = record(thinkingLevelMap),
        nativeCompat = compatProfile(compat)
      const mapped = thinkingLevelMap === map
      const setting = modelSettings(route, id),
        declared = setting?.reasoningEfforts
      if (declared !== false && (reasoning || declared)) {
        hasReasoning = true
        if (
          declared ||
          mapped ||
          !usesDeepseekToggleOnly(
            completionsCompat(nativeCompat, route, setting?.compat, builtinApi)
          )
        )
          uniformDeepseek = false
      }
      if (!models.has(id) || builtinApi === route?.api)
        models.set(id, {
          api: builtinApi,
          reasoning,
          compat: nativeCompat,
          thinkingLevelMap: mapped ? map : undefined
        })
    }
  }
  return { models, uniformDeepseek: hasReasoning && uniformDeepseek }
}

type BundledCatalog = Awaited<ReturnType<typeof bundledCatalog>>
type EffortRange = { levels: string[]; advisory?: true }
function modelEfforts(
  provider: string,
  model: string,
  route: Route | undefined,
  catalog: BundledCatalog | undefined
): EffortRange | undefined {
  if (provider === dshOfficialProvider) return { levels: [...dshOfficialEfforts] }
  const setting = modelSettings(route, model)
  const declared = setting?.reasoningEfforts
  if (declared === false || declared === null) return { levels: [] }
  if (declared) return { levels: reasoningLevels.filter((level) => Object.hasOwn(declared, level)) }
  const bundled = catalog?.models.get(model)
  if (!bundled) {
    if (route?.models?.length && setting) return { levels: [] }
    // Sibling models can suggest picker choices without verifying the selected model.
    const suggest =
      !route?.models?.length &&
      catalog?.uniformDeepseek &&
      usesDeepseekToggleOnly(
        completionsCompat({ thinkingFormat: 'deepseek' }, route, setting?.compat)
      )
    return suggest ? { levels: deepseekThinkingLevels, advisory: true } : undefined
  }
  if (!bundled.reasoning) return { levels: [] }
  const compat = completionsCompat(bundled.compat, route, setting?.compat, bundled.api)
  const mapping = bundled.thinkingLevelMap
  if (!mapping) {
    const format = compat?.thinkingFormat
    if (compat?.supportsReasoningEffort === false && (format === undefined || format === 'openai'))
      return { levels: [] }
    return { levels: usesDeepseekToggleOnly(compat) ? deepseekThinkingLevels : baseThinkingLevels }
  }
  // pi-ai treats missing base levels as supported and requires explicit extended mappings.
  const levels = reasoningLevels.filter((level) => {
    const wire = mapping[level]
    return wire !== null && (baseThinkingLevels.includes(level) || wire !== undefined)
  })
  return { levels }
}

export {
  profile,
  providerId,
  profiles,
  modelSelection,
  modelEfforts,
  providerRoutes,
  bundledCatalog,
  piAiRoot,
  reasoningLevels,
  modelId
}
