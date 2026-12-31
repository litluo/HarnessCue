import { NetworkFailure, retryableFailure, withoutSourceLocations } from './network.ts'
import { record } from '../harnesses/models.ts'
import { spawn, type ChildProcess } from 'node:child_process'
import { posix, win32 } from 'node:path'
import { harnessSourceLabels, type HarnessEntrySource } from '../contracts/agents.ts'
import { DomainError } from './utils.ts'
import { absoluteEntry, gitEnvironment, isNativeSessionId } from './utils.ts'
import { activityObject } from './activity.ts'
import type { Catalog, DiscoveryEnvironment, InvocationResult } from './types.ts'

export const pathApi = (platform: NodeJS.Platform) => (platform === 'win32' ? win32 : posix)
export const pathControlCharacters = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
export function agentEnvironment(source = process.env) {
  const env = gitEnvironment(source)
  for (const key of Object.keys(env))
    if (
      /^(?:HARNESSCUE_|(?:GH_)?COPILOT_(?:CLI_)?(?:ALLOW|AUTO_APPROVE|TRUST|YOLO|BYPASS|SKIP_PERMISSIONS|DANGEROUS|MCP|PERMISSION))/i.test(
        key
      )
    )
      delete env[key]
  return env
}
export { absoluteEntry }
export function cliPaths(
  binaryName: string,
  { env, platform, home }: DiscoveryEnvironment,
  extra: string[] = []
) {
  const api = pathApi(platform)
  // POSIX resolves symlink components before a following "..".
  const append = (dir: string, ...parts: string[]) =>
    platform === 'win32'
      ? api.join(dir, ...parts)
      : dir + (dir.endsWith('/') ? '' : '/') + parts.join('/')
  const fromPath = (env.PATH ?? env.Path ?? '')
    .split(api.delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ''))
  const extensions = platform === 'win32' ? ['.exe', '.cmd', '.bat'] : ['']
  const directories = [
    ...fromPath,
    append(env.USERPROFILE || home, '.local', 'bin'),
    ...(env.APPDATA ? [append(env.APPDATA, 'npm')] : []),
    ...extra
  ]
  return directories
    .filter((dir) => absoluteEntry(dir, platform))
    .flatMap((dir) =>
      extensions.map((ext) => ({
        path: append(dir, binaryName + ext),
        source: 'cli' as const,
        sourceLabel: harnessSourceLabels.cli
      }))
    )
}

export function versionParser(patterns: RegExp[]) {
  return (stdout: string, source: HarnessEntrySource) => {
    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (!lines.length) return null
    for (const line of lines) {
      for (const pattern of patterns) {
        const version = pattern.exec(line)?.slice(1).find(Boolean)
        if (version) return version
      }
    }
    if (source !== 'custom') {
      const bare = /^v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)$/i.exec(lines[0])
      if (bare) return bare[1]
    }
    return null
  }
}

