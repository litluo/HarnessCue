import {
  accessSync,
  constants,
  openSync,
  closeSync,
  lstatSync,
  fstatSync,
  readSync,
  readlinkSync
} from 'node:fs'
import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { dirname, delimiter, isAbsolute, join, parse, resolve, sep } from 'node:path'
import { parse as toml } from 'smol-toml'
import { parseDocument } from 'yaml'
import { qoderConfigRoot } from '../adapters/qodercn.ts'
import { record } from '../harnesses/models.ts'

const remote = (path: string) => /^[\\/]{2}/.test(path)
function localJoin(root: string, ...parts: string[]) {
  return remote(root) ? root : join(root, ...parts)
}
function readLocal(path: string, limit = 4 * 1024 * 1024) {
  if (remote(path) || !isAbsolute(path)) throw new Error()
  const parents: string[] = []
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) parents.push(dir)
  for (const dir of parents.reverse()) if (lstatSync(dir).isSymbolicLink()) throw new Error()
  const before = lstatSync(path, { bigint: true })
  if (!before.isFile()) throw new Error()
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    const info = fstatSync(fd, { bigint: true })
    if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino || info.size > limit)
      throw new Error()
    const data = Buffer.alloc(Number(info.size) + 1)
    let n = 0
    while (n < data.length) {
      const bytes = readSync(fd, data, n, data.length - n, n)
      if (!bytes) break
      n += bytes
    }
    if (n !== Number(info.size)) throw new Error()
    return new TextDecoder('utf8', { fatal: true }).decode(data.subarray(0, n))
  } finally {
    closeSync(fd)
  }
}
function parseDsh(text: string) {
  const doc = parseDocument(text, { logLevel: 'silent' })
  if (doc.errors.length || doc.warnings.length) throw new Error()
  return doc.toJS({ maxAliasCount: 20 })
}

