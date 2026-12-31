import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { harnessNames, modelArguments, qoderWriteRefsError } from '../contracts/agents.ts'
import { isModelId, jsonFile, record } from '../harnesses/models.ts'
import {
  activityObject,
  describedActivity,
  resetThinking,
  textActivity,
  toolActivity,
  toolOutcome
} from './activity.ts'
import {
  absoluteEntry,
  checkedResumeId,
  cliPaths,
  diagnosticSessionId,
  diagnosticStatus,
  failure,
  matchesMissingSession,
  parseReply,
  pathApi,
  pathControlCharacters,
  streamSessionId,
  versionParser
} from './shared.ts'
import type { CallMode, CallOptions, CandidatePath, HarnessAdapter } from './types.ts'
import { containsPath, DomainError, diskPath } from './utils.ts'

const id = 'qodercn'
const worker = 'qoder-worker-runtime.obf.mjs'
const sdk = ['@qoder-ai', 'qoder-cn-agent-sdk', 'dist', '_worker']
export function qoderConfigRoot(env = process.env, platform = process.platform) {
  const path = env.QODER_CONFIG_DIR
  if (path === undefined) return join(homedir(), '.qoder-cn')
  if (!absoluteEntry(path, platform) || pathControlCharacters.test(path))
    throw new DomainError('QODER_CONFIG_DIR 必须为有效的绝对路径。')
  return path
}
async function configuredModelNow() {
  const { model } = await jsonFile(qoderConfigRoot(), 'settings.json')
  return isModelId(model) ? model : null
}
export const qoderCnEfforts = [
  'auto',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultracode'
] as const

// Never follow a metadata link or read an unbounded file.
function metadata(path: string) {
  const before = lstatSync(path, { throwIfNoEntry: false })
  if (!before) return
  const limit = 64 * 1024
  if (!before.isFile() || before.size > limit) throw new Error()
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.ino !== before.ino || file.dev !== before.dev || file.size > limit)
      throw new Error()
    const buf = Buffer.alloc(file.size + 1)
    if (readSync(fd, buf, 0, buf.length, 0) !== file.size) throw new Error()
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, file.size))
  } finally {
    closeSync(fd)
  }
}
function installRoot(path: string) {
  try {
    let launcher = false
    for (const raw of metadata(path)?.split(/\r?\n/) ?? []) {
      const line = raw.trim()
      if (line.startsWith('[')) launcher = /^\[launcher\]$/i.test(line)
      if (!launcher) continue
      const dir = /^installDir\s*=\s*(.+)$/i
        .exec(line)?.[1]
        .trim()
        .replace(/^"(.*)"$/, '$1')
      if (
        dir &&
        absoluteEntry(dir, 'win32') &&
        !pathControlCharacters.test(dir) &&
        statSync(dir, { throwIfNoEntry: false })?.isDirectory()
      )
        return dir
    }
  } catch {
    /* Ignore unusable launchers and continue with the standard installation paths. */
  }
}
function resolveLaunch(path: string, platform = process.platform, env = process.env) {
  qoderConfigRoot(env, platform)
  if (!/\.mjs$/i.test(path)) return null
  try {
    const actual = realpathSync.native(path)
    if (
      basename(path) !== worker ||
      basename(actual) !== worker ||
      !lstatSync(path).isFile() ||
      !dirname(actual).endsWith(sep + join(...sdk)) ||
      !dirname(path).endsWith(sep + join(...sdk)) ||
      !containsPath(realpathSync.native(resolve(dirname(path), '../../../..')), actual)
    )
      throw new Error()
    accessSync(actual, constants.R_OK)
    const info = metadata(join(dirname(actual), 'runtime-info.json'))
    if (!info) throw new Error()
    const build = record(record(JSON.parse(info)).build)
    if (build.site !== 'cn' || build.productName !== 'qoderclicn') throw new Error()
    return { executable: process.execPath, prefixFlags: [actual] }
  } catch {
    throw new DomainError(
      '无法核验 Qoder CN Desktop 内置脚本，请检查路径、读取权限及 runtime-info.json 的 CN 标识。'
    )
  }
}
const parseVersion = versionParser([/^qoderclicn\s+v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i])
const args = (model: string | null, effort: string | null) =>
  modelArguments({ harness: id, model, effort })