export function executableCommand(
  path: string,
  flags: string[],
  platform = process.platform,
  env = process.env
) {
  if (pathControlCharacters.test(path)) throw new DomainError('可执行文件路径含有控制字符。')
  const script =
    platform === 'win32' && ['.cmd', '.bat'].includes(win32.extname(path).toLowerCase())
  if (!script) return { command: path, args: flags, script }
  // Use forward slashes for Claude directory arguments in quoted Windows batch invocations.
  flags = flags.map((flag, i) => (flags[i - 1] === '--add-dir' ? flag.replaceAll('\\', '/') : flag))
  if (
    /[%"!&|<>^]/.test(path) ||
    flags.some(
      (f) =>
        pathControlCharacters.test(f) || /[^ A-Za-z0-9_.:@/+[\]{}*,=\u00a0-\u{10ffff}-]/u.test(f)
    )
  )
    throw new DomainError(
      '此 Windows 启动脚本无法安全传递调用参数。请检查 .cmd/.bat 路径和参数中的特殊字符，优先指定可信 .exe。'
    )
  const commandLine = '""' + path + '" ' + flags.map((f) => '"' + f + '"').join(' ') + '"'
  if (commandLine.length > 8000)
    throw new DomainError(
      '参数或只读参考目录总长度超出 Windows 批处理限制，请减少目录数量或缩短路径。'
    )
  return {
    command: win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', commandLine],
    script
  }
}

export async function stopTree(
  child: ChildProcess,
  platform = process.platform,
  env = process.env,
  timeoutMs = 5000,
  launch = spawn
): Promise<string | undefined> {
  if (!child.pid) return
  const exited = () => child.exitCode !== null || child.signalCode !== null
  let warning: string | undefined
  if (platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      if (!exited()) warning = '无法结束进程组'
    }
  } else {
    const taskkill = win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    const pid = String(child.pid)
    warning = await new Promise<string | undefined>((resolve) => {
      let killer: ChildProcess
      try {
        killer = launch(taskkill, ['/PID', pid, '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      } catch {
        return resolve('taskkill 启动失败')
      }
      const timer = setTimeout(() => {
        resolve('taskkill 超时')
        killer.kill()
      }, timeoutMs)
      killer.once('error', () => {
        clearTimeout(timer)
        resolve('taskkill 启动失败')
      })
      killer.once('close', (code) => {
        clearTimeout(timer)
        resolve(code === 0 ? undefined : 'taskkill 失败')
      })
    })
  }
  if (warning) {
    if (!exited()) child.kill('SIGKILL')
    warning += '，已降级为仅终止直接子进程，无法确认后代退出。'
  }
  if (!exited())
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, 1500)
      function done() {
        clearTimeout(timer)
        child.off('exit', done)
        resolve()
      }
      child.once('exit', done)
    })
  if (!exited()) warning = '未能确认直接子进程及其后代退出。'
  if (warning) console.error(warning, 'PID', child.pid)
  return warning
}

export const emptyCatalog = (): Catalog => ({
  models: [],
  reasoning: {},
  cliEfforts: [],
  configuredModel: null
})
// Keep structured status fields alongside their message when adapting provider errors.
export function diagnosticStatus({ status, statusCode, code }: Record<string, unknown>) {
  return Object.entries({ status, statusCode, code })
    .filter(([, v]) => typeof v === 'string' || typeof v === 'number')
    .map(([key, v]) => key + ' ' + v)
    .join(' ')
}
function classifiedFailure(raw: string) {
  const diagnostics = withoutSourceLocations(raw)
  if (
    /\b(?:401|403)\b|authentication|unauthorized|not logged in|login required|invalid api key|missing_credential|no api key/i.test(
      diagnostics
    )
  )
    return new DomainError('认证或授权失败，请在本机 CLI 中检查登录状态及模型权限。')
  if (/\b429\b|rate.limit|quota|insufficient.credit/i.test(diagnostics))
    return new DomainError('提供方报告限流或额度不足。')
  if (
    /UNSUPPORTED_REASONING_EFFORT|conflicts with\s+--effort|--effort\s+is not supported|invalid model selection/i.test(
      diagnostics
    )
  )
    return new DomainError('当前 Harness 或所选模型不支持该思考强度或模型参数，请调整后重试。')
  if (
    /unknown option|unexpected argument|unsupported.model|model.not.found|invalid.model/i.test(
      diagnostics
    )
  )
    return new DomainError('当前 Harness 或提供方不支持所选参数或模型。')
  if (
    /network|connection|ECONN|timed? ?out|failed to fetch|stream disconnected|reconnect/i.test(
      diagnostics
    )
  )
    return new DomainError('无法连接模型服务，请检查网络和提供方配置。')
}

