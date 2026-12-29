import { homedir } from 'node:os'
import { isAbsolute, join, parse } from 'node:path'
import { type ReasoningOptions } from '../contracts/agents.ts'
import { isEffortId, isModelId, jsonFile, record } from '../harnesses/models.ts'
import type { Catalog } from './types.ts'
import { commonEfforts, helpChoices, helpOption } from './help.ts'

const userConfig = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
const dynamicModelAlias = /^(?:sonnet|opus|haiku|fable|best|default|opusplan|inherit)$/i

function splitContextWindow(model: string) {
  const suffix = model.match(/\[1m\]$/i)?.[0] ?? ''
  return { base: model.slice(0, model.length - suffix.length), suffix }
}

const capabilityModelKey = (model: string) => splitContextWindow(model.trim()).base.toLowerCase()
const officialClaudeFamilies = 'opus|sonnet|haiku|fable|mythos'
const bedrockPrefix = /^(?:.*\/)?(?:[a-z0-9-]+\.)*anthropic\./i
const vertexPrefix = /^.*\/models\//i
const officialMajorMinor = new RegExp(
  `^(claude-(?:${officialClaudeFamilies})-\\d{1,2}(?:-\\d{1,2})?|claude-3(?:-\\d{1,2})?-(?:${officialClaudeFamilies}))$`,
  'i'
)
const officialClaudeFamilyPrefix = new RegExp(
  `(?:^|[^a-z0-9])(claude-(?:${officialClaudeFamilies})-\\d{1,2}(?:-\\d{1,2})?|claude-3(?:-\\d{1,2})?-(?:${officialClaudeFamilies}))(?=$|[-@:\\[])`,
  'gi'
)
const reversedClaudeFamilyPrefix = new RegExp(
  `(?:^|[^a-z0-9])claude-\\d{1,2}(?:-\\d{1,2})?-(${officialClaudeFamilies})(?=$|[-@:\\[])`,
  'gi'
)
const legacyOfficialModelFragment =
  /claude-3(?:-(?:5-(?:sonnet|haiku)|7-sonnet)|-(?:opus|sonnet|haiku))/gi
const officialFamilyToken = new RegExp(`(?:^|[^a-z])(${officialClaudeFamilies})(?=$|[^a-z])`, 'gi')
const knownCatalogModels = new Set([
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-haiku',
  'claude-3-5-sonnet',
  'claude-3-5-haiku',
  'claude-3-7-sonnet',
  'claude-opus-4-0',
  'claude-sonnet-4-0',
  'claude-opus-4-1',
  'claude-sonnet-4-5',
  'claude-haiku-4-5',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'claude-opus-4-7',
  'claude-sonnet-5',
  'claude-mythos-5-2'
])
const bareOfficialFamily = new RegExp(`^(?:${officialClaudeFamilies})$`, 'i')
const officialDotVersion = new RegExp(
  `(claude-(?:(?:${officialClaudeFamilies})-)?\\d{1,2})\\.(\\d{1,2})(?=$|[-@:\\[])`,
  'gi'
)
const officialZeroMinor = new RegExp(
  `^(claude-(?:(?:${officialClaudeFamilies})-)?\\d{1,2})-0(?=$|-)`,
  'i'
)
const zeroOrOmittedMinorPattern = new RegExp(
  `^claude-(?:(?:${officialClaudeFamilies})-\\d{1,2}|3-(?:${officialClaudeFamilies}))$`,
  'i'
)

function normalizeClaudeModelText(model: string) {
  return capabilityModelKey(model).replace(officialDotVersion, '$1-$2')
}

function stripZeroMinor(canonical: string) {
  return canonical.replace(officialZeroMinor, '$1')
}

