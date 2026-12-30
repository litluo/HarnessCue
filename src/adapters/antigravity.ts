import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import {
  antigravityEfforts,
  antigravityEffortVariant,
  harnessNames,
  modelArguments,
  type HarnessEntrySource,
  type ReasoningOptions
} from '../contracts/agents.ts'
import { DomainError } from './utils.ts'
import { isEffortId, isModelId, jsonFile, record } from '../harnesses/models.ts'
import {
  checkedResumeId,
  cliPaths,
  failure,
  matchesMissingSession,
  parseReply,
  streamSessionId,
  versionParser
} from './shared.ts'
import type { Catalog, HarnessAdapter, InvocationResult } from './types.ts'
import {
  thinkingFields,
  resetThinking,
  activityObject,
  describedActivity,
  textActivity,
  toolActivity,
  toolOutcome
} from './activity.ts'
import { helpOption } from './help.ts'

const id = 'antigravity',
  desktopLabel = 'Antigravity Desktop App'
const desktopPath =
  /(?:^|[\\/])(?:Antigravity\.app(?:[\\/]|$)|(?:Antigravity(?:\.exe)?|language_server(?:\.exe)?|agentapi(?:\.bat)?)$)/i
const desktopNote =
  '检测到 Antigravity Desktop App / 内部桥接入口（无独立无头 CLI）；请安装官方 agy CLI（%LOCALAPPDATA%\\agy\\bin\\agy.exe）或手动指定 agy 路径。'
const readOnlySettings = JSON.stringify({
  permissions: {
    deny: ['write_file(*)', 'command(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)']
  }
})
const minimumVersion = [1, 5, 18] as const
export const antigravitySettings = {
  read: () => jsonFile(join(homedir(), '.gemini', 'antigravity-cli'), 'settings.json')
}
const versionText = String.raw`\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?(?:\+[\w.-]+)?`
const parseStandardVersion = versionParser([
  new RegExp(
    String.raw`^(?:agy|Antigravity)(?:\s+CLI)?(?:\s+version)?[\s:]+v?(${versionText})$`,
    'i'
  ),
  new RegExp(String.raw`^v?(${versionText})\s+\((?:agy|Antigravity)(?:\s+CLI)?\)$`, 'i')
])
const bareVersion = new RegExp(`^v?(${versionText})$`, 'i')

function parseVersion(stdout: string, source: HarnessEntrySource) {
  const version = parseStandardVersion(stdout, source)
  if (version || source === 'custom') return version
  return bareVersion.exec(stdout.trimStart().split(/\r?\n/, 1)[0].trimEnd())?.[1] ?? null
}

function meetsMinimumVersion(version: string) {
  const semver =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(
      version
    )
  if (
    !semver ||
    semver[4]
      ?.slice(1)
      .split('.')
      .some((part) => /^0\d+$/.test(part))
  )
    return false
  const release = semver.slice(1, 4).map(Number)
  for (const [index, minimum] of minimumVersion.entries()) {
    if (release[index] !== minimum) return release[index] > minimum
  }
  return !semver[4]
}

function args(model: string | null, effort: string | null, catalog?: Catalog) {
  const selected = model ?? catalog?.configuredModel
  const options =
    selected && catalog && Object.hasOwn(catalog.reasoning, selected)
      ? catalog.reasoning[selected]
      : undefined
  const selectedEffort =
    effort &&
    (options
      ? options.levels.includes(effort)
      : !antigravityEffortVariant(selected) && (!catalog || catalog.cliEfforts.includes(effort)))
      ? effort
      : null
  if (effort && !selectedEffort)
    throw new DomainError('Antigravity 所选模型不支持显式 effort=' + effort + '。')
  return modelArguments({ harness: id, model, effort: selectedEffort }, undefined, options)
}
async function liveSelection(model: string | null, effort: string | null, catalog?: Catalog) {
  const configured = await antigravitySettings.read()
  const selected = model ?? (isModelId(configured.model) ? configured.model : null)
  const options =
    selected && catalog && Object.hasOwn(catalog.reasoning, selected)
      ? catalog.reasoning[selected]
      : undefined
  const variant = options?.levels.length ? null : antigravityEffortVariant(selected)
  const levels = options?.levels ?? catalog?.cliEfforts
  const supportedEffort = (value: unknown) =>
    isEffortId(value) && (!levels || levels.includes(value)) ? value : null
  if (effort && (variant || !supportedEffort(effort)))
    throw new DomainError('Antigravity 当前模型不支持显式 effort=' + effort + '。')
  const appliedEffort = variant
    ? null
    : (supportedEffort(effort) ?? (selected ? supportedEffort(configured.effort) : null))
  const sessionModel = options?.levels.length && appliedEffort === null ? null : selected
  return {
    modelFlags: modelArguments(
      { harness: id, model: selected, effort: appliedEffort },
      undefined,
      options
    ),
    sessionIdentity: {
      model: sessionModel,
      effort: sessionModel ? (variant?.effort ?? appliedEffort) : null
    }
  }
}
const flags = (write: boolean, modelFlags: string[], resumeSessionId?: string) => {
  const session = checkedResumeId(resumeSessionId)
  return [
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    ...(write
      ? [
          '--mode',
          'accept-edits',
          '--settings',
          JSON.stringify({ permissions: { deny: ['mcp(*)'] } })
        ]
      : ['--settings', readOnlySettings]),
    '--sandbox',
    ...modelFlags,
    ...(session ? ['--resume', session] : [])
  ]
}
const buildTextCall: HarnessAdapter['buildTextCall'] = ({
  model,
  effort,
  catalog,
  resumeSessionId
}) => ({ scratch: true, flags: flags(false, args(model, effort, catalog), resumeSessionId) })

