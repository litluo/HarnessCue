import { mkdir, mkdtemp, rm, writeFile, lstat, opendir } from 'node:fs/promises'
import { lstatSync } from 'node:fs'
import { safeTempRoot } from '../runner/scratch.ts'
import { homedir } from 'node:os'
import { join, resolve, win32, dirname } from 'node:path'
import { parseDocument } from 'yaml'
import { harnessNames, type ReasoningOptions } from '../contracts/agents.ts'
import { jsonFile, readLocalBytes, record } from '../harnesses/models.ts'
import { createDshStreamParser, dsh, prepareDsh, buildCall } from './dsh.ts'
import {
  profile,
  providerId,
  modelId,
  providerRoutes,
  modelEfforts,
  reasoningLevels
} from './dsh-catalog.ts'
import { DomainError, containsPath, diskPath } from './utils.ts'
import type { HarnessAdapter, ProbeQuery } from './types.ts'

const blocked = [
  'dsh-wechat',
  'dsh-mail-assistant',
  'eduwork-desktop-pet',
  'tokenworks-remote',
  'eduwork-search',
  'tokenworks-qoder',
  'eduwork-artifact-publish',
  'eduwork-plugin-notifications',
  'tokenworks-skins',
  'tokenworks-hero-scenes',
  'tokenworks-guide',
  'dsh-knowledge-studio',
  'memories',
  'michengai-btw',
  'eduwork-workbench-native',
  'ui-workspace-archive-manager',
  'mermaid'
]
function originalHomes() {
  return [join(homedir(), '.dsh'), process.env.DSH_HOME].flatMap((path) =>
    path ? [diskPath(resolve(path))] : []
  )
}
function protectedTempRoots() {
  const cwd = diskPath(process.cwd())
  const roots = [cwd, ...originalHomes()]
  for (let dir = cwd; dirname(dir) !== dir; dir = dirname(dir)) {
    if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) {
      roots.push(dir)
      break
    }
  }
  return roots
}
function home(checkout?: string) {
  const parent =
    process.platform === 'win32'
      ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : join(homedir(), '.config')
  const root = resolve(process.env.TOKENWORKS_HOME || join(parent, 'tokenworks-desktop-harness'))
  if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new DomainError('TOKENWORKS_HOME 不能指向符号链接。')
  const actual = diskPath(root)
  if (originalHomes().some((other) => containsPath(other, actual) || containsPath(actual, other)))
    throw new DomainError('TOKENWORKS_HOME 必须与 DSH 数据目录分离。')
  function check(path: string) {
    const target = diskPath(path)
    if (checkout && containsPath(checkout, target))
      throw new DomainError('USTC 词元工坊数据目录位于只读工作区内。')
    if (!containsPath(actual, target))
      throw new DomainError('USTC 词元工坊数据路径指向独立数据目录之外，已拒绝调用。')
  }
  check(actual)
  for (const name of [
    'sessions',
    'storages',
    'attachments',
    'attachments/v1',
    'profiles/desktop/cordis.patch.yml',
    'tokenworks-bootstrap.json',
    'tokenworks'
  ])
    check(join(actual, name))
  return { root: actual, check }
}
async function createProfile(root: string) {
  const path = join(root, 'profiles', 'tw')
  await mkdir(path, { recursive: true, mode: 0o700 })
  await writeFile(
    join(path, 'package.json'),
    JSON.stringify({
      name: 'dsh-profile-tw',
      private: true,
      dependencies: {},
      dsh: {
        profile: {
          bundles: [
            '@deepseek-ai/dsh-base',
            '@deepseek-ai/dsh-headless',
            '@ustc/tokenworks-desktop'
          ]
        }
      }
    }),
    { mode: 0o600, flag: 'wx' }
  )
}
async function copyCache({ root, check }: ReturnType<typeof home>, dest: string) {
  await createProfile(dest)
  let remaining = 32 * 1024 * 1024,
    count = 0
  async function copy(name: string, depth = 0): Promise<void> {
    const path = join(root, name)
    check(path)
    const info = await lstat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
    })
    if (!info || info.isSymbolicLink()) return
    if (++count > 512 || depth > 8) throw new DomainError('USTC 词元工坊配置缓存条目过多。')
    if (info.isDirectory() && name.startsWith('tokenworks/')) {
      for await (const child of await opendir(path)) await copy(name + '/' + child.name, depth + 1)
    } else if (info.isFile()) {
      const bytes = await readLocalBytes(root, name)
      if (!bytes || (remaining -= bytes.length) < 0)
        throw new DomainError('USTC 词元工坊缓存过大或无法安全读取。')
      const target = join(dest, name)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
    }
  }
  for (const name of ['tokenworks-account.json', '.credentials.yaml', 'tokenworks-bootstrap.json'])
    await copy(name)
  const nested = await lstat(join(root, 'tokenworks')).catch(() => null)
  if (nested?.isDirectory()) await copy('tokenworks/configuration-updates')
}

