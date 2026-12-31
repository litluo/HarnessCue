import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { containsPath, diskPath } from './utils.ts'
import { claudeWriteRefsError, harnessNames, modelArguments } from '../contracts/agents.ts'
import { DomainError } from './utils.ts'
import { record } from '../harnesses/models.ts'
import {
  checkedResumeId,
  cliPaths,
  diagnosticSessionId,
  emptyCatalog,
  failure,
  matchesMissingSession,
  diagnosticStatus,
  parseReply,
  pathApi,
  streamSessionId,
  versionParser
} from './shared.ts'
import type { HarnessAdapter, InvocationResult } from './types.ts'
import {
  resetThinking,
  activityObject,
  describedActivity,
  textActivity,
  toolActivity,
  toolOutcome
} from './activity.ts'
import {
  workspaceCatalog,
  dynamicModelAlias,
  clampedEffort,
  claudeEfforts
} from './claude-catalog.ts'
export { claudeEfforts, claudeEnvironmentVariables } from './claude-catalog.ts'
const id = 'claude'
const args = (model: string | null, effort: string | null) =>
  modelArguments({ harness: id, model, effort })
const ephemeralFlags = (ephemeral: boolean) => (ephemeral ? ['--no-session-persistence'] : [])
const streamFlags = ['--verbose', '--output-format', 'stream-json']
const readOnlyFlags = (ephemeral: boolean) => [
  '--print',
  '--safe-mode',
  ...ephemeralFlags(ephemeral),
  '--strict-mcp-config'
]
function resumeFlags(resumeSessionId: string | undefined, ephemeral: boolean) {
  const session = checkedResumeId(resumeSessionId, !ephemeral)
  return session ? ['--resume', session] : []
}
function resultEvent(stdout: string) {
  try {
    const event = record(JSON.parse(stdout))
    if (event.type === 'result' || (event.type === undefined && typeof event.subtype === 'string'))
      return event
  } catch {
    /* Stream output contains one JSON object per line. */
  }
  let terminal: Record<string, unknown> | undefined
  for (const line of stdout.split(/\r?\n/)) {
    const item = activityObject(line)
    if (item.type === 'result') terminal = item
  }
  return terminal
}
function resultDiagnostics(event: Record<string, unknown> | undefined) {
  if (!event) return ''
  const errors = Array.isArray(event.errors) ? event.errors : [event.errors]
  const details = [event.result, event.error, ...errors]
    .map((value) => {
      if (typeof value === 'string') return value
      const message = record(value).message
      return typeof message === 'string'
        ? (diagnosticStatus(record(value)) + ' ' + message).trim()
        : (JSON.stringify(value) ?? '')
    })
    .join('\n')
    .trim()
  return (diagnosticStatus(event) + ' ' + details).trim()
}
const missingClaudeSession = [
  new RegExp(
    String.raw`\bno conversation found with session ID:?[ \t]+${diagnosticSessionId}(?=[ \t\r\n]|$)`,
    'gi'
  ),
  new RegExp(String.raw`\bsession(?: id)?[ \t]+${diagnosticSessionId}[ \t]+not found\b`, 'gi')
]
function resultFailure(result: InvocationResult, event = resultEvent(result.stdout)) {
  const legacyStdout =
    !event && !result.streamJson && !/(?:^|\n)\s*\{/.test(result.stdout) ? result.stdout : ''
  return failure(resultDiagnostics(event), result.code, result.stderr + '\n' + legacyStdout)
}
function projectNames(projects: string) {
  try {
    return readdirSync(projects, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export function checkClaudeSessionPaths(
  workspace: string,
  cwd: string,
  env = process.env,
  real = diskPath,
  list = projectNames
) {
  try {
    const root = real(workspace)
    function outside(path: string) {
      const actual = real(path)
      if (containsPath(root, actual)) throw new Error()
      return actual
    }
    const config = outside(resolve(cwd, env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')))
    const projects = outside(join(config, 'projects'))
    const name = env.CLAUDE_CODE_PROJECT_DIR_NAME
    if (name) {
      if (
        name.split(/[\\/]/).some((part) => !part || part === '.' || part === '..') ||
        name.includes(':')
      )
        throw new Error()
      outside(join(projects, name))
    }
    // Claude may still use its native project name even with an explicit alias.
    const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
    for (const candidate of new Set([slug.slice(0, 200), ...list(projects)]))
      outside(join(projects, candidate))
  } catch {
    throw new DomainError('无法确认 CLAUDE_CONFIG_DIR 及最终会话目录位于工作区外，拒绝只读调用。')
  }
}

export const claude: HarnessAdapter = {
  id,
  name: harnessNames[id],
  parseVersion: versionParser([
    /^v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)\s*\(Claude Code\)$/i,
    /^Claude Code\s+v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)$/i
  ]),
  capabilities: {
    supportsFast: false,
    supportsEffort: true,
    supportsEphemeral: true,
    supportsWrite: true,
    supportsWorkspaceRead: true,
    supportsSessionResume: true,
    sandboxLevel: 'tool-permission',
    sessionNote:
      '支持无痕会话。工作区只读调用仅允许 Read、Glob 和 Grep，只读参考目录仅支持 read 模式。'
  },
  preflightRead: checkClaudeSessionPaths,
  discoverPaths(env) {
    const local = env.env.LOCALAPPDATA
    return cliPaths(
      id,
      env,
      env.platform === 'win32' && local
        ? [pathApi(env.platform).join(local, 'Programs', 'claude')]
        : []
    )
  },
  async probeCatalog(query, workspace, base) {
    const catalog = base ?? {
      ...emptyCatalog(),
      models: ['sonnet', 'opus', 'haiku', 'fable'],
      cliEfforts: claudeEfforts(await query(['--help']).catch(() => ''))
    }
    return (await workspaceCatalog(catalog, workspace)).catalog
  },
  async resolveSessionIdentity({ workspace, catalog, model, effort }) {
    const current = await workspaceCatalog(catalog ?? emptyCatalog(), workspace, { model })
    const selected = model ?? current.catalog.configuredModel
    const reasoning =
      model === null ? current.catalog.defaultReasoning : current.catalog.reasoning[model]
    const levels = reasoning?.levels ?? []
    if (
      effort &&
      (!levels.includes(effort) ||
        current.provider === 'unknown' ||
        current.providerDefaultEffort ||
        (current.environmentEffort && current.environmentEffort !== effort))
    )
      throw new DomainError('Claude Code 当前提供方、模型或配置不支持显式 effort=' + effort + '。')
    if (
      selected === null ||
      !current.catalog.cliEfforts.length ||
      current.provider === 'unknown' ||
      current.unconfirmedModels.has(selected)
    )
      return { model: null, effort: null }
    const { baseModel, baseDeployment, deployed } = current.resolveModel(selected)
    if (dynamicModelAlias.test(baseModel) || dynamicModelAlias.test(baseDeployment))
      return { model: null, effort: null }
    if (current.modelsWithoutEffort.has(selected)) return { model: deployed, effort: null }
    if (current.providerDefaultEffort) return { model: null, effort: null }
    const applied = clampedEffort(
      current.environmentEffort ?? effort ?? reasoning?.defaultLevel,
      levels,
      current.effortOrder
    )
    if (levels.length && applied === null) return { model: null, effort: null }
    return { model: deployed, effort: applied }
  },
  modelArguments: args,
  buildTextCall({ model, effort, ephemeral, resumeSessionId }) {
    return {
      scratch: true,
      flags: [
        ...readOnlyFlags(ephemeral),
        '--tools',
        '',
        ...streamFlags,
        ...args(model, effort),
        ...resumeFlags(resumeSessionId, ephemeral)
      ]
    }
  },
  buildWorkspaceReadCall({ readOnlyDirs, model, effort, ephemeral, resumeSessionId }) {
    return {
      scratch: false,
      flags: [
        ...readOnlyFlags(ephemeral),
        '--tools',
        'Read,Glob,Grep',
        '--permission-mode',
        'plan',
        ...(readOnlyDirs ?? []).flatMap((dir) => ['--add-dir', dir]),
        ...streamFlags,
        ...args(model, effort),
        ...resumeFlags(resumeSessionId, ephemeral)
      ]
    }
  },
  buildWriteCall({ readOnlyDirs, model, effort, ephemeral, resumeSessionId }) {
    if (readOnlyDirs !== undefined) throw new DomainError(claudeWriteRefsError)
    return {
      flags: [
        '--print',
        ...ephemeralFlags(ephemeral),
        '--strict-mcp-config',
        '--permission-mode',
        'acceptEdits',

        ...streamFlags,
        ...args(model, effort),
        ...resumeFlags(resumeSessionId, ephemeral)
      ]
    }
  },
  streamJson: true,
  extractSessionId: ({ stdout }) =>
    streamSessionId(stdout, (event) =>
      event.type === 'result' || (event.type === 'system' && event.subtype === 'init')
        ? event.session_id
        : undefined
    ),
  isMissingSessionError({ stdout, stderr }, resumeSessionId) {
    const events = stdout.split(/\r?\n/).map(activityObject)
    if (
      events.some((event) => {
        const content = record(event.message).content
        return (
          event.type === 'tool_use' ||
          event.type === 'tool_result' ||
          event.type === 'assistant' ||
          event.type === 'stream_event' ||
          event.type === 'message_start' ||
          (event.type === 'result' && event.num_turns !== 0) ||
          (Array.isArray(content) &&
            content.some((value) =>
              ['tool_use', 'tool_result'].includes(String(record(value).type))
            ))
        )
      })
    )
      return false
    const terminal = resultEvent(stdout)
    if (terminal && (terminal.num_turns !== 0 || terminal.subtype === 'success')) return false
    return matchesMissingSession(
      resultDiagnostics(terminal) + '\n' + stderr,
      resumeSessionId,
      missingClaudeSession
    )
  },
  parseStreamLine(line, stream, maskText) {
    if (stream === 'stderr') return textActivity(line, stream)
    const event = activityObject(line)
    if (event.type === 'system' && event.subtype === 'init') resetThinking(maskText)
    if (event.type === 'system')
      return event.subtype === 'init'
        ? [{ kind: 'phase', label: 'Claude Code 已启动', status: 'running' }]
        : []
    if (event.type === 'result')
      return event.is_error || event.subtype !== 'success'
        ? [{ kind: 'phase', label: 'Claude Code 调用失败', status: 'failed' }]
        : []
    const content = record(event.message).content
    if (!Array.isArray(content)) return []
    return content.flatMap((value) => {
      const part = record(value)
      if (part.type === 'tool_use' || part.type === 'tool_result' || part.type === 'text')
        resetThinking(maskText)
      if (event.type === 'user' && part.type === 'tool_result')
        return toolOutcome(part.is_error === true)
      if (event.type !== 'assistant') return []
      switch (part.type) {
        case 'thinking':
          return describedActivity('thinking', '思考', part.thinking, maskText)
        case 'text':
          return describedActivity('text', 'Agent 输出', part.text, maskText)
        case 'tool_use':
          return toolActivity(part.name, part.input)
        default:
          return []
      }
    })
  },
  parseReply(result, allowEmpty = false) {
    const event = resultEvent(result.stdout)
    return parseReply(
      () => {
        if (!event) throw new DomainError('Claude Code 未返回有效的 JSON 结果。')
        if (event.is_error || event.subtype !== 'success') throw resultFailure(result, event)
        return typeof event.result === 'string' ? event.result : ''
      },
      (failed) => resultFailure(failed, event)
    )(result, allowEmpty)
  }
}