function cliLevels(help: string | null) {
  if (help === null) return [...antigravityEfforts]
  const declaration = helpOption(help, '--effort')
  if (!declaration) return []
  for (const match of declaration.matchAll(/\(([^)]+)\)/g)) {
    const choices = match[1]
      .toLowerCase()
      .split('|')
      .map((value) => value.trim())
    const levels = antigravityEfforts.filter((level) => choices.includes(level))
    if (levels.length) return levels
  }
  return [...antigravityEfforts]
}

function modelsCatalog(
  output: string,
  cliEfforts: string[],
  configuredModel: string | null,
  configuredEffort: unknown
): Catalog {
  const rows = new Set<string>()
  const families = new Map<string, { levels: Set<string>; labelled: boolean }>()
  for (const line of output.split(/\r?\n/)) {
    const [rawId, label] = line.split('\t'),
      model = rawId.trim()
    if (!isModelId(model) || !label?.trim()) continue
    rows.add(model)
    const variant = antigravityEffortVariant(model)
    if (!variant || !isModelId(variant.model)) continue
    const family = families.get(variant.model) ?? { levels: new Set<string>(), labelled: false }
    family.levels.add(variant.effort)
    family.labelled ||= label
      .trimEnd()
      .toLowerCase()
      .endsWith('(' + variant.effort + ')')
    families.set(variant.model, family)
  }
  const supportedFamily = (model: string) => {
    const family = families.get(model)
    return family && (family.labelled || family.levels.size > 1) ? family : undefined
  }
  const models = new Set<string>()
  for (const model of rows) {
    const variant = antigravityEffortVariant(model)
    models.add(variant && supportedFamily(variant.model) ? variant.model : model)
  }
  const reasonOptions = (levels: string[], defaultLevel: unknown): ReasoningOptions => ({
    levels,
    defaultLevel:
      typeof defaultLevel === 'string' && levels.includes(defaultLevel) ? defaultLevel : null
  })
  const configuredVariant = antigravityEffortVariant(configuredModel)
  const reasoning: Catalog['reasoning'] = Object.create(null)
  for (const model of models) {
    const family = supportedFamily(model)
    const levels = family ? cliEfforts.filter((level) => family.levels.has(level)) : []
    reasoning[model] = { levels, defaultLevel: null }
  }
  if (configuredModel) {
    models.add(configuredModel)
    if (configuredVariant && !Object.hasOwn(reasoning, configuredModel))
      reasoning[configuredModel] = { levels: [], defaultLevel: null }
  }
  const discoveredLevels =
    rows.size && configuredModel ? reasoning[configuredModel]?.levels : undefined
  return {
    models: [...models],
    reasoning,
    cliEfforts,
    configuredModel,
    defaultReasoning: reasonOptions(discoveredLevels ?? cliEfforts, configuredEffort)
  }
}

function isThinking(step: Record<string, unknown>) {
  return (
    step.step_type === 'thought' ||
    step.step_type === 'thinking' ||
    [step.thought_delta, step.thinking_delta, step.thought, step.thinking].some(
      (value) => typeof value === 'string' && value.length > 0
    )
  )
}

