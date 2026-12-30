import { appVersion } from '../contracts/tools.ts'
import { createHash } from 'node:crypto'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { DomainError, containsPath, diskPath } from './utils.ts'
import { isEffortId, isModelId, readModelFile, record } from '../harnesses/models.ts'
import { absoluteEntry, pathControlCharacters } from './shared.ts'
import type { CallOptions, CallProbe } from './types.ts'
import { parseCodexCloudPolicy } from './codex-cloud-policy.ts'
import { codexPlatformPolicy } from './codex-platform-policy.ts'

const disable = (features: string[]) => features.flatMap((feature) => ['--disable', feature])
const blocked = ['multi_agent', 'multi_agent_v2', 'plugins', 'computer_use', 'apps', 'hooks']
const mcpBase = 'mcp_servers={}'
const offlineProxy = 'http://127.0.0.1:0'
const offlineEnv = {
  HTTP_PROXY: offlineProxy,
  HTTPS_PROXY: offlineProxy,
  ALL_PROXY: offlineProxy,
  NO_PROXY: '',
  http_proxy: offlineProxy,
  https_proxy: offlineProxy,
  all_proxy: offlineProxy,
  no_proxy: ''
}
// Codex accepts absolute paths as raw values, including paths with spaces in Windows launch scripts.
const logFlag = (path: string) =>
  'log_dir=' + (process.platform === 'win32' ? path.replaceAll('\\', '/') : path)

const rejectedConfig = () => new DomainError('无法安全读取或解析 Codex 配置，已阻止调用。')
const unverifiedMcp = () => new DomainError('无法核验 Codex MCP 服务已全部禁用，已阻止调用。')
const proxyFeatures = ['respect_system_proxy', 'system_proxy_fallback'] as const
const forcedProxy = (feature: (typeof proxyFeatures)[number]) =>
  new DomainError('Codex 受管策略强制启用 ' + feature + '，无法隔离离线探针。')
const forcedEndpoint = () =>
  new DomainError('Codex 受管策略覆盖 chatgpt_base_url，无法约束离线探针的访问地址。')
const unverifiedMdm = () =>
  new DomainError('无法安全离线预检 Codex 的 macOS MDM 受管策略，已阻止调用。')
const unreadableCloudPolicy = () =>
  new DomainError('无法安全读取或解析 Codex 云策略缓存，已阻止调用。')

async function configEntry(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw rejectedConfig()
  }
}

type ConfigFingerprints = Map<string, string | null>
type ConfigSource = {
  kind: 'system' | 'user' | 'managed' | 'requirements' | 'project'
  path: string
}
type ConfigLayer = {
  kind: ConfigSource['kind'] | 'session' | 'merged'
  base: string
  config: Record<string, unknown>
}

function rememberConfig(files: ConfigFingerprints, path: string, fingerprint: string | null) {
  if (files.has(path) && files.get(path) !== fingerprint) throw rejectedConfig()
  files.set(path, fingerprint)
}

async function readConfigText(
  files: ConfigFingerprints,
  path: string,
  root = dirname(path),
  relative = basename(path)
) {
  const entry = await configEntry(path)
  if (!entry) {
    rememberConfig(files, path, null)
    return null
  }
  if (!entry.isFile()) throw rejectedConfig()
  const source = await readModelFile(root, relative)
  if (source === null) throw rejectedConfig()
  rememberConfig(files, path, entry.size + ':' + createHash('sha256').update(source).digest('hex'))
  return source
}

async function checkedConfig(
  files: ConfigFingerprints,
  path: string,
  root = dirname(path),
  relative = basename(path)
) {
  const source = await readConfigText(files, path, root, relative)
  if (source === null) return {}
  try {
    return parseToml(source)
  } catch {
    throw rejectedConfig()
  }
}