type Check = { id: string; status: 'PASS' | 'WARN' | 'FAIL' | 'INFO'; message: string }
// Resolve each link before inspecting its children. Local Node version-manager junctions are valid.
function localTarget(path: string, depth = 0): string {
  if (remote(path) || !isAbsolute(path) || depth > 32) throw new Error()
  const { root } = parse(path)
  const parts = path.slice(root.length).replaceAll('/', sep).split(sep)
  let current = root
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    if (!lstatSync(current).isSymbolicLink()) continue
    const target = readlinkSync(current)
    if (remote(target)) throw new Error()
    return localTarget(resolve(dirname(current), target, ...parts.slice(i + 1)), depth + 1)
  }
  return current
}
function readable(path: unknown, executable = false) {
  if (typeof path !== 'string' || remote(path) || !isAbsolute(path)) return false
  try {
    const target = localTarget(path)
    if (!lstatSync(target).isFile()) return false
    accessSync(target, executable ? constants.X_OK : constants.R_OK)
    return true
  } catch {
    return false
  }
}
function executable(command: unknown) {
  if (typeof command !== 'string' || !command) return false
  const paths = isAbsolute(command)
    ? [command]
    : /[/\\]/.test(command)
      ? []
      : (process.env.PATH ?? '')
          .split(delimiter)
          .filter((dir) => isAbsolute(dir) && !remote(dir))
          .map((dir) => join(dir, command))
  return paths.some((path) =>
    process.platform === 'win32'
      ? readable(/\.exe$/i.test(path) ? path : path + '.exe', true)
      : readable(path, true)
  )
}
function dshServer(value: unknown) {
  if (!Array.isArray(value)) return
  let server: Record<string, unknown> | undefined
  let id: unknown
  for (const row of value) {
    const { insert } = record(row)
    for (const raw of Array.isArray(insert) ? insert : [row]) {
      const item = record(raw)
      const config = record(item.config)
      if (item.name === '@deepseek-ai/dsh-mcp-client' && config.serverName === 'harnesscue') {
        id = item.id
        server = { ...config }
      } else if (server && id && item.id === id) server = { ...server, ...config }
      else continue
      const disabled =
        record(row).disabled === true || item.disabled === true || config.disabled === true
      if (disabled || item.disabled === false || config.disabled === false)
        server.disabled = disabled
    }
  }
  return server
}
export async function diagnoseClient(client: string, platform = process.platform) {
  const home = homedir()
  const dshRoots = process.env.DSH_HOME ? [process.env.DSH_HOME] : [localJoin(home, '.dsh')]
  if (!process.env.DSH_HOME && platform === 'win32')
    dshRoots.push(
      localJoin(
        process.env.APPDATA || localJoin(home, 'AppData', 'Roaming'),
        'dsh-desktop',
        'harness'
      )
    )
  const agy = localJoin(home, '.gemini', 'antigravity')
  const paths: Record<string, string[]> = {
    codex: [localJoin(process.env.CODEX_HOME || localJoin(home, '.codex'), 'config.toml')],
    qodercn:
      client === 'qodercn'
        ? [
            localJoin(process.cwd(), '.mcp.json'),
            localJoin(qoderConfigRoot(process.env, platform), 'settings.json')
          ]
        : [],
    claude: [
      localJoin(process.cwd(), '.mcp.json'),
      localJoin(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json'),
      localJoin(home, '.claude.json')
    ],
    copilot: [
      localJoin(process.env.COPILOT_HOME || localJoin(home, '.copilot'), 'mcp-config.json')
    ],
    antigravity: [
      localJoin(home, '.gemini', 'config', 'plugins', 'harnesscue', 'mcp_config.json'),
      localJoin(agy, 'mcp_config.json'),
      localJoin(agy, 'plugins', 'harnesscue', 'mcp_config.json'),
      localJoin(home, '.gemini', 'antigravity-cli', 'plugins', 'harnesscue', 'mcp_config.json'),
      localJoin(home, '.antigravity', 'mcp_config.json')
    ],
    dsh: dshRoots.flatMap((root) =>
      ['desktop', 'headless', 'web'].map((profile) =>
        localJoin(root, 'profiles', profile, 'cordis.patch.yml')
      )
    )
  }
  if (!Object.hasOwn(paths, client)) throw new Error('未知客户端')
  const checks: Check[] = []
  function add(id: string, status: Check['status'], message: string) {
    checks.push({ id, status, message })
  }
  let server: Record<string, unknown> | undefined
  let conflict = false
  let apps = false
  for (const path of new Set(paths[client])) {
    try {
      const text = readLocal(path)
      const root =
        client === 'codex' ? toml(text) : client === 'dsh' ? parseDsh(text) : JSON.parse(text)
      apps = record(record(root).features).enable_mcp_apps === true
      const projects = record(record(root).projects)
      const cwd = process.cwd()
      const project = record(projects[cwd] ?? projects[cwd.replaceAll('\\', '/')])
      const rootServer = record(
        record(root)[client === 'codex' ? 'mcp_servers' : 'mcpServers']
      ).harnesscue
      const entries =
        client === 'claude'
          ? [record(project.mcpServers).harnesscue, rootServer]
          : [client === 'dsh' ? dshServer(root) : rootServer]
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        if (server && !isDeepStrictEqual(server, entry)) conflict = true
        server ??= record(entry)
      }
      if (server && client !== 'claude' && client !== 'qodercn') break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        add('config', 'WARN', '配置不可读、过大或格式错误，请检查客户端配置文件。')
    }
  }
  if (conflict)
    add(
      'scope',
      'WARN',
      client === 'qodercn'
        ? 'Qoder CN 的项目 .mcp.json 与用户 settings.json 注册冲突，请核对参数和权限。'
        : 'Claude 多个作用域的 harnesscue 注册配置冲突，请核对项目 .mcp.json、用户项目配置与用户根配置的参数和权限。'
    )
  const config = server ?? {}
  const args = Array.isArray(config.args) ? config.args : []
  const registered = server && config.enabled !== false && config.disabled !== true
  add(
    'registration',
    registered ? 'PASS' : 'FAIL',
    registered
      ? '已找到 harnesscue 注册项。'
      : '默认位置未找到有效的 harnesscue 注册项或服务被禁用。'
  )
  add(
    'command',
    executable(config.command) ? 'PASS' : 'FAIL',
    '检查 command 指向的可执行文件或当前 PATH。'
  )
  const script = args[0]
  const entryOk =
    readable(script) &&
    (/\.(?:ts|[cm]?js)$/i.test(script) || (process.platform !== 'win32' && readable(script, true)))
  add('entry', entryOk ? 'PASS' : 'FAIL', '入口应为可读的本地 .ts/.js/.mjs/.cjs 文件或可执行脚本。')
  const validArgs = args.length === 1 || (args.length === 2 && args[1] === '--read-only')
  add(
    'arguments',
    validArgs ? 'PASS' : 'FAIL',
    validArgs
      ? '启动参数符合 stdio 模式。'
      : 'MCP 服务仅接受入口和可选 --read-only，请移除帮助、诊断或维护子命令。'
  )
  const readOnly = args.includes('--read-only')
  add(
    'readOnly',
    readOnly ? 'PASS' : 'WARN',
    readOnly ? '已传 --read-only。' : '未传 --read-only，请核对写入权限。'
  )
  const allow = config.enabled_tools ?? config.tools
  const deny = config.disabled_tools
  const toolBlocked = (name: string) => {
    if (Array.isArray(deny) && deny.includes(name)) return true
    if (allow === undefined) return false
    if (Array.isArray(allow))
      return !allow.includes(name) && !(client === 'copilot' && allow.includes('*'))
    if (client === 'antigravity' && allow && typeof allow === 'object') {
      const rule = record(record(allow)[name])
      return rule.enabled === false || rule.disabled === true || rule.approval_mode === 'deny'
    }
    return true
  }
  const missing = [
    'harness_start',
    'harness_status',
    'harness_cancel',
    'harness_open_monitor',
    'harness_app_snapshot'
  ].filter(toolBlocked)
  add(
    'tools',
    !server ? 'WARN' : missing.length ? 'WARN' : 'PASS',
    !server
      ? '无法检查工具白名单。'
      : missing.length
        ? '请放行 ' + missing.join('、')
        : '本地配置未限制异步审阅和看板工具。'
  )
  if (client === 'codex')
    add('apps', apps ? 'PASS' : 'WARN', '检查 [features] 下 enable_mcp_apps = true。')
  try {
    const override = record(config.env).HARNESSCUE_APP_HTML ?? process.env.HARNESSCUE_APP_HTML
    const html =
      override ?? (entryOk ? join(dirname(script), 'ui', 'monitor.generated.html') : undefined)
    if (typeof html !== 'string' || remote(html) || !readLocal(html, 10 * 1024 * 1024 - 1).trim())
      throw new Error()
    add('html', 'PASS', '本地看板 HTML 已就绪。')
  } catch {
    add('html', 'FAIL', '看板不可读，请检查 HARNESSCUE_APP_HTML 或重新构建。')
  }
  add('render', 'INFO', '重载 MCP 或新建会话后，请在桌面客户端实测看板渲染和刷新。')
  return { client, checks }
}
