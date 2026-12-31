import { lstatSync, statSync } from 'node:fs'
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, win32, dirname } from 'node:path'
import { parseEnv } from 'node:util'
import { stringify } from 'yaml'
import { dshOfficialProvider, harnessNames, type ReasoningOptions } from '../contracts/agents.ts'
import { DomainError, containsPath, diskPath, guardWritableTemp } from './utils.ts'
import { readModelFile, record } from '../harnesses/models.ts'
import {
  checkedResumeId,
  cliPaths,
  matchesMissingSession,
  completedReply,
  parseReply,
  streamSessionId,
  versionParser
} from './shared.ts'
import type { CandidatePath, CallMode, HarnessAdapter, PreparedCall } from './types.ts'
import {
  resetThinking,
  thinkingFields,
  activityObject,
  describedActivity,
  textActivity,
  toolActivity,
  toolOutcome
} from './activity.ts'
import {
  profiles,
  modelSelection,
  modelEfforts,
  providerRoutes,
  bundledCatalog,
  piAiRoot,
  reasoningLevels,
  modelId
} from './dsh-catalog.ts'

const id = 'dsh',
  desktopLabel = 'DeepSeek Harness Desktop'
const desktopPath =
  /(?:^|[\\/])DeepSeek Harness(?:\.app[\\/]Contents)?[\\/]resources[\\/]runtime[\\/]cli[\\/]bin[\\/]dsh(?:\.cmd)?$/i
export function tokenworksHome(env = process.env, platform = process.platform) {
  const parent =
    platform === 'win32'
      ? env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : join(homedir(), '.config')
  return resolve(env.TOKENWORKS_HOME || join(parent, 'tokenworks-desktop-harness'))
}
function dataPath(path: string) {
  try {
    return diskPath(resolve(path))
  } catch {
    throw new DomainError('无法解析 DSH 或 TokenWorks 数据目录，请检查访问权限和失效的目录链接。')
  }
}
function checkProbeTemp(env = process.env, platform = process.platform) {
  if (containsPath(dataPath(tokenworksHome(env, platform)), dataPath(tmpdir())))
    throw new DomainError('DSH 探针临时目录位于 TokenWorks 数据目录内，已拒绝启动。')
}
function checkedDshHome(path: string, env = process.env, platform = process.platform) {
  const actual = dataPath(path)
  const tw = dataPath(tokenworksHome(env, platform))
  for (const sub of [
    '',
    'sessions',
    'storages',
    'attachment',
    'attachments',
    'attachments/v1',
    'profiles',
    'profiles/desktop',
    'profiles/headless',
    'profiles/web',
    '.credentials.yaml'
  ]) {
    const target = dataPath(join(actual, sub))
    if (containsPath(target, tw) || containsPath(tw, target))
      throw new DomainError(
        'DSH 与 TokenWorks 数据目录重叠，请检查 DSH_HOME、TOKENWORKS_HOME 及子目录链接。'
      )
  }
  return actual
}
const defaultHome = () => join(homedir(), '.dsh')
const desktopHome = (env = process.env) =>
  join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'dsh-desktop', 'harness')
function home(electron = false, env = process.env) {
  if (env.DSH_HOME) return resolve(env.DSH_HOME)
  if (!electron) return defaultHome()
  const desktop = desktopHome(env)
  try {
    return statSync(desktop, { throwIfNoEntry: false })?.isDirectory()
      ? resolve(desktop)
      : defaultHome()
  } catch {
    throw new DomainError('无法检查 DSH Desktop 数据目录，请检查访问权限。')
  }
}
export function dshDataRoots() {
  const paths = [defaultHome(), process.env.DSH_HOME]
  if (process.platform === 'win32') paths.push(desktopHome())
  return paths.flatMap((path) => (path ? [dataPath(path)] : []))
}
const electronEntry = (path: string) => win32.basename(path).toLowerCase() === 'dsh desktop.exe'
const parseVersion = versionParser([
  /^(?:dsh|DeepSeek Harness)(?:\s+version)?[\s:]+v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i
])
const bareVersion = /^\s*v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\s*$/i
const posixPath = (path: string) => path.replaceAll('\\', '/')
const officialModels = [
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-flash',
  'deepseek-v4-flash',
  'deepseek-v4-pro'
]
const blocked = [
  'subagent',
  'agent-team',
  'subagent-spawn-in-process',
  'subagent-fork-in-process',
  'tool-subagent-control',
  'tool-subagent',
  'tool-subagent-fork',
  'tool-agent-team',
  'workflow-ptc',
  'tool-workflow',
  'tool-web'
]
const readOnlyBlocked = [
  'tool-pwsh',
  'tool-bash',
  'tool-jobs',
  'tool-skill',
  'tool-todo',
  'tool-goal',
  'shell-env'
]
const textOnlyBlocked = ['tool-fs', 'tool-fs-search', 'agent-instructions']