function systemConfigSources(
  home: string,
  platformPolicy: Awaited<ReturnType<typeof codexPlatformPolicy.read>>
): ConfigSource[] {
  const windows = process.platform === 'win32'
  const { systemDirectory, programData, requirementsPath } = platformPolicy
  const directories = systemDirectory
    ? [systemDirectory]
    : windows
      ? [
          ...(process.env.ProgramData ? [join(process.env.ProgramData, 'OpenAI', 'Codex')] : []),
          join(programData ?? 'C:\\ProgramData', 'OpenAI', 'Codex')
        ]
      : ['/etc/codex']
  const sources: ConfigSource[] = []
  for (const directory of directories) {
    sources.push(
      { kind: 'system', path: join(directory, 'config.toml') },
      { kind: 'requirements', path: join(directory, 'requirements.toml') }
    )
    if (!windows) sources.push({ kind: 'managed', path: join(directory, 'managed_config.toml') })
  }
  sources.push({ kind: 'user', path: join(home, 'config.toml') })
  if (requirementsPath) sources.push({ kind: 'requirements', path: requirementsPath })
  const extra: Partial<Record<ConfigSource['kind'], string>> = {
    system: process.env.HARNESSCUE_CODEX_SYSTEM_CONFIG,
    managed: process.env.HARNESSCUE_CODEX_MANAGED_CONFIG,
    requirements: process.env.HARNESSCUE_CODEX_REQUIREMENTS_CONFIG
  }
  for (const kind of ['system', 'managed', 'requirements'] as const) {
    const path = extra[kind]
    if (path) sources.push({ kind, path })
  }
  const unique = new Map<string, ConfigSource>()
  for (const { kind, path } of sources) {
    const absolute = resolve(path)
    const key = kind + ':' + (windows ? absolute.toLowerCase() : absolute)
    if (!unique.has(key)) unique.set(key, { kind, path: absolute })
  }
  return [...unique.values()]
}

async function readCloudPolicies(files: ConfigFingerprints, home: string): Promise<ConfigLayer[]> {
  try {
    const entries = await readdir(home).catch((error) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const key = (name: string) => (process.platform === 'win32' ? name.toLowerCase() : name)
    const names = [
      'cloud-config-bundle-cache.json',
      ...entries
        .map(key)
        .filter((name) => /^managed-config-[0-9a-f]{64}\.json$/.test(name))
        .sort()
    ]
    const layers: ConfigLayer[] = []
    for (const name of names) {
      const source = await readConfigText(files, join(home, name))
      if (source !== null)
        layers.push(...parseCodexCloudPolicy(source).map((layer) => ({ ...layer, base: home })))
    }
    return layers
  } catch {
    throw unreadableCloudPolicy()
  }
}

async function checkMdm() {
  const injected = process.env.HARNESSCUE_CODEX_MDM_PATH
  if (!injected) return
  const entry = await configEntry(resolve(injected)).catch(() => {
    throw unverifiedMdm()
  })
  if (entry) throw unverifiedMdm()
}

async function readLayer(
  files: ConfigFingerprints,
  { kind, path }: ConfigSource
): Promise<ConfigLayer> {
  const base = dirname(path)
  const config =
    kind === 'project'
      ? await checkedConfig(files, path, dirname(base), join('.codex', 'config.toml'))
      : await checkedConfig(files, path)
  return { kind, base, config }
}

function markerList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    !value.every(
      (marker) =>
        typeof marker === 'string' &&
        marker.trim() &&
        marker.isWellFormed() &&
        !pathControlCharacters.test(marker)
    )
  )
    throw rejectedConfig()
  return value
}

function projectRootMarkers(layers: ConfigLayer[]) {
  let markers = ['.git']
  for (const { config } of layers) markers = markerList(config.project_root_markers) ?? markers
  return markers
}

async function markerEntry(path: string) {
  try {
    return await stat(path)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
      return undefined
    throw rejectedConfig()
  }
}

async function projectSources(workspace: string, markers: string[]): Promise<ConfigSource[]> {
  const first = await realpath(workspace).catch(() => {
    throw rejectedConfig()
  })
  const sources: ConfigSource[] = []
  for (let folder = first; ; folder = dirname(folder)) {
    sources.push({ kind: 'project', path: join(folder, '.codex', 'config.toml') })
    for (const marker of markers) {
      const path = resolve(folder, marker),
        entry = await markerEntry(path)
      if (
        entry &&
        (marker !== '.git' || !entry.isDirectory() || (await markerEntry(join(path, 'HEAD'))))
      )
        return sources.reverse()
    }
    if (!markers.length || dirname(folder) === folder) return sources.slice(0, 1)
  }
}