const versionedCustomClaudePrefix =
  /^(?:.*\/)?(?:(?:[a-z0-9-]+\.)*anthropic\.)?(claude-(?:[a-z]+-\d{1,2}(?:[-.]\d{1,2})?|\d{1,2}(?:[-.]\d{1,2})?-[a-z]+))(?=$|[-@:\[])/i

function customClaudeBase(model: string) {
  const normalized = capabilityModelKey(model)
  if (canonicalClaudeModel(normalized)) return null
  const match = normalized.match(versionedCustomClaudePrefix)
  if (!match) return null
  return match[1].replace(/(\d+)\.(\d{1,2})(?=$|-)/, '$1-$2')
}

function sameOfficialOrExact(a: string | null, b: string | null) {
  if (!a || !b) return false
  if (a === b) return true
  const ca = canonicalClaudeModel(a),
    cb = canonicalClaudeModel(b)
  if (ca !== null && cb !== null && stripZeroMinor(ca) === stripZeroMinor(cb)) return true
  if (bareOfficialFamily.test(a) && matchesAliasFamily(b, a.toLowerCase())) return true
  if (bareOfficialFamily.test(b) && matchesAliasFamily(a, b.toLowerCase())) return true
  const ba = customClaudeBase(a),
    bb = customClaudeBase(b)
  return ba !== null && ba === bb
}

function canonicalClaudeModel(model: string) {
  const normalized = normalizeClaudeModelText(model)
  const isBedrock = bedrockPrefix.test(normalized)
  let stem = isBedrock
    ? normalized.replace(bedrockPrefix, '')
    : normalized.replace(vertexPrefix, '')
  if (isBedrock) stem = stem.replace(/-v\d+(?::\d+)?$/, '')
  stem = stem.replace(/(?:[-@]\d{8}|-latest)$/, '')
  const match = stem.match(officialMajorMinor)
  return match ? match[1] : null
}

function unconfirmedClaudeVariantFamilies(model: string) {
  const normalized = normalizeClaudeModelText(model)
  const families = new Set<string>()
  if (canonicalClaudeModel(normalized)) return families
  for (const match of normalized.matchAll(officialClaudeFamilyPrefix)) families.add(match[1])
  for (const match of normalized.matchAll(reversedClaudeFamilyPrefix)) families.add(match[1])
  for (const match of normalized.matchAll(legacyOfficialModelFragment)) {
    const family = match[0].split('-').at(-1)?.toLowerCase()
    if (family) families.add(family)
  }
  if (/claude/i.test(normalized)) {
    for (const match of normalized.matchAll(officialFamilyToken))
      families.add(match[1].toLowerCase())
  }
  return families
}

const envEnabled = (value: unknown) =>
  typeof value === 'string' && /^(?:1|true|yes|on)$/i.test(value.trim())
const thirdPartyProviders = ['BEDROCK', 'VERTEX', 'FOUNDRY', 'MANTLE'] as const
const anthropicProviders = ['ANTHROPIC_AWS', 'ANTHROPIC_GOOGLE_CLOUD', 'ANTHROPIC_GCP'] as const
const aliasNames = ['fable', 'opus', 'sonnet', 'haiku'] as const

export const claudeEnvironmentVariables = [
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'CLAUDE_CODE_EFFORT_LEVEL',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_CUSTOM_MODEL_OPTION',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES',
  ...[...thirdPartyProviders, ...anthropicProviders].map(
    (provider) => 'CLAUDE_CODE_USE_' + provider
  ),
  ...aliasNames.flatMap((alias) => [
    'ANTHROPIC_DEFAULT_' + alias.toUpperCase() + '_MODEL',
    'ANTHROPIC_DEFAULT_' + alias.toUpperCase() + '_MODEL_SUPPORTED_CAPABILITIES'
  ])
] as const

function matchesAliasFamily(canonical: string, alias: string): boolean {
  const target = canonicalClaudeModel(canonical) ?? capabilityModelKey(canonical)
  if (alias === 'default' || alias === 'inherit') return canonicalClaudeModel(canonical) !== null
  if (alias === 'opusplan')
    return matchesAliasFamily(canonical, 'opus') || matchesAliasFamily(canonical, 'sonnet')
  const family = alias === 'best' ? 'opus' : alias
  return (
    target === family ||
    target.startsWith('claude-' + family + '-') ||
    (/^claude-3(?:-[57])?-/.test(target) && target.endsWith('-' + family))
  )
}

function aliasAffectsTarget(
  alias: string,
  targetCanonical: string,
  targetFamilies: Set<string>,
  reverseAliases: Set<string>
) {
  if (alias === 'default' || alias === 'inherit') return true
  const targets = [targetCanonical, ...targetFamilies]
  if (alias === 'opusplan')
    return (
      targets.some((t) => matchesAliasFamily(t, 'opusplan')) ||
      reverseAliases.has('opus') ||
      reverseAliases.has('sonnet')
    )
  if (alias === 'best')
    return targets.some((t) => matchesAliasFamily(t, 'best')) || reverseAliases.has('opus')
  return targets.some((t) => matchesAliasFamily(t, alias)) || reverseAliases.has(alias)
}

function providerType(env: NodeJS.ProcessEnv): 'anthropic' | 'third-party' | 'unknown' {
  const thirdParty = thirdPartyProviders.some((provider) =>
    envEnabled(env['CLAUDE_CODE_USE_' + provider])
  )
  const anthropic = anthropicProviders.some((provider) =>
    envEnabled(env['CLAUDE_CODE_USE_' + provider])
  )
  if (thirdParty && anthropic) return 'unknown'
  return thirdParty ? 'third-party' : 'anthropic'
}

export function claudeEfforts(help: string): string[] {
  const option = helpOption(help, '--effort')
  if (!option) return []
  const levels = helpChoices(option, isEffortId)
  return levels.length ? levels : [...commonEfforts]
}

function clampedEffort(requested: unknown, levels: string[], order: string[]) {
  const rank = typeof requested === 'string' ? order.indexOf(requested) : -1
  return rank < 0
    ? null
    : (order.slice(0, rank + 1).findLast((level) => levels.includes(level)) ?? null)
}

// Only publish model IDs and effort values. Settings may contain unrelated credentials.
async function workspaceCatalog(
  claude: Catalog,
  workspace: string | undefined,
  session?: { model: string | null }
) {
  const root = userConfig()
  const absolute = isAbsolute(root) && (process.platform !== 'win32' || parse(root).root.length > 1)
  const settings = await Promise.all([
    workspace || absolute ? jsonFile(root, 'settings.json') : record({}),
    ...(workspace
      ? [
          jsonFile(workspace, '.claude/settings.json'),
          jsonFile(workspace, '.claude/settings.local.json')
        ]
      : [])
  ])
  const models = new Set<string>(claude.models)
  function add(id: unknown) {
    if (isModelId(id)) models.add(id)
  }
  const env = Object.assign(Object.create(null), ...settings.map((s) => record(s.env)), process.env)
  const provider = providerType(env)
  const useCapabilityDeclarations = provider === 'third-party' && claude.cliEfforts.length > 0
  const aliases = new Map<string, string>(),
    overrides = new Map<string, string>()
  const capabilities = new Map<string, Set<string>>()
  function collectCapabilities(key: string, model: string) {
    const declaration = env[key + '_SUPPORTED_CAPABILITIES']
    const capabilityKey = capabilityModelKey(model)
    if (
      useCapabilityDeclarations &&
      typeof declaration === 'string' &&
      capabilityKey &&
      !capabilities.has(capabilityKey)
    )
      capabilities.set(
        capabilityKey,
        new Set(
          declaration
            .toLowerCase()
            .split(',')
            .map((s) => s.trim())
        )
      )
  }
  for (const alias of aliasNames) {
    const key = 'ANTHROPIC_DEFAULT_' + alias.toUpperCase() + '_MODEL'
    const id = env[key]
    if (isModelId(id)) {
      aliases.set(alias, id)
      add(id)
      collectCapabilities(key, alias)
      collectCapabilities(key, id)
    }
  }
  add(env.ANTHROPIC_CUSTOM_MODEL_OPTION)
  if (isModelId(env.ANTHROPIC_CUSTOM_MODEL_OPTION))
    collectCapabilities('ANTHROPIC_CUSTOM_MODEL_OPTION', env.ANTHROPIC_CUSTOM_MODEL_OPTION)
  const picker = record(settings[0].modelPicker)
  for (const row of Array.isArray(picker.options) ? picker.options : []) add(row?.model)
  let configured: unknown = env.ANTHROPIC_DEFAULT_MODEL
  for (const s of settings) {
    if (isModelId(s.model)) configured = s.model
    if (Array.isArray(s.availableModels)) s.availableModels.forEach(add)
    for (const [key, value] of Object.entries(record(s.modelOverrides))) {
      add(key)
      add(value)
      if (isModelId(key) && isModelId(value)) overrides.set(key, value)
    }
    Object.keys(record(s.modelSettings)).forEach(add)
  }
  if (isModelId(env.ANTHROPIC_MODEL)) configured = env.ANTHROPIC_MODEL
  add(configured)
  add(session?.model)
  const effortOrder = [...new Set([...commonEfforts, ...claude.cliEfforts])]
  const envEffort = env.CLAUDE_CODE_EFFORT_LEVEL
  const providerDefaultEffort = typeof envEffort === 'string' && /^(?:auto|unset)$/i.test(envEffort)
  const environmentEffort = effortOrder.includes(envEffort) ? envEffort : null
  function resolveModel(model: string) {
    const target = aliases.get(model) ?? model
    const { base: baseModel, suffix } = splitContextWindow(target)
    const override = overrides.get(baseModel) ?? baseModel
    const { base: baseDeployment, suffix: deploymentSuffix } = splitContextWindow(override)
    return {
      target,
      baseModel,
      baseDeployment,
      deployed: baseDeployment + (suffix || deploymentSuffix)
    }
  }
  type SettingsIdentity = {
    canonical: string | null
    ambiguous: boolean
    alias: string | null
    conflictCanonicals: Set<string> | null
    variantFamilies: Set<string>
    unconfirmedReverseSources: Set<string>
    hasDatedOverrideConflict: boolean
    hasReverseOverride: boolean
  }
  const emptyFamilies = new Set<string>()
  function settingsIdentity(rawName: string): SettingsIdentity {
    const base = splitContextWindow(rawName.trim()).base
    if (!base)
      return {
        canonical: null,
        ambiguous: false,
        alias: null,
        conflictCanonicals: null,
        variantFamilies: emptyFamilies,
        unconfirmedReverseSources: emptyFamilies,
        hasDatedOverrideConflict: false,
        hasReverseOverride: false
      }
    const lower = base.toLowerCase()
    const aliased = aliases.get(lower) ?? base
    const aliasedBase = splitContextWindow(aliased).base
    if (dynamicModelAlias.test(aliasedBase))
      return {
        canonical: null,
        ambiguous: true,
        alias: aliasedBase.toLowerCase(),
        conflictCanonicals: null,
        variantFamilies: emptyFamilies,
        unconfirmedReverseSources: emptyFamilies,
        hasDatedOverrideConflict: false,
        hasReverseOverride: false
      }
    const normalized = capabilityModelKey(aliased)
    const dateKey = (name: string) => (customClaudeBase(name) ? name : name.replace(/-\d{8}$/, ''))
    const fallbackCanonical = dateKey(normalized)
    const ownFamilies = canonicalClaudeModel(aliased)
      ? emptyFamilies
      : unconfirmedClaudeVariantFamilies(aliased)
    const reverseSources = new Set<string>()
    const reverseVariantFamilies = new Set<string>()
    const datedReverseKeys = new Set<string>()
    for (const [sourceKey, targetValue] of overrides) {
      if (dynamicModelAlias.test(splitContextWindow(sourceKey).base)) continue
      const targetKey = capabilityModelKey(targetValue)
      const sourceCanonical = canonicalClaudeModel(sourceKey)
      const resolvedSource = sourceCanonical ?? capabilityModelKey(sourceKey)
      if (targetKey === normalized) {
        reverseSources.add(resolvedSource)
        if (!sourceCanonical)
          for (const family of unconfirmedClaudeVariantFamilies(sourceKey))
            reverseVariantFamilies.add(family)
      } else if (dateKey(targetKey) === fallbackCanonical) {
        datedReverseKeys.add(resolvedSource)
        datedReverseKeys.add(targetKey)
        if (!sourceCanonical)
          for (const family of unconfirmedClaudeVariantFamilies(sourceKey))
            reverseVariantFamilies.add(family)
      }
    }
    const hasReverseOverride = reverseSources.size > 0 || datedReverseKeys.size > 0
    if (reverseSources.size > 1)
      return {
        canonical: null,
        ambiguous: true,
        alias: null,
        conflictCanonicals: new Set([
          fallbackCanonical,
          ...reverseSources,
          ...datedReverseKeys,
          ...reverseVariantFamilies,
          ...ownFamilies
        ]),
        variantFamilies: emptyFamilies,
        unconfirmedReverseSources: emptyFamilies,
        hasDatedOverrideConflict: datedReverseKeys.size > 0,
        hasReverseOverride
      }
    if (reverseSources.size === 1) {
      const [source] = reverseSources
      if (knownCatalogModels.has(source) && !datedReverseKeys.size)
        return {
          canonical: source,
          ambiguous: false,
          alias: null,
          conflictCanonicals: null,
          variantFamilies: reverseVariantFamilies,
          unconfirmedReverseSources: emptyFamilies,
          hasDatedOverrideConflict: false,
          hasReverseOverride
        }
      return {
        canonical: canonicalClaudeModel(aliased) ?? fallbackCanonical,
        ambiguous: false,
        alias: null,
        conflictCanonicals: null,
        variantFamilies: new Set([...reverseVariantFamilies, ...ownFamilies]),
        unconfirmedReverseSources: new Set([source, ...datedReverseKeys]),
        hasDatedOverrideConflict: datedReverseKeys.size > 0,
        hasReverseOverride
      }
    }
    const directOverride = overrides.get(aliasedBase)
    const aliasedCanonical = canonicalClaudeModel(aliased)
    const overrideCanonical = directOverride ? canonicalClaudeModel(directOverride) : null
    const forwardUnconfirmed = overrideCanonical && !aliasedCanonical ? [overrideCanonical] : []
    return {
      canonical: aliasedCanonical ?? fallbackCanonical,
      ambiguous: false,
      alias: null,
      conflictCanonicals: null,
      variantFamilies: new Set([...ownFamilies, ...reverseVariantFamilies]),
      unconfirmedReverseSources: new Set([...datedReverseKeys, ...forwardUnconfirmed]),
      hasDatedOverrideConflict: datedReverseKeys.size > 0,
      hasReverseOverride
    }
  }
  const reasoning: Record<string, ReasoningOptions> = Object.create(null)
  const modelsWithoutEffort = new Set<string>()
  const unconfirmedModels = new Set<string>()
  let defaultReasoning: ReasoningOptions | undefined
  for (const model of [null, ...models]) {
    const key = model ?? (isModelId(configured) ? configured : '')
    const { target, baseModel, baseDeployment, deployed } = resolveModel(key)
    let configuredEffort: string | undefined
    let levels = claude.cliEfforts
    const caps = [deployed, key, target]
      .map(capabilityModelKey)
      .map((name) => (name ? capabilities.get(name) : undefined))
      .find(Boolean)
    if (caps) {
      if (caps.has('effort'))
        levels = levels.filter(
          (level) =>
            (level !== 'xhigh' || caps.has('xhigh_effort')) &&
            (level !== 'max' || caps.has('max_effort'))
        )
      else {
        modelsWithoutEffort.add(key)
        levels = []
      }
    }
    const targetIdentity = settingsIdentity(key)
    if (targetIdentity.ambiguous) unconfirmedModels.add(key)
    const targetCanonical = targetIdentity.canonical
    const uncatalogedForwardOverride =
      baseModel !== baseDeployment && (!targetCanonical || !knownCatalogModels.has(targetCanonical))
    const chainedOverrideMismatch =
      baseModel !== baseDeployment && targetIdentity.hasReverseOverride
    const targetFamilies = new Set<string>(targetIdentity.variantFamilies)
    if (targetCanonical) {
      const official = canonicalClaudeModel(targetCanonical)
      if (official) targetFamilies.add(official)
    }
    const matchesTarget = (candidate: string | null) =>
      sameOfficialOrExact(candidate, targetCanonical) ||
      [...targetFamilies, ...targetIdentity.unconfirmedReverseSources].some((family) =>
        sameOfficialOrExact(candidate, family)
      )
    const reverseAliases = new Set<string>()
    for (const [alias, targetValue] of aliases) {
      const targetKey = capabilityModelKey(targetValue)
      const aliasIdentity = settingsIdentity(targetValue)
      const aliasCandidates = [
        aliasIdentity.canonical,
        ...aliasIdentity.variantFamilies,
        ...aliasIdentity.unconfirmedReverseSources,
        ...(aliasIdentity.conflictCanonicals ?? [])
      ]
      if (
        (targetKey &&
          (targetKey === capabilityModelKey(baseModel) ||
            targetKey === capabilityModelKey(baseDeployment))) ||
        aliasCandidates.some(matchesTarget)
      )
        reverseAliases.add(alias)
    }
    let sawUnconfirmedContribution = targetIdentity.unconfirmedReverseSources.size > 0
    const distinctContributingKeys = new Set<string>()
    for (const [index, s] of settings.entries()) {
      const rows = record(s.modelSettings)
      const entries = Object.entries(rows)
      if ((targetIdentity.variantFamilies.size || chainedOverrideMismatch) && entries.length)
        unconfirmedModels.add(key)
      const matchedEntries: {
        rawKey: string
        row: Record<string, unknown>
        unconfirmed: boolean
      }[] = []
      const baseModelKey = capabilityModelKey(baseModel),
        baseDeploymentKey = capabilityModelKey(baseDeployment)
      const baseModelMatches = entries.filter(
        ([otherKey]) => capabilityModelKey(otherKey) === baseModelKey
      ).length
      for (const [rawKey, value] of entries) {
        const rowIdentity = settingsIdentity(rawKey)
        if (rowIdentity.ambiguous) {
          if (
            targetCanonical &&
            ((rowIdentity.alias &&
              aliasAffectsTarget(
                rowIdentity.alias,
                targetCanonical,
                targetFamilies,
                reverseAliases
              )) ||
              (rowIdentity.conflictCanonicals &&
                [...rowIdentity.conflictCanonicals].some(matchesTarget)))
          )
            unconfirmedModels.add(key)
          continue
        }
        const rowFamilies = new Set<string>(rowIdentity.variantFamilies)
        if (rowIdentity.canonical) {
          const official = canonicalClaudeModel(rowIdentity.canonical)
          if (official) rowFamilies.add(official)
        }
        if (
          (targetIdentity.variantFamilies.size || rowIdentity.variantFamilies.size) &&
          ([...rowFamilies].some(matchesTarget) ||
            (targetCanonical &&
              [...rowIdentity.variantFamilies].some((family) =>
                aliasAffectsTarget(family, targetCanonical, targetFamilies, reverseAliases)
              )))
        ) {
          unconfirmedModels.add(key)
          continue
        }
        const rowCandidates = [
          rowIdentity.canonical,
          capabilityModelKey(rawKey),
          ...rowIdentity.variantFamilies,
          ...rowIdentity.unconfirmedReverseSources
        ]
        if (
          uncatalogedForwardOverride &&
          ((targetCanonical && rowIdentity.canonical === targetCanonical) ||
            capabilityModelKey(rawKey) === baseDeploymentKey ||
            rowIdentity.canonical === baseDeploymentKey)
        ) {
          unconfirmedModels.add(key)
          continue
        }
        const isSameExactKey =
          !targetIdentity.hasDatedOverrideConflict &&
          !rowIdentity.hasDatedOverrideConflict &&
          baseModelMatches === 1 &&
          (rawKey === target || rawKey === baseModel)
        if (
          !isSameExactKey &&
          ((targetIdentity.unconfirmedReverseSources.size &&
            [...targetIdentity.unconfirmedReverseSources].some((source) =>
              rowCandidates.some((candidate) => sameOfficialOrExact(source, candidate))
            )) ||
            (rowIdentity.unconfirmedReverseSources.size &&
              [...rowIdentity.unconfirmedReverseSources].some(
                (source) => matchesTarget(source) || sameOfficialOrExact(source, baseModelKey)
              )))
        ) {
          unconfirmedModels.add(key)
          continue
        }
        if (
          targetCanonical &&
          rowIdentity.canonical &&
          rowIdentity.canonical !== targetCanonical &&
          sameOfficialOrExact(rowIdentity.canonical, targetCanonical)
        ) {
          unconfirmedModels.add(key)
          continue
        }
        if (targetCanonical && rowIdentity.canonical === targetCanonical)
          matchedEntries.push({
            rawKey,
            row: record(value),
            unconfirmed: rowIdentity.unconfirmedReverseSources.size > 0
          })
      }
      if (
        reverseAliases.size > 0 &&
        targetCanonical &&
        !canonicalClaudeModel(targetCanonical) &&
        entries.some(([rawKey]) => {
          const rowCanonical = settingsIdentity(rawKey).canonical
          return (
            rowCanonical &&
            canonicalClaudeModel(rowCanonical) &&
            [...reverseAliases].some((alias) => matchesAliasFamily(rowCanonical, alias))
          )
        })
      )
        unconfirmedModels.add(key)
      const matchedEfforts = new Set(
        matchedEntries
          .map(({ row }) => row.effortLevel)
          .filter(
            (value): value is string => typeof value === 'string' && effortOrder.includes(value)
          )
      )
      const contributingRows = matchedEntries.filter(
        ({ row }) =>
          (typeof row.effortLevel === 'string' && effortOrder.includes(row.effortLevel)) ||
          (typeof row.maxEffortLevel === 'string' && effortOrder.includes(row.maxEffortLevel))
      )
      for (const entry of contributingRows) {
        distinctContributingKeys.add(entry.rawKey)
        if (entry.unconfirmed) sawUnconfirmedContribution = true
      }
      if (
        targetCanonical &&
        ((sawUnconfirmedContribution &&
          (contributingRows.length > 1 || distinctContributingKeys.size > 1)) ||
          (matchedEfforts.size > 1 &&
            canonicalClaudeModel(targetCanonical) &&
            zeroOrOmittedMinorPattern.test(stripZeroMinor(targetCanonical))))
      )
        unconfirmedModels.add(key)
      const canonicalEffort = matchedEntries
        .filter(({ rawKey }) => rawKey === targetCanonical)
        .map(({ row }) => row.effortLevel)
        .find((value) => typeof value === 'string' && effortOrder.includes(value))
      const fileOrderEffort = matchedEntries
        .map(({ row }) => row.effortLevel)
        .find((value) => typeof value === 'string' && effortOrder.includes(value))
      // User-wide effort is ignored by newer models, so it cannot confirm the session's identity.
      const modelLevel = canonicalEffort ?? fileOrderEffort
      const level = modelLevel ?? (session && index === 0 ? undefined : s.effortLevel)
      if (typeof level === 'string' && effortOrder.includes(level)) configuredEffort = level
      const modelCaps = matchedEntries
        .map(({ row }) => row.maxEffortLevel)
        .filter((cap): cap is string => typeof cap === 'string' && effortOrder.includes(cap))
      const layerCaps = modelCaps.length
        ? modelCaps
        : typeof s.maxEffortLevel === 'string' && effortOrder.includes(s.maxEffortLevel)
          ? [s.maxEffortLevel]
          : []
      for (const cap of layerCaps) {
        const capRank = effortOrder.indexOf(cap)
        if (capRank >= 0) levels = levels.filter((level) => effortOrder.indexOf(level) <= capRank)
      }
    }
    const options = {
      levels,
      defaultLevel: providerDefaultEffort
        ? null
        : clampedEffort(environmentEffort ?? configuredEffort, levels, effortOrder)
    }
    if (model === null) defaultReasoning = options
    else reasoning[model] = options
  }
  const catalog = {
    ...claude,
    models: [...models],
    reasoning,
    defaultReasoning,
    configuredModel: isModelId(configured) ? configured : null
  }
  return {
    catalog,
    resolveModel,
    provider,
    effortOrder,
    environmentEffort,
    providerDefaultEffort,
    modelsWithoutEffort,
    unconfirmedModels
  }
}

export { workspaceCatalog, dynamicModelAlias, clampedEffort }