function persistentPath(checkout: string | undefined, path: string, label: string) {
  const actual = dataPath(path)
  if (checkout && containsPath(checkout, actual))
    throw new DomainError(
      `DeepSeek Harness 的 ${label} 位于工作区内，无法在只读调用中保存会话。请启用无痕会话或将 ${label} 移至工作区之外。`
    )
  return actual
}

async function checkCheckoutEnv(workspace: string) {
  const label = '工作区'
  const unreadable = () =>
    new DomainError('无法安全读取' + label + '环境文件，DeepSeek Harness 已阻止调用。')
  for (const name of ['.env', '.env.local']) {
    const file = await lstat(join(workspace, name)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw unreadable()
    })
    if (!file) continue
    if (!file.isFile()) throw unreadable()
    const text = await readModelFile(workspace, name)
    if (text === null) throw unreadable()
    if (Object.keys(parseEnv(text)).some((key) => /^(?:export\s+)?(?:GIT_|HARNESSCUE_)/i.test(key)))
      throw new DomainError(
        label + '环境文件包含 Git 或 HarnessCue 变量，DeepSeek Harness 无法安全隔离，已阻止调用。'
      )
  }
}

export function buildCall(
  mode: CallMode,
  ephemeral: boolean,
  resumeSessionId?: string,
  patch?: string,
  profile = 'headless'
) {
  const session = checkedResumeId(resumeSessionId, !ephemeral)
  return {
    scratch: mode === 'text',
    flags: [
      '--profile',
      profile,
      ...(patch ? ['--patch', posixPath(patch)] : []),
      '--json',
      '--permission-mode',
      mode === 'write' ? 'workspace-write' : 'read-only',
      '--approval-policy',
      'never',
      ...(session ? ['--session-id', session] : []),
      '-'
    ]
  }
}

