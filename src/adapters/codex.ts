import { createHash } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { harnessNames, modelArguments, type ReasoningOptions } from '../contracts/agents.ts'
import { DomainError, guardWritableRoot, guardWritableTemp } from './utils.ts'
import { isEffortId, isModelId, jsonFile, readModelFile, record } from '../harnesses/models.ts'
import { toolFailed } from './network.ts'
import { codexProxyEnv } from './codex-proxy.ts'
import {
  absoluteEntry,
  checkedResumeId,
  cliPaths,
  diagnosticSessionId,
  emptyCatalog,
  matchesMissingSession,
  completedReply,
  parseReply,
  pathControlCharacters,
  streamSessionId,
  versionParser
} from './shared.ts'
import type { CallOptions, HarnessAdapter } from './types.ts'
import { commonEfforts } from './help.ts'
import {
  resetThinking,
  activityObject,
  describedActivity,
  fileActivityName,
  shellActivitySummary,
  textActivity
} from './activity.ts'
import { codexPlatformPolicy } from './codex-platform-policy.ts'

import {
  checkServiceTier,
  fastFlags,
  logFlag,
  rejectedConfig,
  type ConfigFingerprints,
  type ConfigSource,
  type ConfigLayer,
  rememberConfig,
  systemConfigSources,
  readCloudPolicies,
  checkMdm,
  readLayer,
  markerList,
  projectRootMarkers,
  projectSources,
  requireOutside,
  checkSessionPaths,
  variants,
  checkStoragePath,
  checkStoragePaths,
  selectedProfile,
  sessionIdentity,
  checkOfflineRouting,
  checkForcedRouting,
  requireDisabledManagedMcp,
  configuredMcpServers,
  mcpDisableFlags,
  reportedConfigs,
  enabledMcpServers,
  disable,
  blocked,
  mcpBase
} from './codex-config.ts'
const userConfig = () => process.env.CODEX_HOME || join(homedir(), '.codex')
const effortOrder = [...commonEfforts, 'ultra']

export async function codexCatalog(runBundled: () => Promise<string>, directory = userConfig()) {
  let catalog = await jsonFile(directory, 'models_cache.json')
  if (!Array.isArray(catalog.models) || !catalog.models.length) {
    try {
      catalog = record(JSON.parse(await runBundled()))
    } catch {
      return {}
    }
  }
  const result: Record<string, ReasoningOptions> = Object.create(null)
  for (const row of Array.isArray(catalog.models) ? catalog.models : []) {
    if (row?.visibility !== 'list' || !isModelId(row.slug)) continue
    const levels: string[] = []
    for (const entry of Array.isArray(row.supported_reasoning_levels)
      ? row.supported_reasoning_levels
      : []) {
      if (isEffortId(entry?.effort) && !levels.includes(entry.effort)) levels.push(entry.effort)
    }
    result[row.slug] = {
      levels,
      defaultLevel: levels.includes(row.default_reasoning_level)
        ? row.default_reasoning_level
        : null
    }
  }
  return result
}

const id = 'codex'
const desktopLabel = 'Codex Desktop (WindowsApps)'
const desktopPath =
  /(?:^|[\\/])WindowsApps[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]codex\.exe$/i
const args = (model: string | null, effort: string | null) =>
  modelArguments({ harness: id, model, effort })
function isolationFlags(sandbox: string, tools: string[]) {
  return [
    '-c',
    'approval_policy=never',
    '-c',
    mcpBase,
    '-c',
    'web_search=disabled',
    ...(sandbox === 'read-only' ? ['-c', 'project_doc_max_bytes=0'] : []),
    ...disable(tools)
  ]
}
function invocationFlags(
  { ephemeral, model, effort, fast }: CallOptions,
  sandbox: string,
  tools: string[]
) {
  return [
    'exec',
    ...(ephemeral ? ['--ephemeral'] : []),
    '--skip-git-repo-check',
    '--sandbox',
    sandbox,
    '--json',
    ...isolationFlags(sandbox, tools),
    ...fastFlags(fast),
    ...args(model, effort),
    '-'
  ]
}