function requireOutside(checkout: string, path: string, setting: string) {
  let actual: string
  try {
    actual = diskPath(path)
  } catch {
    throw rejectedConfig()
  }
  if (containsPath(checkout, actual))
    throw new DomainError('Codex ' + setting + ' 位于工作区内，已阻止调用。')
}

function checkSessionPaths(checkout: string, home: string) {
  const now = Date.now(),
    sessions = join(home, 'sessions'),
    paths = new Set([sessions])
  for (const offset of [-1, 0, 1]) {
    const utc = new Date(now + offset * 86_400_000),
      local = new Date(now)
    local.setDate(local.getDate() + offset)
    const datePaths = [
      utc.toISOString().slice(0, 10).split('-'),
      [local.getFullYear(), local.getMonth() + 1, local.getDate()].map((part, index) =>
        String(part).padStart(index === 0 ? 4 : 2, '0')
      )
    ]
    for (const date of datePaths)
      for (let parts = 1; parts <= date.length; parts++)
        paths.add(join(sessions, ...date.slice(0, parts)))
  }
  for (const path of paths) requireOutside(checkout, path, '会话目录')
}

function variants(config: Record<string, unknown>) {
  return [config, ...Object.values(record(config.profiles)).map(record)]
}

function checkStoragePath(checkout: string, path: unknown, setting: string, bases: string[]) {
  if (typeof path !== 'string') return
  const fromHome = /^~[\\/]/.test(path)
  for (const base of fromHome ? [homedir()] : new Set(bases))
    requireOutside(checkout, resolve(base, fromHome ? path.slice(2) : path), setting)
}

function checkStoragePaths(checkout: string, layers: ConfigLayer[]) {
  for (const { kind, base, config } of layers) {
    for (const profile of kind === 'merged' ? [config] : variants(config)) {
      for (const key of ['sqlite_home', 'log_dir'] as const) {
        const path = profile[key]
        // A relative merged value has no source directory. Its file layer supplies the base.
        if (
          kind === 'merged' &&
          (typeof path !== 'string' || !absoluteEntry(path, process.platform))
        )
          continue
        checkStoragePath(checkout, path, key, [base])
      }
    }
  }
}

function selectedProfile(configs: Record<string, unknown>[]) {
  return configs.map((config) => config.profile).findLast((profile) => typeof profile === 'string')
}

function profileConfig(config: Record<string, unknown>, profile: string | undefined) {
  const profiles = record(config.profiles)
  return profile !== undefined && Object.hasOwn(profiles, profile) ? record(profiles[profile]) : {}
}

export function fastFlags(fast?: boolean) {
  if (fast === undefined) return []
  return fast
    ? ['-c', 'features.fast_mode=true', '-c', 'service_tier=fast']
    : ['-c', 'features.fast_mode=false', '-c', 'service_tier=default']
}

export function checkServiceTier(fast: boolean | undefined, ...tiers: unknown[]) {
  if (fast !== false) return
  const conflict = tiers.find((tier) => tier === 'fast' || tier === 'priority')
  if (conflict)
    throw new DomainError(
      'Codex 返回 service_tier=' + conflict + '，与 fast: false 冲突，已阻止提交提示词。'
    )
}

function sessionIdentity(
  options: CallOptions,
  layers: ConfigLayer[],
  profile: string | undefined,
  merged: Record<string, unknown> | undefined
) {
  const configs = layers.flatMap(({ config }) => [config, profileConfig(config, profile)])
  const { model, model_reasoning_effort: effort } = Object.assign(
    Object.create(null),
    ...configs,
    merged
  )
  return {
    fast: options.fast,
    model: options.model ?? (isModelId(model) ? model : null),
    effort: options.effort ?? (isEffortId(effort) ? effort : null)
  }
}

function checkOfflineRouting(layers: ConfigLayer[], profile: string | undefined) {
  const hasServer = (config: Record<string, unknown>) =>
    ['config_server', 'config_server_url'].some((key) => config[key] != null)
  if (
    process.env.CODEX_CONFIG_SERVER !== undefined ||
    process.env.CODEX_CONFIG_SERVER_URL !== undefined ||
    layers.some(({ kind, config }) =>
      variants(config).some(
        (row) =>
          hasServer(row) ||
          hasServer(record(row.cloud)) ||
          ((kind === 'managed' || kind === 'requirements') && row.gateway != null)
      )
    )
  )
    throw new DomainError('无法在离线探针中约束 Codex 企业配置服务器路由，已阻止调用。')
  for (const { kind, config } of layers) {
    if (kind !== 'managed' && kind !== 'requirements') continue
    for (const row of kind === 'managed' ? [config, profileConfig(config, profile)] : [config])
      checkForcedRouting(row)
  }
}