function build(
  mode: CallMode,
  { model, effort, ephemeral, resumeSessionId, readOnlyDirs }: CallOptions
) {
  if (mode === 'write' && readOnlyDirs !== undefined) throw new DomainError(qoderWriteRefsError)
  const resume = checkedResumeId(resumeSessionId, !ephemeral)
  return {
    scratch: mode === 'text',
    flags: [
      '-p',
      ...(ephemeral ? ['--no-session-persistence'] : []),
      '--strict-mcp-config',
      ...(mode === 'write'
        ? ['--permission-mode', 'accept_edits']
        : [
            '--setting-sources',
            'user',
            '--tools',
            mode === 'read' ? 'Read,Glob,Grep' : '',
            '--permission-mode',
            'dont_ask'
          ]),
      ...(mode === 'read' ? (readOnlyDirs ?? []).flatMap((dir) => ['--add-dir', dir]) : []),
      '-o',
      'stream-json',
      ...args(model, effort),
      ...(resume ? ['--resume', resume] : [])
    ]
  }
}
const missing = [
  new RegExp(
    'Error resuming session:\\s*Invalid session identifier\\s+' +
      diagnosticSessionId +
      '(?=\\s|$|[.,])',
    'gi'
  ),
  new RegExp(
    '\\bsession(?: id)?\\s+' + diagnosticSessionId + '\\s+(?:not found|does not exist)\\b',
    'gi'
  ),
  new RegExp(
    'No conversation found with session ID:?\\s+' + diagnosticSessionId + '(?=\\s|$)',
    'gi'
  )
]
export const qodercn: HarnessAdapter = {
  id,
  name: harnessNames[id],
  optional: true,
  capabilities: {
    supportsFast: false,
    supportsEffort: true,
    supportsEphemeral: true,
    supportsWrite: true,
    supportsWorkspaceRead: true,
    supportsSessionResume: true,
    sandboxLevel: 'tool-permission',
    sessionNote:
      '支持无痕会话与原生续接。工作区只读仅允许 Read、Glob 和 Grep 并通过 --strict-mcp-config 与 --setting-sources user 隔离；read_only_dirs 仅支持 read 模式；写入使用 CLI 工具授权。'
  },
  discoverPaths(env) {
    const { platform, home, env: vars } = env
    const api = pathApi(platform)
    const paths: CandidatePath[] = cliPaths('qoderclicn', env, [
      api.join(platform === 'win32' ? vars.USERPROFILE || home : home, '.qoder-cn', 'bin')
    ])
    const roots: (string | undefined)[] = []
    if (platform === 'win32') {
      const local = vars.LOCALAPPDATA
      if (local && absoluteEntry(local, platform))
        roots.push(
          installRoot(api.join(local, 'Qoder CN', 'Qoder CN Launcher', 'install.ini')),
          api.join(local, 'Programs', 'Qoder CN')
        )
      roots.push(api.join(vars.ProgramFiles || 'C:\\Program Files', 'Qoder CN'))
    } else if (platform === 'darwin') roots.push('/Applications/Qoder CN.app/Contents')
    else if (platform === 'linux') roots.push('/opt/Qoder CN')
    const seen = new Set<string>()
    for (const root of roots) {
      if (!root || !absoluteEntry(root, platform)) continue
      const path = api.join(
        root,
        platform === 'darwin' ? 'Resources' : 'resources',
        'app.asar.unpacked',
        'node_modules',
        ...sdk,
        worker
      )
      const key = platform === 'win32' ? path.toLowerCase() : path
      if (seen.has(key)) continue
      seen.add(key)
      paths.push({ path, source: 'desktop-bundled', sourceLabel: 'Qoder CN Desktop' })
    }
    return paths
  },
  resolveLaunch,
  parseVersion,
  async verifyCandidate(run, source, _root, launch, candidatePath) {
    const output = await run(['--version'])
    let version = parseVersion(output, source)
    const workerPath = launch?.executable ? launch.prefixFlags[0] : undefined
    if (!version && source === 'custom') {
      const bare = /^v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i.exec(output.trim())
      if (!bare) return null
      if (!workerPath) {
        const help = await run(['--help']).catch(() => '')
        if (!/^\s*(?:Usage:\s*qoderclicn(?=\s|$)|Qoder CLI CN(?:\s*[-—–:]|\s*$))/im.test(help))
          return null
      }
      version = bare[1]
    }
    if (!version) return null
    let status: string
    try {
      status = (await run(['status'])).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    } catch {
      return { version, note: 'Qoder CN 入口验证失败：status 命令执行失败，请检查 CLI。' }
    }
    if (/\bNot logged in\b/i.test(status)) {
      const command = workerPath
        ? 'node "' + workerPath + '"'
        : candidatePath
          ? (process.platform === 'win32' ? '& ' : '') + '"' + candidatePath + '"'
          : 'qoderclicn'
      return {
        version,
        note:
          'Qoder CN CLI 尚未登录' +
          (workerPath ? '（桌面端登录态不直接共享）' : '') +
          '。请在终端运行：' +
          command +
          ' login 并在浏览器完成授权。'
      }
    }
    const username = /\bUsername:[ \t]*([^\r\n]*)/i.exec(status)?.[1].trim()
    const auth = /\bAuth Source:[ \t]*(\S+)/i.exec(status)?.[1]
    if (username && auth && !/^(?:none|null)$/i.test(auth)) return version
    return { version, note: 'Qoder CN 入口验证失败：无法识别 status 输出，未确认登录状态。' }
  },
  async resolveSessionIdentity({ model, effort }) {
    return { model: model ?? (await configuredModelNow()), effort }
  },
  async probeCatalog(query, _workspace, base) {
    const configuredModel = await configuredModelNow()
    if (base) return { ...base, configuredModel }
    const models = new Set<string>()
    try {
      for (const line of (await query(['--list-models'])).split(/\r?\n/)) {
        const name = line.trim().split(/\s+/)[0]
        if (isModelId(name) && !/^model$/i.test(name)) models.add(name)
      }
    } catch {
      /* Keep the configured model available offline. */
    }
    if (!models.size && configuredModel) models.add(configuredModel)
    return { models: [...models], configuredModel, reasoning: {}, cliEfforts: [...qoderCnEfforts] }
  },
  protectedTempRoots: () => [diskPath(qoderConfigRoot())],
  preflightRead(workspace, cwd, env) {
    const configDir = qoderConfigRoot(env)
    try {
      const root = diskPath(workspace)
      function outside(path: string) {
        const actual = diskPath(path)
        if (containsPath(root, actual)) throw new Error()
        return actual
      }
      const config = outside(configDir)
      const projects = outside(join(config, 'projects'))
      const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
      outside(join(projects, slug.slice(0, 200)))
      if (lstatSync(projects, { throwIfNoEntry: false }))
        for (const name of readdirSync(projects)) outside(join(projects, name))
    } catch {
      throw new DomainError('无法确认 QODER_CONFIG_DIR 和 projects 会话目录位于只读工作区外。')
    }
  },
  modelArguments: args,
  buildTextCall: (o) => build('text', o),
  buildWorkspaceReadCall: (o) => build('read', o),
  buildWriteCall: (o) => build('write', o),
  streamJson: true,
  parseStreamLine(line, stream, mask) {
    if (stream === 'stderr') return textActivity(line, stream)
    const event = activityObject(line)
    if (event.type === 'system' && event.subtype === 'init') {
      resetThinking(mask)
      return [{ kind: 'phase', label: 'Qoder CN 已启动', status: 'running' }]
    }
    if (event.type === 'result' && (event.is_error || event.subtype !== 'success'))
      return [{ kind: 'phase', label: 'Qoder CN 调用失败', status: 'failed' }]
    const messageContent = record(event.message).content
    const content = [
      ...(Array.isArray(messageContent) ? messageContent : []),
      ...(Array.isArray(event.content) ? event.content : [])
    ]
    if (!content.length || !['assistant', 'user'].includes(String(event.type))) return []
    return content.flatMap((value) => {
      const part = record(value)
      if (part.type !== 'thinking' && part.type !== 'reasoning') resetThinking(mask)
      if (event.type === 'user')
        return part.type === 'tool_result' ? toolOutcome(part.is_error === true) : []
      switch (part.type) {
        case 'thinking':
        case 'reasoning':
          return describedActivity(
            'thinking',
            '思考',
            part.thinking ?? part.reasoning ?? part.text,
            mask
          )
        case 'text':
          return describedActivity('text', 'Agent 输出', part.text, mask)
        case 'tool_use':
          return toolActivity(part.name, part.input)
        default:
          return []
      }
    })
  },
  extractSessionId: ({ stdout }) =>
    streamSessionId(stdout, (event) =>
      event.type === 'result' || (event.type === 'system' && event.subtype === 'init')
        ? event.session_id
        : undefined
    ),
  isMissingSessionError({ stdout, stderr, code }, sessionId) {
    if (code === null) return false
    const diagnostics = [stderr]
    for (const line of stdout.split(/\r?\n/)) {
      if (!line.trim()) continue
      const event = activityObject(line)
      const messageContent = record(event.message).content
      const content = [
        ...(Array.isArray(messageContent) ? messageContent : []),
        ...(Array.isArray(event.content) ? event.content : [])
      ]
      if (content.some((part) => ['tool_use', 'tool_result'].includes(String(record(part).type))))
        return false
      if (event.type === 'system' && event.subtype === 'init') continue
      if (event.type !== 'result' || event.num_turns !== 0 || event.subtype === 'success')
        return false
      diagnostics.push(
        diagnosticStatus(event),
        [
          event.result,
          event.error,
          event.message,
          ...(Array.isArray(event.errors) ? event.errors : [event.errors])
        ]
          .map((v) => {
            if (typeof v === 'string') return v
            if (v === undefined || v === null) return ''
            const item = record(v)
            const statusText = diagnosticStatus(item)
            const detail = typeof item.message === 'string' ? item.message : JSON.stringify(v)
            return (statusText + ' ' + detail).trim()
          })
          .join('\n')
      )
    }
    return matchesMissingSession(diagnostics.join('\n'), sessionId, missing)
  },
  parseReply(result, allowEmpty = false) {
    const terminal = result.stdout
      .split(/\r?\n/)
      .map(activityObject)
      .findLast((e) => e.type === 'result')
    const failed = () =>
      failure(terminal ? JSON.stringify(terminal) : result.stderr, result.code, result.stderr)
    return parseReply(() => {
      if (!terminal) throw new DomainError('Qoder CN 未返回有效的 stream-json 结果。')
      if (terminal.is_error || terminal.subtype !== 'success') throw failed()
      return typeof terminal.result === 'string' ? terminal.result : ''
    }, failed)(result, allowEmpty)
  }
}