function resumedFlags(flags: string[], sessionId: string) {
  const session = checkedResumeId(sessionId)
  if (!session) throw new DomainError('原生会话 ID 无效，已阻止续接。')
  const sandboxIndex = flags.indexOf('--sandbox')
  return [
    '-C',
    '.',
    'exec',
    'resume',
    ...flags.slice(1, sandboxIndex),
    '-c',
    'sandbox_mode=' + flags[sandboxIndex + 1],
    ...flags.slice(sandboxIndex + 2, -1),
    session,
    '-'
  ]
}
const missingThread = [
  new RegExp(
    String.raw`\bno rollout found for thread(?: id)?[ \t]+${diagnosticSessionId}(?=[ \t\r\n]|$)`,
    'gi'
  ),
  new RegExp(
    String.raw`\b(?:thread|session)(?: id)?[ \t]+${diagnosticSessionId}[ \t]+not found\b`,
    'gi'
  )
]
export const codex: HarnessAdapter = {
  id,
  name: harnessNames[id],
  capabilities: {
    supportsFast: true,
    supportsEffort: true,
    supportsEphemeral: true,
    supportsWrite: true,
    supportsWorkspaceRead: true,
    supportsSessionResume: true,
    sandboxLevel: 'os-sandbox',
    sessionNote:
      '开启无痕时不保存原生会话。工作区只读调用在只读沙箱中开放只读命令，写入模式使用工作区写沙箱。'
  },
  async discoverPaths(env) {
    const cli = cliPaths(id, env)
    if (env.platform !== 'win32') return cli
    try {
      const powershell = win32.join(
        env.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe'
      )
      const directory = (
        await env.run(
          powershell,
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation)'
          ],
          4000
        )
      ).trim()
      if (!absoluteEntry(directory, 'win32') || pathControlCharacters.test(directory)) return cli
      const path = win32.join(directory, 'app', 'resources', 'codex.exe')
      const pathKey = (s: string) => win32.normalize(s).toLowerCase()
      return [
        ...cli.filter((entry) => pathKey(entry.path) !== pathKey(path)),
        { path, source: 'desktop-bundled', sourceLabel: desktopLabel }
      ]
    } catch {
      return cli
    }
  },
  classifyPath(entry, realPath, env) {
    if (
      env.platform === 'win32' &&
      entry.source !== 'custom' &&
      (desktopPath.test(entry.path) || desktopPath.test(realPath))
    )
      return { ...entry, source: 'desktop-bundled', sourceLabel: desktopLabel }
    return entry
  },
  parseVersion: versionParser([/^codex(?:-cli)?\s+v?(\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?)$/i]),
  async probeCatalog(query, _workspace, base) {
    if (base) return base
    const reasoning = await codexCatalog(() => query(['debug', 'models', '--bundled']))
    let configuredModel: string | null = null,
      configuredEffort: string | null = null
    try {
      const text = await readModelFile(userConfig(), 'config.toml')
      const { model, model_reasoning_effort: effort } = parseToml(text ?? '')
      if (isModelId(model)) configuredModel = model
      if (isEffortId(effort)) configuredEffort = effort
    } catch {
      /* An unreadable config simply leaves the default unspecified. */
    }
    const listed = [...new Set(Object.values(reasoning).flatMap((options) => options.levels))]
    const cliEfforts = listed.length
      ? [
          ...effortOrder.filter((level) => listed.includes(level)),
          ...listed.filter((level) => !effortOrder.includes(level))
        ]
      : [...commonEfforts]
    const configured =
      configuredModel && Object.hasOwn(reasoning, configuredModel)
        ? reasoning[configuredModel]
        : undefined
    if (configured && configuredEffort && configured.levels.includes(configuredEffort))
      configured.defaultLevel = configuredEffort
    const defaultReasoning = configured ?? { levels: cliEfforts, defaultLevel: configuredEffort }
    return {
      ...emptyCatalog(),
      models: Object.keys(reasoning),
      reasoning,
      cliEfforts,
      configuredModel,
      defaultReasoning
    }
  },
  modelArguments: args,
  buildTextCall(options) {
    return {
      scratch: true,
      flags: invocationFlags(options, 'read-only', ['shell_tool', 'unified_exec', ...blocked])
    }
  },
  buildWorkspaceReadCall(options) {
    return { scratch: false, flags: invocationFlags(options, 'read-only', blocked) }
  },
  buildWriteCall(options) {
    return { flags: invocationFlags(options, 'workspace-write', blocked) }
  },
  prepareCallNeedsTempDir: true,
  async prepareCall({ mode, workspace, tempDir, probe, ...options }) {
    const resumeSession = checkedResumeId(options.resumeSessionId, !options.ephemeral)
    const call =
      mode === 'text'
        ? codex.buildTextCall(options)
        : mode === 'read'
          ? codex.buildWorkspaceReadCall(options)
          : codex.buildWriteCall(options)
    const cwd = call.scratch ? tempDir : workspace
    const readOnly = mode !== 'write',
      isolatedExec = readOnly && options.ephemeral
    if (!cwd || (!tempDir && (probe || isolatedExec)))
      throw new DomainError('无法定位 Codex 临时调用目录，已阻止调用。')
    const checkout = await realpath(workspace).catch(() => {
      throw rejectedConfig()
    })
    const home = resolve(cwd, userConfig())
    for (const root of options.readOnlyDirs ?? []) {
      if (tempDir) requireOutside(root, tempDir, '临时调用目录')
      requireOutside(root, home, 'CODEX_HOME')
    }
    if (tempDir) requireOutside(checkout, tempDir, '临时调用目录')
    if (readOnly) requireOutside(checkout, home, 'CODEX_HOME')
    async function isolatedLog(name: string) {
      const path = join(tempDir!, name)
      requireOutside(checkout, path, '临时 log_dir')
      await mkdir(path, { recursive: true, mode: 0o700 })
      return path
    }
    const execLog = isolatedExec ? ['-c', logFlag(await isolatedLog('codex-exec-log'))] : []
    const probeLog = probe ? await isolatedLog('codex-probe-log') : undefined
    const extra: ConfigSource[] = []
    let nativeMarkers: string[] | undefined, nativeProfile: string | undefined
    async function readConfigs() {
      const platformPolicy = await codexPlatformPolicy.read()
      if (!platformPolicy.macPreferencesUnforced) await checkMdm()
      const globals = systemConfigSources(home, platformPolicy)
      // Native layers may reveal new project paths, but a new cache or registry route is policy drift.
      const files: ConfigFingerprints = new Map(),
        cloudFiles: ConfigFingerprints = new Map()
      const base = await Promise.all(globals.map((source) => readLayer(files, source)))
      const cached = await readCloudPolicies(cloudFiles, home)
      for (const [path, fingerprint] of cloudFiles) rememberConfig(files, path, fingerprint)
      const selections = [
        projectRootMarkers(base),
        projectRootMarkers(base.filter((layer) => layer.kind !== 'requirements')),
        projectRootMarkers(base.filter((layer) => layer.kind === 'system' || layer.kind === 'user'))
      ]
      for (const { config } of cached) {
        const markers = markerList(config.project_root_markers)
        if (markers) selections.push(markers)
      }
      if (nativeMarkers) selections.push(nativeMarkers)
      const markers = [
        ...new Map(selections.map((selection) => [JSON.stringify(selection), selection])).values()
      ]
      async function discover(directory: string) {
        const candidates = await Promise.all(
          markers.map((selection) => projectSources(directory, selection))
        )
        // Also cover the root selected before native managed layers are applied.
        return candidates.reduce(
          (outer, paths) => (paths.length > outer.length ? paths : outer),
          []
        )
      }
      const project = await discover(workspace)
      const effectiveProject = call.scratch ? await discover(cwd!) : project
      const sources = [
        ...new Map(
          [...project, ...effectiveProject, ...extra].map((source) => [source.path, source])
        ).values()
      ]
      const local = await Promise.all(sources.map((source) => readLayer(files, source)))
      const effectivePaths = new Set([...effectiveProject, ...extra].map((source) => source.path))
      const all = [...base, ...local]
      const effective = [
        ...all.filter((layer) => layer.kind === 'system'),
        ...all.filter((layer) => layer.kind === 'user'),
        ...local.filter(
          (layer, index) => effectivePaths.has(sources[index].path) && layer.kind === 'project'
        )
      ]
      const profile = selectedProfile(
        [...effective, ...all.filter((layer) => layer.kind === 'managed')].map(
          (layer) => layer.config
        )
      )
      const policySources = JSON.stringify(globals)
      return {
        files,
        cloudFiles,
        cached,
        policySources,
        all,
        effective,
        profile,
        user: base.find((layer) => layer.kind === 'user')!.config
      }
    }
    const writeRefs = mode === 'write' ? options.readOnlyDirs : undefined
    function checkSandbox(config: Record<string, unknown>) {
      const policy = config.sandbox_workspace_write
      if (!writeRefs?.length || policy === undefined) return {}
      const invalid = () =>
        new DomainError('无法核验 Codex sandbox_workspace_write.writable_roots，已阻止调用。')
      if (!policy || typeof policy !== 'object' || Array.isArray(policy)) throw invalid()
      const sandbox = record(policy)
      const roots = sandbox.writable_roots
      if (roots !== undefined) {
        if (!Array.isArray(roots)) throw invalid()
        for (const path of roots) guardWritableRoot(writeRefs, path)
      }
      return sandbox
    }
    function guardWritableLayers(layers: ConfigLayer[]) {
      if (writeRefs?.length)
        for (const { config } of layers) for (const row of variants(config)) checkSandbox(row)
    }
    function guardLayers(layers: ConfigLayer[], profile: string | undefined) {
      guardWritableLayers(layers)
      checkOfflineRouting(layers, profile)
      for (const layer of layers)
        if (layer.kind === 'managed') requireDisabledManagedMcp(layer.config)
      for (const root of options.readOnlyDirs ?? []) {
        requireOutside(root, home, 'CODEX_HOME')
        requireOutside(root, join(home, 'log'), 'log_dir')
        checkStoragePaths(root, layers)
        checkStoragePath(root, process.env.CODEX_SQLITE_HOME, 'CODEX_SQLITE_HOME', [home, cwd!])
        if (!options.ephemeral) checkSessionPaths(root, home)
      }
      if (readOnly) {
        requireOutside(checkout, home, 'CODEX_HOME')
        requireOutside(checkout, join(home, 'log'), 'log_dir')
        checkStoragePath(checkout, process.env.CODEX_SQLITE_HOME, 'CODEX_SQLITE_HOME', [home, cwd!])
        checkStoragePaths(checkout, layers)
        if (!options.ephemeral) checkSessionPaths(checkout, home)
      }
    }
    function guardCachedPolicies(cached: ConfigLayer[]) {
      guardWritableLayers(cached)
      checkStoragePaths(checkout, cached)
      for (const dir of options.readOnlyDirs ?? []) checkStoragePaths(dir, cached)
      checkOfflineRouting(cached, undefined)
      for (const { kind, config } of cached) {
        if (kind === 'managed') requireDisabledManagedMcp(config)
        for (const row of variants(config)) checkForcedRouting(row)
      }
    }
    const {
      files,
      cloudFiles,
      cached,
      policySources,
      user,
      all,
      effective: initial,
      profile
    } = await readConfigs()
    guardLayers(all, profile)
    guardCachedPolicies(cached)
    const bootstrap = configuredMcpServers([user])
    const effective = configuredMcpServers(initial.map((layer) => layer.config))
    let identityLayers = initial,
      merged: Record<string, unknown> | undefined
    let overrides = mcpDisableFlags(bootstrap, effective)
    let recheck: (() => Promise<void>) | undefined
    if (probe && probeLog) {
      async function verifyConfigs(expand = false) {
        const current = await readConfigs()
        if (
          current.policySources !== policySources ||
          current.cloudFiles.size !== cloudFiles.size ||
          (!expand && current.files.size !== files.size) ||
          [...files].some(([path, fingerprint]) => current.files.get(path) !== fingerprint)
        )
          throw rejectedConfig()
        guardLayers(current.all, nativeProfile ?? current.profile)
        guardCachedPolicies(current.cached)
        if (expand)
          for (const [path, fingerprint] of current.files) rememberConfig(files, path, fingerprint)
        return current.effective
      }
      async function registerLayers(loaded: ReturnType<typeof reportedConfigs>, first: boolean) {
        guardLayers(
          loaded.map((row) => row.layer),
          nativeProfile ?? profile
        )
        const added: ConfigLayer[] = []
        for (const { source } of loaded) {
          if (!source || files.has(source.path)) continue
          if (!first) throw rejectedConfig()
          added.push(await readLayer(files, source))
          extra.push(source)
        }
        guardLayers(added, nativeProfile ?? profile)
      }
      recheck = async () => {
        await verifyConfigs()
      }
      const probeServers = async () => {
        const result = await enabledMcpServers(
          probe,
          cwd,
          home,
          [...overrides, ...fastFlags(options.fast)],
          probeLog
        )
        checkServiceTier(options.fast, result.config.service_tier)
        return result
      }
      const first = await probeServers()
      const initialFileCount = files.size
      nativeMarkers = first.markers
      nativeProfile = first.profile
      merged = first.config
      await registerLayers(first.loaded, true)
      identityLayers = await verifyConfigs(true)
      const discovered = configuredMcpServers(identityLayers.map((layer) => layer.config))
      for (const [name, transport] of [...discovered, ...first.enabled])
        effective.set(name, transport ?? effective.get(name))
      const complete = mcpDisableFlags(bootstrap, effective)
      if (
        files.size !== initialFileCount ||
        first.enabled.size ||
        complete.length !== overrides.length ||
        complete.some((arg, index) => arg !== overrides[index])
      ) {
        overrides = complete
        const remaining = await probeServers()
        if (
          JSON.stringify(remaining.markers) !== JSON.stringify(nativeMarkers) ||
          remaining.profile !== nativeProfile
        )
          throw rejectedConfig()
        await registerLayers(remaining.loaded, false)
        if (remaining.enabled.size)
          throw new DomainError(
            'Codex 仍有 MCP 服务处于启用状态，受管策略可能禁止禁用。已阻止调用。'
          )
        merged = remaining.config
        await verifyConfigs()
      }
    }
    const afterMcpBase = call.flags.indexOf(mcpBase) + 1
    const flags = [
      ...call.flags.slice(0, afterMcpBase),
      ...overrides,
      ...execLog,
      ...call.flags.slice(afterMcpBase)
    ]
    // config/read reports session flags and the merged sandbox. Also validate direct CLI overrides.
    const effectiveSandbox = checkSandbox(merged ?? {})
    if (writeRefs?.length) {
      for (let i = 0; i < flags.length; i++) {
        if (flags[i] === '-c' && flags[i + 1]?.startsWith('sandbox_workspace_write')) {
          try {
            checkSandbox(parseToml(flags[i + 1]))
          } catch (error) {
            throw error instanceof DomainError ? error : rejectedConfig()
          }
        }
      }
      guardWritableTemp(writeRefs, options.childEnv ?? process.env, effectiveSandbox)
    }
    const resumeFlags = options.ephemeral
      ? undefined
      : (sessionId: string) => resumedFlags(flags, sessionId)
    const identity = sessionIdentity(
      options,
      [
        ...identityLayers,
        ...all.filter((layer) => layer.kind === 'managed'),
        ...cached.filter((layer) => layer.kind === 'managed')
      ],
      nativeProfile ?? profile,
      merged
    )
    const catalog = options.catalog
    if (
      catalog &&
      options.effort &&
      identity.model &&
      Object.hasOwn(catalog.reasoning, identity.model) &&
      !catalog.reasoning[identity.model].levels.includes(options.effort)
    )
      throw new DomainError(
        'Codex 实际模型 ' + identity.model + ' 不支持显式 effort=' + options.effort + '。'
      )
    // The persistent transport only accepts a policy produced by a complete offline probe.
    const sandbox = readOnly ? 'read-only' : 'workspace-write'
    const serverPolicy =
      options.appServer && recheck && options.ephemeral
        ? {
            flags: [
              ...isolationFlags(
                sandbox,
                mode === 'text' ? ['shell_tool', 'unified_exec', ...blocked] : blocked
              ),
              ...overrides,
              ...execLog,
              ...fastFlags(options.fast),
              '-c',
              'sandbox_mode=' + sandbox,
              '-c',
              'history.persistence=none',
              'app-server'
            ],
            fingerprint: createHash('sha256')
              .update(JSON.stringify([policySources, [...files].sort(), merged, options.fast]))
              .digest('hex'),
            ...(writeRefs?.length
              ? {
                  excludeTmpdirEnvVar: effectiveSandbox.exclude_tmpdir_env_var === true,
                  excludeSlashTmp: effectiveSandbox.exclude_slash_tmp === true
                }
              : {}),
            verify: recheck
          }
        : undefined
    return {
      ...call,
      serverPolicy,
      flags: resumeSession && resumeFlags ? resumeFlags(resumeSession) : flags,
      sessionIdentity: identity,
      resumeFlags
    }
  },
  prepareEnvironment: codexProxyEnv,
  streamJson: true,
  extractSessionId: ({ stdout }) =>
    streamSessionId(stdout, (event) =>
      event.type === 'thread.started' ? event.thread_id : undefined
    ),
  isMissingSessionError({ stdout, stderr }, resumeSessionId) {
    const events = stdout.split(/\r?\n/).map(activityObject)
    if (
      events.some(
        (event) =>
          event.type === 'thread.started' ||
          event.type === 'turn.started' ||
          event.type === 'turn.completed' ||
          event.type === 'item.started' ||
          event.type === 'item.updated' ||
          event.type === 'item.completed'
      )
    )
      return false
    const messages = events
      .filter((event) => event.type === 'turn.failed' || event.type === 'error')
      .map((event) => record(event.error).message ?? event.message ?? event.error)
    if (
      messages.some(
        (message) =>
          typeof message !== 'string' ||
          !matchesMissingSession(message, resumeSessionId, missingThread)
      )
    )
      return false
    return matchesMissingSession([...messages, stderr].join('\n'), resumeSessionId, missingThread)
  },
  parseStreamLine(line, stream, maskText) {
    if (stream === 'stderr') return textActivity(line, stream)
    const event = activityObject(line)
    if (event.type === 'turn.started' || event.type === 'turn.failed') resetThinking(maskText)
    if (event.type === 'turn.started')
      return [{ kind: 'phase', label: 'Codex 开始处理', status: 'running' }]
    if (event.type === 'turn.failed')
      return [{ kind: 'phase', label: 'Codex 调用失败', status: 'failed' }]
    if (event.type !== 'item.started' && event.type !== 'item.completed') return []
    const item = record(event.item),
      completed = event.type === 'item.completed'
    if (
      item.type === 'command_execution' ||
      item.type === 'file_change' ||
      (completed && item.type === 'agent_message')
    )
      resetThinking(maskText)
    switch (item.type) {
      case 'reasoning':
        return describedActivity('thinking', '思考', item.text, maskText)
      case 'agent_message':
        return completed ? describedActivity('text', 'Agent 输出', item.text, maskText) : []
      case 'command_execution': {
        const status = toolFailed(item)
          ? 'failed'
          : completed || item.status === 'completed'
            ? 'completed'
            : 'running'
        return [
          {
            kind: 'tool',
            label: status === 'running' ? '执行命令' : '命令执行结束',
            tool: 'command_execution',
            status,
            detail: shellActivitySummary(item.command, item.exit_code)
          }
        ]
      }
      case 'mcp_tool_call':
        return [
          {
            kind: 'tool',
            label: 'MCP 工具调用',
            status: toolFailed(item) ? 'failed' : completed ? 'completed' : 'running'
          }
        ]
      case 'file_change': {
        const files = Array.isArray(item.changes)
          ? item.changes
              .slice(0, 12)
              .map((change) => fileActivityName(record(change).path))
              .filter(Boolean)
          : []
        return [
          {
            kind: 'tool',
            label: '文件变更',
            tool: 'file_change',
            status: toolFailed(item) ? 'failed' : completed ? 'completed' : 'running',
            detail: files.join('、')
          }
        ]
      }
      default:
        return []
    }
  },
  parseReply: parseReply((stdout) => completedReply('codex', stdout))
}