export function failure(diagnostics: string, code: number | null, fallback = '') {
  if (code !== null && retryableFailure(diagnostics, fallback)) return new NetworkFailure()
  return (
    classifiedFailure(diagnostics) ??
    classifiedFailure(fallback) ??
    new DomainError('Harness 调用失败（退出码 ' + (code ?? '未知') + '）。请检查本机 CLI 配置。')
  )
}
export function parseReply(
  read: (stdout: string, allowEmpty: boolean) => string,
  failed?: (result: InvocationResult) => DomainError
) {
  return (result: InvocationResult, allowEmpty = false) => {
    if (result.code !== 0)
      throw failed?.(result) ?? failure(result.stderr + '\n' + result.stdout, result.code)
    const reply = read(result.stdout, allowEmpty).trim()
    if (!allowEmpty && !reply) throw new DomainError('Harness 已退出，但没有返回模型文本。')
    return reply
  }
}

export function checkedResumeId(id: string | undefined, enabled = true) {
  if (!enabled || id === undefined) return null
  if (!isNativeSessionId(id)) throw new DomainError('原生会话 ID 无效，已阻止续接。')
  return id
}

export function streamSessionId(stdout: string, read: (event: Record<string, unknown>) => unknown) {
  let id: string | null = null
  for (const line of stdout.split(/\r?\n/)) {
    const candidate = read(activityObject(line))
    if (isNativeSessionId(candidate)) id = candidate
  }
  return id
}

export const diagnosticSessionId = String.raw`(?<quote>["']?)(?<id>[A-Za-z0-9][A-Za-z0-9._:-]{0,127})\k<quote>`

export function matchesMissingSession(
  diagnostics: string,
  resumeSessionId: string,
  patterns: RegExp[]
) {
  const unrelated =
    /(?:^|[\s:(\[])(?:401|403|429)(?:[\s:).,;!\]]|$)|authenticat|unauthori[sz]ed|forbidden|login required|not logged in|invalid api key|missing.credential|permission denied|rate.limit|too many requests|quota|\bhooks?\b[^\r\n]*(?:failed|error)|timed? ?out|ECONN|failed to fetch|failed to load configuration/i
  if (!isNativeSessionId(resumeSessionId) || unrelated.test(diagnostics)) return false
  const ids = patterns.flatMap((pattern) =>
    Array.from(diagnostics.matchAll(pattern), (match) => match.groups?.id)
  )
  return ids.length > 0 && ids.every((id) => id === resumeSessionId)
}

// A partial transcript is not evidence of a successful turn, even for write calls.
export function completedReply(kind: 'codex' | 'dsh', stdout: string) {
  const text: string[] = []
  let success = false,
    diagnostic = ''
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const event = activityObject(line)
    const reason = record(event.reason)
    const failed =
      event.type === 'error' ||
      event.type === 'turn.failed' ||
      event.type === 'turn_failed' ||
      event.error ||
      event.is_error ||
      event.success === false ||
      reason.error ||
      [event.status, event.phase, reason.kind, event.reason].some(
        (v) => typeof v === 'string' && /^(error|failed|cancelled|aborted)$/i.test(v)
      )
    if (failed) {
      diagnostic = line
      text.length = 0
      success = false
      continue
    }
    const terminal =
      kind === 'codex'
        ? event.type === 'turn.completed'
        : event.type === 'final' && reason.kind === 'completed'
    if (terminal) {
      success = true
      diagnostic = ''
      if (event.type === 'final' && typeof event.text === 'string' && event.text.trim())
        replaceText(event.text)
      continue
    }
    if (success) text.length = 0
    success = false
    const item = record(event.item)
    if (
      kind === 'codex' &&
      event.type === 'item.completed' &&
      item.type === 'agent_message' &&
      typeof item.text === 'string'
    )
      replaceText(item.text)
    if (kind === 'dsh' && event.type === 'text' && typeof event.text === 'string')
      text.push(event.text)
  }
  if (diagnostic) throw failure(diagnostic, 0)
  if (!success) throw new DomainError('Harness 输出未包含完整的成功终态。')
  return text.join('')

  function replaceText(value: string) {
    text.length = 0
    text.push(value)
  }
}