function lastResult(stdout: string) {
  let result: Record<string, unknown> | undefined
  for (const line of stdout.split(/\r?\n/)) {
    const event = activityObject(line)
    if (event.event === 'result') result = record(event.result)
  }
  return result
}
function resultError(event: Record<string, unknown>) {
  const error = event.error
  return typeof error === 'string'
    ? error.trim()
    : error === null || error === undefined
      ? ''
      : JSON.stringify(error)
}
function terminalFailure(event: Record<string, unknown>, code: number | null = 0, stderr = '') {
  const error = resultError(event)
  const reason =
    typeof event.finished_reason === 'string' ? event.finished_reason.trim().toLowerCase() : ''
  switch (reason) {
    case 'print_timeout':
    case 'timeout':
      return new DomainError('Antigravity CLI 输出超时，请检查模型服务后重试。')
    case 'interrupted':
    case 'aborted':
      return new DomainError('Antigravity CLI 调用中断，请重试。')
    case 'cancelled':
    case 'canceled':
      return new DomainError('Antigravity CLI 调用已取消。')
    case 'max_turns':
    case 'max_steps':
      return new DomainError('Antigravity CLI 已达到调用轮次上限，请缩小任务范围后重试。')
    case 'length':
    case 'max_tokens':
    case 'max_output_tokens':
      return new DomainError('Antigravity CLI 已达到输出长度上限，请缩小任务范围后重试。')
    case 'budget_exhausted':
      return new DomainError('Antigravity CLI 已达到调用预算上限，请检查提供方配置后重试。')
    case 'error':
      return error
        ? failure(error, code, stderr)
        : new DomainError('Antigravity CLI 报告调用失败，请检查本机 CLI 后重试。')
  }
  if (event.status !== 'SUCCESS' || error) return failure(error, code, stderr)
}
function resultFailure(result: InvocationResult, event?: Record<string, unknown>) {
  return event
    ? (terminalFailure(event, result.code, result.stderr) ?? failure(result.stderr, result.code))
    : failure(result.stderr, result.code, result.stdout)
}

