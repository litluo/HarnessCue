const writeRefsError =
  ' 写入模式缺少操作系统级目录写沙箱，无法保证 read_only_dirs 外部参考目录只读。请改用 read 模式，或改用 Codex、DeepSeek Harness 或 USTC 词元工坊。'
export const claudeWriteRefsError = 'Claude Code' + writeRefsError
export const qoderWriteRefsError = 'Qoder CN' + writeRefsError
export const harnessNames = {
  codex: 'Codex',
  claude: 'Claude Code',
  copilot: 'GitHub Copilot CLI',
  dsh: 'DeepSeek Harness',
  tokenworks: 'USTC 词元工坊',
  antigravity: 'Antigravity',
  qodercn: 'Qoder CN'
} as const
export type HarnessId = keyof typeof harnessNames
export interface ReasoningOptions {
  levels: string[]
  defaultLevel: string | null
}
export type CopilotEffortFlag = '--reasoning-effort' | '--effort'

export const harnessSourceLabels = {
  cli: '纯 CLI',
  'desktop-bundled': 'Desktop 内置',
  custom: '手动指定'
} as const
export type HarnessEntrySource = keyof typeof harnessSourceLabels
export const harnessModeLabels = {
  auto: '自动（纯 CLI 优先，回退 Desktop 内置）',
  cli: '仅使用纯 CLI',
  'desktop-bundled': '仅使用 Desktop 内置',
  custom: '手动指定可执行文件路径'
} as const
export type HarnessEntryMode = keyof typeof harnessModeLabels
export const sandboxLevelLabels = {
  'os-sandbox': '系统级沙箱',
  'tool-permission': '工具授权',
  unrestricted: '无限制'
} as const
export type HarnessSandboxLevel = keyof typeof sandboxLevelLabels
export interface HarnessCandidate {
  path: string
  source: HarnessEntrySource
  sourceLabel: string
  status: 'ready' | 'unverified'
  version: string | null
  note?: string | null
}
export interface HarnessCapabilities {
  supportsFast?: boolean
  supportsEffort: boolean
  supportsEphemeral: boolean
  supportsWrite: boolean
  supportsWorkspaceRead?: boolean
  supportsSessionResume: boolean
  sandboxLevel: HarnessSandboxLevel
  sessionNote: string
}
export interface HarnessEntryPreference {
  mode: HarnessEntryMode
  customPath: string | null
}

export interface Harness {
  id: HarnessId
  status: 'ready' | 'missing' | 'unverified'
  path: string | null
  version: string | null
  models: string[]
  reasoning: Record<string, ReasoningOptions>
  cliEfforts: string[]
  copilotEffortFlag?: CopilotEffortFlag
  dshDefaultProvider?: string
  configuredModel: string | null
  defaultReasoning?: ReasoningOptions
  source: HarnessEntrySource | null
  sourceLabel: string | null
  candidates: HarnessCandidate[]
  capabilities: HarnessCapabilities
  preference: HarnessEntryPreference
  preferenceError?: string | null
}
export const dshOfficialProvider = 'deepseek-official'
export const dshOfficialEfforts = ['off', 'low', 'high', 'max'] as const
export function isDshOfficialModel(model: string): boolean {
  const slash = model.indexOf('/')
  return slash === -1
    ? model.startsWith('deepseek-') && model.length > 'deepseek-'.length
    : model.slice(0, slash) === dshOfficialProvider && slash < model.length - 1
}

export function reasoningOptions(h: Harness | undefined, model: string | null): ReasoningOptions {
  const cli = { levels: h?.cliEfforts ?? [], defaultLevel: null }
  if (!h) return cli
  const selected = model ?? h.configuredModel
  const options =
    selected && Object.hasOwn(h.reasoning, selected) ? h.reasoning[selected] : undefined
  const level = model === null ? h.defaultReasoning?.defaultLevel : undefined
  if (h.id === 'antigravity' && antigravityEffortVariant(selected) && !options?.levels.length)
    return { levels: [], defaultLevel: null }
  if (
    h.id === 'dsh' &&
    selected &&
    (isDshOfficialModel(selected) ||
      (!options &&
        !selected.includes('/') &&
        (h.dshDefaultProvider ?? dshOfficialProvider) === dshOfficialProvider))
  ) {
    const levels: string[] = [...dshOfficialEfforts]
    const preferred = level && levels.includes(level) ? level : options?.defaultLevel
    return { levels, defaultLevel: preferred && levels.includes(preferred) ? preferred : null }
  }
  if (model !== null) return options ?? cli
  if (options) {
    return level && options.levels.includes(level) ? { ...options, defaultLevel: level } : options
  }
  return h.defaultReasoning ?? cli
}

export const antigravityEfforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const antigravityEffortSuffix = new RegExp('^(.+)-(' + antigravityEfforts.join('|') + ')$')
export function antigravityEffortVariant(
  model: string | null | undefined
): { model: string; effort: string } | null {
  const match = model?.match(antigravityEffortSuffix)
  return match ? { model: match[1], effort: match[2] } : null
}

const effortArguments: Partial<Record<HarnessId, (effort: string) => string[]>> = {
  codex: (effort) => ['-c', 'model_reasoning_effort=' + effort],
  qodercn: (effort) => ['--reasoning-effort', effort],
  claude: (effort) => ['--effort', effort],
  antigravity: (effort) => ['--effort', effort]
}
export function modelArguments(
  { harness, model, effort }: { harness: HarnessId; model: string | null; effort: string | null },
  copilotEffortFlag?: CopilotEffortFlag,
  antigravityOptions?: ReasoningOptions
) {
  if (harness === 'dsh' || harness === 'tokenworks') return []
  const args = model ? ['--model', model] : []
  if (!effort) return args
  if (harness === 'antigravity') {
    const supported = antigravityOptions
      ? antigravityOptions.levels.includes(effort)
      : !antigravityEffortVariant(model)
    if (!supported) return args
  }
  if (
    harness === 'copilot' &&
    (copilotEffortFlag === '--reasoning-effort' || copilotEffortFlag === '--effort')
  )
    args.push(copilotEffortFlag, effort)
  else args.push(...(effortArguments[harness]?.(effort) ?? []))
  return args
}