function checkForcedRouting(row: Record<string, unknown>) {
  const feature = proxyFeatures.find((key) =>
    [row.features, row.feature_requirements].some((value) => record(value)[key] === true)
  )
  if (feature) throw forcedProxy(feature)
  if (Object.hasOwn(row, 'chatgpt_base_url') && row.chatgpt_base_url !== offlineProxy)
    throw forcedEndpoint()
}

type McpTransport = 'command' | 'url'
type McpServers = Map<string, McpTransport | undefined>

function requireDisabledManagedMcp(managed: Record<string, unknown>) {
  if (
    variants(managed).some((config) =>
      Object.values(record(config.mcp_servers)).some((server) => record(server).enabled !== false)
    )
  )
    throw new DomainError('Codex 受管配置包含未明确禁用的 MCP 服务，已阻止调用。')
}

function configuredMcpServers(configs: Record<string, unknown>[]) {
  const profile = selectedProfile(configs)
  const servers: McpServers = new Map()
  for (const config of configs) {
    const active = profileConfig(config, profile)
    for (const table of [record(config.mcp_servers), record(active.mcp_servers)]) {
      for (const [name, entry] of Object.entries(table)) {
        const { command, url } = record(entry)
        const transport =
          typeof url === 'string' ? 'url' : typeof command === 'string' ? 'command' : undefined
        servers.set(name, transport ?? servers.get(name))
      }
    }
  }
  return servers
}

function mcpDisableFlags(bootstrap: McpServers, effective: McpServers) {
  const quoted: string[] = [],
    bare: string[] = []
  for (const [name, transport] of new Map([...bootstrap, ...effective])) {
    // Codex validates the flags with the user layer before loading other transports.
    // A disabled placeholder of the same kind keeps that validation free of user connection values.
    const needsPlaceholder = bootstrap.get(name) === undefined
    const field = transport ?? 'command',
      placeholder = field === 'url' ? 'http://127.0.0.1:0' : './'
    if (/^[A-Za-z0-9_-]+$/.test(name)) {
      if (needsPlaceholder) bare.push('-c', `mcp_servers.${name}.${field}=${placeholder}`)
      bare.push('-c', `mcp_servers.${name}.enabled=false`)
    } else {
      if (!name.isWellFormed()) throw rejectedConfig()
      const key = JSON.stringify(name).replaceAll('\u007f', '\\u007f')
      const bootstrapField = needsPlaceholder ? `,${field}=${JSON.stringify(placeholder)}` : ''
      quoted.push(`${key}={enabled=false${bootstrapField}}`)
    }
  }
  // The native dotted-path parser splits inside quotes. An inline table preserves these keys.
  return [...(quoted.length ? ['-c', `mcp_servers={${quoted.join(',')}}`] : []), ...bare]
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
  )
}

function reportedPath(value: unknown) {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    pathControlCharacters.test(value) ||
    !absoluteEntry(value, process.platform)
  )
    throw unverifiedMcp()
  return resolve(value)
}