export const antigravity: HarnessAdapter = {
  id,
  name: harnessNames[id],
  streamJson: true,
  catalogForEffort: true,
  parseVersion,
  async verifyCandidate(query, source) {
    const version = parseVersion(await query(['--version']), source)
    if (!version) return null
    if (!meetsMinimumVersion(version))
      return {
        version,
        note:
          '当前 Antigravity CLI 版本过低，请升级至 ' +
          minimumVersion.join('.') +
          ' 或更高版本以保证只读权限边界。'
      }
    const help = await query(['--help']).catch(() => null)
    if (
      help &&
      /(?<![\w-])stream-json(?![\w-])/.test(helpOption(help, '--output-format') ?? '') &&
      helpOption(help, '--disable-slash-commands') &&
      helpOption(help, '--settings')
    )
      return version
    return {
      version,
      note: '当前 Antigravity CLI 未通过只读调用能力检查，请升级官方 agy CLI（需支持 stream-json、--disable-slash-commands 和 --settings）。'
    }
  },
  capabilities: {
    supportsFast: false,
    supportsEffort: true,
    supportsEphemeral: false,
    supportsWrite: true,
    supportsWorkspaceRead: false,
    supportsSessionResume: true,
    sandboxLevel: 'tool-permission',
    sessionNote:
      'Antigravity CLI (agy) 的原生会话仅可在相同调用目录续接。当前入口缺少 hooks 和子代理的隔离开关，对话回退到临时目录中的隔离纯文本，通过 --settings 禁用文件读写、命令、URL 和 MCP。工作区写入使用 --mode accept-edits。各模式均启用 --sandbox。'
  },
  discoverPaths(env) {
    const local = env.env.LOCALAPPDATA
    const entries = cliPaths(
      'agy',
      env,
      env.platform === 'win32' && local ? [win32.join(local, 'agy', 'bin')] : []
    )
    const path =
      env.platform === 'win32' && local
        ? win32.join(local, 'Programs', 'antigravity', 'Antigravity.exe')
        : env.platform === 'darwin'
          ? '/Applications/Antigravity.app/Contents/MacOS/Electron'
          : null
    return path
      ? [
          ...entries,
          {
            path,
            source: 'desktop-bundled',
            sourceLabel: desktopLabel,
            skipVerifyReason: desktopNote
          }
        ]
      : entries
  },
  classifyPath(entry, realPath, env) {
    if (desktopPath.test(entry.path) || desktopPath.test(realPath))
      return {
        ...entry,
        ...(entry.source === 'custom'
          ? {}
          : { source: 'desktop-bundled', sourceLabel: desktopLabel }),
        skipVerifyReason: desktopNote
      }
    if (env.platform === 'win32' && /\.(?:cmd|bat)$/i.test(entry.path))
      return {
        ...entry,
        skipVerifyReason: '此 Windows 启动脚本无法安全传递只读权限参数，请直接指定官方 agy.exe。'
      }
    return entry
  },
  async probeCatalog(query, _workspace, base) {
    if (base) return base
    const [help, models, { model, effort }] = await Promise.all([
      query(['--help']).catch(() => null),
      query(['models'], 15000).catch(() => ''),
      antigravitySettings.read()
    ])
    return modelsCatalog(models, cliLevels(help), isModelId(model) ? model : null, effort)
  },
  async resolveSessionIdentity({ model, effort, catalog }) {
    return (await liveSelection(model, effort, catalog)).sessionIdentity
  },
  modelArguments: args,
  buildTextCall,
  buildWorkspaceReadCall: buildTextCall,
  buildWriteCall({ model, effort, catalog, resumeSessionId }) {
    return { flags: flags(true, args(model, effort, catalog), resumeSessionId) }
  },
  async prepareCall({ mode, model, effort, catalog, resumeSessionId }) {
    const { modelFlags, sessionIdentity } = await liveSelection(model, effort, catalog)
    const write = mode === 'write'
    return {
      scratch: !write,
      flags: flags(write, modelFlags, resumeSessionId),
      sessionIdentity,
      resumeFlags: (sessionId) => flags(write, modelFlags, sessionId)
    }
  },
  extractSessionId: ({ stdout }) =>
    streamSessionId(stdout, (event) => {
      if (event.event === 'init') return event.conversation_id ?? record(event.init).conversation_id
      if (event.event === 'result')
        return record(event.result).conversation_id ?? event.conversation_id
    }),
  isMissingSessionError({ stdout, stderr }, resumeSessionId) {
    const events = stdout.split(/\r?\n/).map(activityObject)
    if (
      events.some((event) => {
        if (event.event === 'step_update') {
          const step = record(event.step_update)
          return (
            step.step_type === 'tool' || step.step_type === 'agent_response' || isThinking(step)
          )
        }
        if (event.event !== 'result') return false
        const turns = [event.num_turns, record(event.result).num_turns].filter(
          (value) => value !== undefined
        )
        return !turns.length || turns.some((value) => value !== 0)
      })
    )
      return false
    const terminal = lastResult(stdout),
      message = record(terminal?.error).message
    const diagnostic = typeof message === 'string' ? message : terminal ? resultError(terminal) : ''
    return matchesMissingSession(diagnostic + '\n' + stderr, resumeSessionId, [
      /\bconversation "(?<id>[^"\r\n]+)" not found\b/gi
    ])
  },
  parseStreamLine(line, stream, maskText) {
    if (stream === 'stderr') return textActivity(line, stream)
    const event = activityObject(line)
    if (event.event === 'init')
      return [{ kind: 'phase', label: 'Antigravity 已启动', status: 'running' }]
    if (event.event === 'result') {
      const result = record(event.result)
      const error = terminalFailure(result)
      if (error)
        return [
          { kind: 'phase', label: 'Antigravity 调用失败', status: 'failed', detail: error.message }
        ]
      // The final response contains the composed text even when streamed deltas have no state.
      return describedActivity('text', 'Agent 输出', result.response, maskText)
    }
    if (event.event !== 'step_update') return []
    const step = record(event.step_update)
    if (step.step_type === 'tool') {
      resetThinking(maskText)
      if (step.state === 'ACTIVE')
        return toolActivity(step.tool_name, record(step.tool_info).parameters)
      if (step.state === 'DONE') return toolOutcome(false)
    }
    if (step.step_type !== 'agent_response' && step.step_type !== 'tool' && isThinking(step)) {
      return thinkingFields(
        [step.thought_delta, step.thinking_delta, step.text_delta],
        [step.thinking, step.thought, step.text],
        maskText
      )
    }
    if (step.step_type === 'agent_response') resetThinking(maskText)
    if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
      // Track split private key markers even for deltas too small to display.
      const events = describedActivity('text', 'Agent 输出', step.text_delta, maskText)
      if (step.state === 'DONE') return events
    }
    return []
  },
  parseReply(result, allowEmpty = false) {
    const event = lastResult(result.stdout)
    return parseReply(
      () => {
        if (!event)
          throw new DomainError('Antigravity CLI 未返回有效的 stream-json 结果，请检查 agy 版本。')
        const error = terminalFailure(event, result.code, result.stderr)
        if (error) throw error
        return typeof event.response === 'string' ? event.response : ''
      },
      (failed) => resultFailure(failed, event)
    )(result, allowEmpty)
  }
}