export const dsh: HarnessAdapter = {
  id,
  name: harnessNames[id],
  parseVersion,
  capabilities: {
    supportsFast: false,
    supportsEffort: true,
    supportsEphemeral: true,
    supportsWrite: true,
    supportsWorkspaceRead: true,
    supportsSessionResume: true,
    sandboxLevel: 'os-sandbox',
    sessionNote:
      '开启无痕时将临时会话隔离到临时目录并随调用销毁。关闭后会话写入当前 DSH 数据目录的 sessions 子目录。'
  },
  protectedTempRoots: () => [...dshDataRoots(), dataPath(tokenworksHome())],
  resolveLaunch(path, platform = process.platform, env = process.env) {
    // Injected discovery environments may differ from the running process.
    if (env !== process.env) {
      checkedDshHome(home(false, env), env, platform)
      checkProbeTemp(env, platform)
    }
    if (platform !== 'win32') return null
    const executable = diskPath(path)
    if (!electronEntry(executable)) {
      if (electronEntry(path)) throw new DomainError('DSH Desktop 入口指向了其他程序。')
      return null
    }
    const install = dirname(executable)
    const archive = join(install, 'resources', 'app.asar')
    // Check the archive boundary, never the Electron-only virtual script path.
    if (
      !lstatSync(archive, { throwIfNoEntry: false })?.isFile() ||
      !containsPath(install, diskPath(archive))
    )
      throw new DomainError('DSH Desktop 缺少有效的安装目录内 resources/app.asar，已拒绝启动。')
    return {
      prefixFlags: [join(archive, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')],
      env: { ELECTRON_RUN_AS_NODE: '1', DSH_HOME: checkedDshHome(home(true, env), env, platform) }
    }
  },
  discoverPaths(env) {
    const entries: CandidatePath[] = cliPaths(id, env)
    const local = env.env.LOCALAPPDATA
    if (env.platform === 'win32' && local)
      entries.push({
        path: win32.join(local, 'Programs', 'DSH Desktop', 'DSH Desktop.exe'),
        source: 'desktop-bundled',
        sourceLabel: 'DSH Desktop'
      })
    const path =
      env.platform === 'win32' && local
        ? win32.join(
            local,
            'Programs',
            'DeepSeek Harness',
            'resources',
            'runtime',
            'cli',
            'bin',
            'dsh.cmd'
          )
        : env.platform === 'darwin'
          ? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
          : null
    return path
      ? [...entries, { path, source: 'desktop-bundled', sourceLabel: desktopLabel }]
      : entries
  },
  classifyPath(entry, realPath, env) {
    if (env.platform === 'win32' && electronEntry(realPath))
      return {
        ...entry,
        path: realPath,
        source: 'desktop-bundled',
        sourceLabel: 'DSH Desktop'
      }
    if (entry.source !== 'custom' && (desktopPath.test(entry.path) || desktopPath.test(realPath)))
      return { ...entry, source: 'desktop-bundled', sourceLabel: desktopLabel }
    return entry
  },
  async verifyCandidate(run) {
    checkedDshHome(home())
    checkProbeTemp()
    const output = await run(['--version'])
    const identified = parseVersion(output, 'custom')
    if (identified) return identified
    const version = bareVersion.exec(output)?.[1]
    return version && /DeepSeek Harness/i.test(await run(['--help'])) ? version : null
  },
  async probeCatalog(_query, _workspace, base, _probeRoot, launch) {
    const root = checkedDshHome(launch?.env?.DSH_HOME ?? home())
    if (base) return base
    const { ordered, configured } = await profiles(root)
    const { routes, invalid } = providerRoutes(ordered)
    const selected = modelSelection(null, null, configured)
    const providers = new Set(routes.keys())
    if (selected.provider !== dshOfficialProvider && !invalid.has(selected.provider))
      providers.add(selected.provider)
    const packageRoot = providers.size ? await piAiRoot(root) : null
    const bundled = new Map(
      await Promise.all(
        [...providers].map(
          async (provider) =>
            [provider, await bundledCatalog(packageRoot, provider, routes.get(provider))] as const
        )
      )
    )
    const models = new Set<string>(),
      reasoning: Record<string, ReasoningOptions> = Object.create(null)
    function options(provider: string, model: string): ReasoningOptions {
      const route = routes.get(provider)
      const levels = invalid.has(provider)
        ? []
        : (modelEfforts(provider, model, route, bundled.get(provider))?.levels ?? [])
      const configuredEffort =
        provider === selected.provider && model === selected.model
          ? selected.reasoningEffort
          : undefined
      const preferred =
        configuredEffort && levels.includes(configuredEffort) ? configuredEffort : route?.reasoning
      return {
        levels,
        defaultLevel: preferred !== undefined && levels.includes(preferred) ? preferred : null
      }
    }
    function optionId(provider: string, model: string) {
      if (invalid.has(provider)) return null
      const option =
        !model.includes('/') && modelSelection(model, null, configured).provider === provider
          ? model
          : provider + '/' + model
      return modelId(option) ? option : null
    }
    function add(provider: string, model: string) {
      const option = optionId(provider, model)
      if (!option) return
      models.add(option)
      reasoning[option] = options(provider, model)
      const qualified = provider + '/' + model
      if (modelId(qualified)) reasoning[qualified] = reasoning[option]
    }
    for (const model of officialModels) add(dshOfficialProvider, model)
    const replacement = routes.get(selected.provider)?.models
    const configuredModel = configured ? optionId(selected.provider, selected.model) : null
    if (
      configuredModel &&
      (!replacement?.length || replacement.some((entry) => entry.id === selected.model))
    )
      add(selected.provider, selected.model)
    for (const [provider, catalog] of bundled) {
      const replacement = routes.get(provider)?.models
      const ids = replacement?.length ? replacement.map((model) => model.id) : catalog.models.keys()
      for (const model of ids) add(provider, model)
    }
    const defaultReasoning = options(selected.provider, selected.model)
    return {
      models: [...models],
      reasoning,
      cliEfforts: reasoningLevels,
      configuredModel,
      defaultReasoning,
      dshDefaultProvider: selected.provider
    }
  },
  modelArguments: () => [],
  buildTextCall({ ephemeral, resumeSessionId }) {
    return buildCall('text', ephemeral, resumeSessionId)
  },
  buildWorkspaceReadCall({ ephemeral, resumeSessionId }) {
    return buildCall('read', ephemeral, resumeSessionId)
  },
  buildWriteCall({ ephemeral, resumeSessionId }) {
    return buildCall('write', ephemeral, resumeSessionId)
  },
  prepareCallNeedsTempDir: true,
  prepareCall: prepareDsh,
  streamJson: true,
  extractSessionId: ({ stdout }) =>
    streamSessionId(stdout, (event) => (event.type === 'session' ? event.sessionId : undefined)),
  isMissingSessionError({ stdout, stderr }, resumeSessionId) {
    const lines = stdout.split(/\r?\n/),
      events = lines.map(activityObject)
    if (
      events.some((event) =>
        [
          'session',
          'status',
          'step_end',
          'tool_call',
          'tool_result',
          'turn_start',
          'turn_end',
          'text',
          'thinking'
        ].includes(String(event.type))
      )
    )
      return false
    if (events.some((event) => event.type === 'final' && record(event.reason).kind !== 'error'))
      return false
    const terminal = events.findLast((event) => event.type === 'error' || event.type === 'final')
    const reason = record(terminal?.reason),
      error = reason.error ?? terminal?.error,
      details = record(error)
    const diagnostic = details.message ?? terminal?.message ?? error
    const plain = lines.filter((line) => !line.trimStart().startsWith('{')).join('\n')
    return matchesMissingSession(
      [details.code, diagnostic, stderr, plain]
        .filter((value) => typeof value === 'string')
        .join('\n'),
      resumeSessionId,
      [/\bsession "(?<id>[^"\r\n]+)" (?:does not exist|was recorded in)\b/gi]
    )
  },
  parseStreamLine: createDshStreamParser(harnessNames[id]),
  parseReply: parseReply((stdout) => completedReply('dsh', stdout))
}

export function createDshStreamParser(
  label: string
): NonNullable<HarnessAdapter['parseStreamLine']> {
  return (line, stream, maskText) => {
    if (stream === 'stderr') return textActivity(line, stream)
    const event = activityObject(line)
    if (
      event.type === 'tool_call' ||
      event.type === 'tool_result' ||
      event.type === 'text' ||
      (event.type === 'status' && (event.phase === 'step_start' || event.phase === 'turn_start'))
    )
      resetThinking(maskText)
    switch (event.type) {
      case 'status':
        if (event.phase === 'turn_start')
          return [{ kind: 'phase', label: label + ' 开始处理', status: 'running' }]
        if (event.phase === 'step_end')
          return [{ kind: 'phase', label: '步骤完成', status: 'completed' }]
        if (event.phase === 'step_start')
          return [
            {
              kind: 'phase',
              label: typeof event.step === 'number' ? '开始步骤 ' + event.step : '开始处理步骤',
              status: 'running'
            }
          ]
        return []
      case 'step_end':
        return [{ kind: 'phase', label: '步骤完成', status: 'completed' }]
      case 'thinking':
        return thinkingFields([event.text, event.delta], [], maskText)
      case 'text':
        return describedActivity('text', 'Agent 输出', event.text, maskText)
      case 'tool_call':
        return toolActivity(event.tool, event.input)
      case 'tool_result':
        return toolOutcome(event.status === 'error' || event.status === 'failed')
      case 'final':
        return record(event.reason).kind !== 'completed'
          ? [{ kind: 'phase', label: label + ' 调用失败', status: 'failed' }]
          : []
      default:
        return []
    }
  }
}

type Preparation = Parameters<NonNullable<HarnessAdapter['prepareCall']>>[0]
export async function prepareDsh(
  {
    tempDir,
    model,
    effort,
    mode,
    ephemeral,
    workspace,
    resumeSessionId,
    launch,
    childEnv = process.env,
    readOnlyDirs
  }: Preparation,
  variant?: {
    root: string
    profile: string
    blocked: string[]
    service: string
    settings: Awaited<ReturnType<typeof profiles>>
    initialize: (home: string) => Promise<void>
  }
): Promise<PreparedCall> {
  if (mode === 'write' && readOnlyDirs?.length) guardWritableTemp(readOnlyDirs, childEnv)
  if (!tempDir) throw new DomainError('缺少 DeepSeek Harness 的隔离配置目录。')
  // Direct adapter calls may supply a directory without going through Runner.scratch().
  if (!variant && containsPath(dataPath(tokenworksHome()), dataPath(tempDir)))
    throw new DomainError('DSH 临时目录位于 TokenWorks 数据目录内，已拒绝调用。')
  const patch = join(tempDir, 'overlay.yml'),
    call = buildCall(mode, ephemeral, resumeSessionId, patch, variant?.profile)
  const checkout =
    mode !== 'write' && (!ephemeral || launch) ? await realpath(workspace) : undefined
  const realRoot = persistentPath(
    checkout,
    variant?.root ?? checkedDshHome(launch?.env?.DSH_HOME ?? home()),
    variant ? 'TOKENWORKS_HOME' : 'DSH_HOME'
  )
  const isolatedHome = join(tempDir, 'dsh-home')
  const storageRoot = ephemeral ? tempDir : realRoot
  const attachmentHome = ephemeral ? isolatedHome : realRoot
  const sessions = persistentPath(checkout, join(storageRoot, 'sessions'), '会话目录')
  const storages = persistentPath(checkout, join(storageRoot, 'storages'), '存储目录')
  for (const ref of readOnlyDirs ?? []) {
    for (const path of [
      realRoot,
      tempDir,
      sessions,
      storages,
      join(attachmentHome, 'attachments', 'v1')
    ])
      persistentPath(ref, path, variant ? 'TOKENWORKS_HOME' : 'DSH_HOME')
    await checkCheckoutEnv(ref)
  }
  const env: NodeJS.ProcessEnv = { DSH_HOME: isolatedHome }
  if (checkout) {
    const attachments = join(attachmentHome, 'attachments')
    // The native attachment store writes below attachments/v1.
    persistentPath(checkout, join(attachments, 'v1'), '附件目录')
    persistentPath(checkout, attachments, '附件目录')
    // Keep the native private spill directory and pin its checked parent before DSH reads checkout .env.
    env[process.platform === 'win32' ? 'TEMP' : 'TMPDIR'] = persistentPath(
      checkout,
      tmpdir(),
      '溢出目录'
    )
  }
  const { ordered, configured } = variant?.settings ?? (await profiles(realRoot))
  const { routes, invalid } = providerRoutes(ordered)
  const selection = modelSelection(model, effort, configured)
  const invalidProvider = invalid.get(selection.provider)
  if (invalidProvider) throw new DomainError(invalidProvider)
  const route = routes.get(selection.provider)
  if (
    !variant &&
    (effort !== null || selection.reasoningEffort !== undefined || route?.reasoning !== undefined)
  ) {
    const catalog =
      selection.provider === dshOfficialProvider
        ? undefined
        : await bundledCatalog(await piAiRoot(realRoot), selection.provider, route)
    const range = modelEfforts(selection.provider, selection.model, route, catalog)
    if (range && !range.advisory) {
      if (effort !== null && !range.levels.includes(effort))
        throw new DomainError(
          '当前 DeepSeek Harness 提供方或模型不支持所选思考强度，请在调用参数中调整后重试。'
        )
      if (
        effort === null &&
        selection.reasoningEffort !== undefined &&
        !range.levels.includes(selection.reasoningEffort)
      )
        delete selection.reasoningEffort
      if (route?.reasoning !== undefined && !range.levels.includes(route.reasoning))
        delete route.reasoning
    }
  }
  // The child loads only the bundled profile. Credentials and persistent
  // storage get explicit paths without inheriting the user's bootstrap files.
  await mkdir(isolatedHome, { mode: 0o700 })
  await variant?.initialize(isolatedHome)
  const rows = [
    {
      id: 'credentials',
      disabled: false,
      config: { dshHome: posixPath(variant ? isolatedHome : realRoot), watch: false }
    },
    { id: 'authorization', disabled: false },
    { id: variant?.service ?? 'deepseek-account', disabled: false },
    ...(routes.size
      ? [{ id: 'llm-pi-ai', config: { providers: Object.fromEntries(routes) } }]
      : []),
    { id: 'agent-default-model', ...(variant ? { disabled: false } : {}), config: selection },
    ...[
      ...blocked,
      ...(variant?.blocked ?? []),
      ...(mode === 'write' ? [] : readOnlyBlocked),
      ...(mode === 'text' ? textOnlyBlocked : [])
    ].map((id) => ({ id, disabled: true })),
    { id: 'session-persistence-jsonl', config: { root: posixPath(sessions) } },
    { id: 'storage-json', config: { root: posixPath(storages) } },
    { id: 'attachment-local', config: { dshHome: posixPath(attachmentHome) } },
    ...(ephemeral
      ? [
          {
            id: 'spill-local',
            config: { root: posixPath(join(tempDir, 'spill')), cleanupPeriodDays: 0 }
          }
        ]
      : [])
  ]
  await writeFile(patch, stringify(rows), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  // Every call using a checkout cwd can load its env files.
  if (!call.scratch) await checkCheckoutEnv(workspace)
  return {
    ...call,
    env,
    sessionIdentity: {
      model: selection.provider + '/' + selection.model,
      effort: selection.reasoningEffort ?? route?.reasoning ?? null
    },
    resumeFlags: ephemeral
      ? undefined
      : (sessionId: string) => buildCall(mode, ephemeral, sessionId, patch, variant?.profile).flags
  }
}