function reportedConfigs(
  value: unknown,
  cwd: string,
  home: string
): { source?: ConfigSource; layer: ConfigLayer; profile?: string }[] {
  if (!Array.isArray(value)) throw unverifiedMcp()
  return value.map((row) => {
    if (
      !plainObject(row) ||
      !plainObject(row.name) ||
      !plainObject(row.config) ||
      typeof row.version !== 'string'
    )
      throw unverifiedMcp()
    const { type, file, dotCodexFolder } = row.name
    let source: ConfigSource | undefined,
      kind: ConfigLayer['kind'] = 'session'
    switch (type) {
      case 'project': {
        const folder = reportedPath(dotCodexFolder)
        if (basename(folder) !== '.codex') throw unverifiedMcp()
        source = { kind: 'project', path: join(folder, 'config.toml') }
        break
      }
      case 'user':
      case 'system':
      case 'managed':
      case 'requirements':
        source = { kind: type, path: reportedPath(file) }
        break
      case 'packagedDefaults':
        source = { kind: 'system', path: reportedPath(file) }
        break
      case 'legacyManagedConfigTomlFromFile':
        source = { kind: 'managed', path: reportedPath(file) }
        break
      case 'mdm':
      case 'legacyManagedConfigTomlFromMdm':
        throw unverifiedMdm()
      case 'enterpriseManaged':
        kind = 'managed'
        break
      case 'sessionFlags':
        break
      default:
        throw unverifiedMcp()
    }
    const profile =
      type === 'user' && typeof row.name.profile === 'string' ? row.name.profile : undefined
    const base = source ? dirname(source.path) : kind === 'managed' ? home : cwd
    return { source, layer: { kind: source?.kind ?? kind, base, config: row.config }, profile }
  })
}

async function enabledMcpServers(
  probe: CallProbe,
  cwd: string,
  home: string,
  overrides: string[],
  logDir: string
) {
  const enabled: McpServers = new Map()
  let initialized = false,
    loaded: ReturnType<typeof reportedConfigs> | undefined,
    markers: string[] | undefined,
    profile: string | undefined
  // config/read loads configuration without starting MCP transports or OAuth discovery.
  try {
    await probe(
      [
        ...disable([...blocked, ...proxyFeatures]),
        '-c',
        mcpBase,
        ...overrides,
        '-c',
        logFlag(logDir),
        '-c',
        'chatgpt_base_url=' + offlineProxy,
        'app-server'
      ],
      cwd,
      {
        env: offlineEnv,
        initial: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { clientInfo: { name: 'harnesscue', version: appVersion } }
        },
        onLine(line, send) {
          const message: unknown = JSON.parse(line)
          if (
            !plainObject(message) ||
            (message.jsonrpc !== undefined && message.jsonrpc !== '2.0') ||
            Object.hasOwn(message, 'error')
          )
            throw unverifiedMcp()
          if (!Object.hasOwn(message, 'id') && typeof message.method === 'string') return false
          if (message.id !== (initialized ? 2 : 1) || !Object.hasOwn(message, 'result'))
            throw unverifiedMcp()
          if (!initialized) {
            if (!plainObject(message.result)) throw unverifiedMcp()
            initialized = true
            send({ jsonrpc: '2.0', method: 'initialized' })
            send({
              jsonrpc: '2.0',
              id: 2,
              method: 'config/read',
              params: { cwd, includeLayers: true }
            })
            return false
          }
          const result = record(message.result),
            config = result.config
          if (!plainObject(config) || !plainObject(config.mcp_servers)) throw unverifiedMcp()
          for (const [name, entry] of Object.entries(config.mcp_servers)) {
            if (
              !name.trim() ||
              !name.isWellFormed() ||
              pathControlCharacters.test(name) ||
              !plainObject(entry) ||
              (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') ||
              (entry.url !== undefined && typeof entry.url !== 'string') ||
              (entry.command !== undefined && typeof entry.command !== 'string')
            )
              throw unverifiedMcp()
            if (entry.enabled !== false)
              enabled.set(
                name,
                typeof entry.url === 'string'
                  ? 'url'
                  : typeof entry.command === 'string'
                    ? 'command'
                    : undefined
              )
          }
          loaded = reportedConfigs(result.layers, cwd, home)
          const feature = proxyFeatures.find((key) => record(config.features)[key] === true)
          if (feature) throw forcedProxy(feature)
          if (Object.hasOwn(config, 'chatgpt_base_url') && config.chatgpt_base_url !== offlineProxy)
            throw forcedEndpoint()
          markers = markerList(config.project_root_markers)
          profile =
            typeof config.profile === 'string'
              ? config.profile
              : loaded.find((row) => row.profile !== undefined)?.profile
          loaded.push({ layer: { kind: 'merged', base: cwd, config } })
          return true
        }
      }
    )
  } catch (error) {
    throw error instanceof DomainError ? error : unverifiedMcp()
  }
  if (!loaded) throw unverifiedMcp()
  return { enabled, loaded, markers, profile, config: loaded.at(-1)!.layer.config }
}

export {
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
}