async function isolated<T>(run: (root: string) => Promise<T>, probeRoot?: string) {
  const dir = await mkdtemp(join(probeRoot ?? (await safeTempRoot(protectedTempRoots())), 'hc-tw-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
async function bootstrap(query: ProbeQuery, probeRoot: string) {
  return isolated(async (dir) => {
    await createProfile(dir)
    const text = await query(['--profile', 'tw', '--dump-default-config'], 15000, { DSH_HOME: dir })
    const doc = parseDocument(text, { logLevel: 'silent' })
    if (doc.errors.length) throw new DomainError('无法解析 USTC 词元工坊默认配置。')
    const data = doc.toJS({ maxAliasCount: 20 })
    const rows = Array.isArray(data) ? data : record(data).plugins
    const plugin = Array.isArray(rows)
      ? rows.find((row) => record(row).id === 'tokenworks-bootstrap')
      : record(rows ?? data)['tokenworks-bootstrap']
    if (!plugin || typeof plugin !== 'object')
      throw new DomainError('未找到 tokenworks-bootstrap，请核对 USTC 词元工坊入口。')
    return record(record(plugin).config ?? plugin)
  }, probeRoot)
}
function options(details: unknown): ReasoningOptions {
  const text = (
    typeof details === 'string'
      ? details
      : Array.isArray(details)
        ? details.filter((x) => typeof x === 'string').join(' ')
        : ''
  ).toLowerCase()
  const [choices, preferred] = text.split(/默认\s*[:：]?\s*/)
  const levels = reasoningLevels.filter((level) =>
    new RegExp('(?<![a-z0-9_-])' + level + '(?![a-z0-9_-])').test(choices)
  )
  const value = preferred?.match(/^[a-z]+(?![a-z0-9_-])/)?.[0]
  return { levels, defaultLevel: value && levels.includes(value) ? value : null }
}
async function settings(root: string, route: string) {
  const desktop = await profile(root, 'desktop')
  const patch = desktop.get('agent-default-model')
  const last = (await jsonFile(root, 'tokenworks-bootstrap.json')).lastDefaultModel
  const source = modelId(patch?.model)
    ? patch
    : typeof last === 'string'
      ? { model: last }
      : record(last)
  const provider = source.provider ?? route
  const raw = source.model
  const model =
    source.provider == null && typeof raw === 'string' && raw.startsWith(route + '/')
      ? raw.slice(route.length + 1)
      : raw
  const configured =
    providerId(provider) && modelId(model) ? { ...source, provider, model } : undefined
  return { ordered: [desktop], configured }
}
// Qualify slash-containing IDs so campus/vendor/alpha and vendor/alpha stay distinct.
function displayId(route: string, provider: string, id: string) {
  return provider === route && !id.includes('/') ? id : provider + '/' + id
}
const label = harnessNames.tokenworks
export const tokenworks: HarnessAdapter = {
  ...dsh,
  parseStreamLine: createDshStreamParser(label),
  id: 'tokenworks',
  optional: true,
  name: harnessNames.tokenworks,
  capabilities: {
    ...dsh.capabilities,
    sessionNote: '会话使用 USTC 词元工坊独立数据目录，无痕会话随临时目录销毁。'
  },
  discoverPaths({ platform, env }) {
    const paths =
      platform === 'win32' && env.LOCALAPPDATA
        ? [
            win32.join(
              env.LOCALAPPDATA,
              'Programs',
              'tokenworks-desktop',
              'resources',
              'runtime',
              'cli',
              'bin',
              'dsh.cmd'
            )
          ]
        : platform === 'darwin'
          ? ['USTC TokenWorks', '词元工坊', 'TokenWorks'].map(
              (name) => '/Applications/' + name + '.app/Contents/Resources/runtime/cli/bin/dsh'
            )
          : []
    return paths.map((path) => ({ path, source: 'desktop-bundled', sourceLabel: label }))
  },
  classifyPath(entry) {
    return entry.source === 'custom'
      ? entry
      : { ...entry, source: 'desktop-bundled', sourceLabel: label }
  },
  protectedTempRoots,
  verifyCandidate(query, source, probeRoot) {
    return isolated(
      (dir) =>
        dsh.verifyCandidate!((flags, timeout) => query(flags, timeout, { DSH_HOME: dir }), source),
      probeRoot
    )
  },
  async probeCatalog(query, workspace, base, probeRoot) {
    if (base) return base
    const { root } = home()
    const config = await bootstrap(
      query,
      probeRoot ??
        (await safeTempRoot([...protectedTempRoots(), ...(workspace ? [diskPath(workspace)] : [])]))
    )
    const route = providerId(config.routeId) ? config.routeId : 'ustc-llm'
    const { ordered, configured } = await settings(root, route)
    const { routes } = providerRoutes(ordered)
    const models = new Set<string>()
    const reasoning: Record<string, ReasoningOptions> = Object.create(null)
    function add(provider: string, id: string, opt: ReasoningOptions) {
      const key = provider + '/' + id
      if (!modelId(id) || !modelId(key)) return
      const name = displayId(route, provider, id)
      models.add(name)
      reasoning[name] = reasoning[key] = opt
    }
    for (const [id, item] of Object.entries(record(config.modelCatalog)))
      add(route, id, options(record(item).details))
    for (const [provider, custom] of routes) {
      for (const id of custom.models?.length
        ? custom.models.map((m) => m.id)
        : Object.keys(custom.modelOverrides ?? {})) {
        const range = modelEfforts(provider, id, custom, undefined)
        const existing = reasoning[provider + '/' + id]
        const levels = range?.levels ?? existing?.levels ?? []
        add(provider, id, {
          levels,
          defaultLevel:
            custom.reasoning && levels.includes(custom.reasoning)
              ? custom.reasoning
              : range
                ? null
                : (existing?.defaultLevel ?? null)
        })
      }
    }
    const configuredModel = configured
      ? displayId(route, configured.provider, configured.model)
      : null
    if (configuredModel && configured) {
      if (!models.has(configuredModel))
        add(configured.provider, configured.model, { levels: [], defaultLevel: null })
      const opt = reasoning[configuredModel]
      const preferred = record(configured).reasoningEffort
      if (typeof preferred === 'string' && opt?.levels.includes(preferred))
        opt.defaultLevel = preferred
    }
    return {
      models: [...models],
      reasoning,
      configuredModel,
      defaultReasoning: configuredModel ? reasoning[configuredModel] : undefined,
      dshDefaultProvider: route,
      cliEfforts: []
    }
  },
  buildTextCall: (o) => buildCall('text', o.ephemeral, o.resumeSessionId, undefined, 'tw'),
  buildWorkspaceReadCall: (o) => buildCall('read', o.ephemeral, o.resumeSessionId, undefined, 'tw'),
  buildWriteCall: (o) => buildCall('write', o.ephemeral, o.resumeSessionId, undefined, 'tw'),
  async prepareCall(input) {
    const data = home(input.mode === 'write' ? undefined : diskPath(input.workspace))
    if (input.tempDir) {
      const temp = diskPath(input.tempDir)
      if (originalHomes().some((root) => containsPath(root, temp)))
        throw new DomainError('临时目录位于原版 DSH 数据目录内，已拒绝调用。')
    }

    const { root } = data
    const route = input.catalog?.dshDefaultProvider ?? 'ustc-llm'
    const config = await settings(root, route)
    if (!input.model && !config.configured)
      throw new DomainError('USTC 词元工坊未配置默认模型，请显式指定 model。')
    // Null delegates to the live structured provider/model in modelSelection.
    const qualified =
      input.model && !input.model.includes('/') ? route + '/' + input.model : input.model
    const call = await prepareDsh(
      { ...input, model: qualified },
      {
        root,
        profile: 'tw',
        blocked,
        service: 'eduwork-desktop-services',
        settings: config,
        initialize: (dir) => copyCache(data, dir)
      }
    )
    return {
      ...call,
      stdinReady: { pattern: /^tokenworks-bootstrap:\s*配置已应用/, fallbackMs: 8000 }
    }
  },
  // Strip the logger name before credential masking interprets "token..." as a secret key.
  logPrefix: /^\s*(tokenworks-bootstrap):\s*/,
  ignoreLine:
    /^\s*(?:tokenworks-bootstrap:|\[tokenworks-bootstrap\])\s*(?:生图模型\s+\d+\s*个|配置已应用（\d+\s*个模型）|已忽略\s+\d+\s*个[\p{Script=Han} ]*键)\s*$/u
}
