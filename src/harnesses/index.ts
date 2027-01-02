import { spawn } from 'node:child_process'
import { access, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import {
  harnessSourceLabels,
  type Harness,
  type HarnessCandidate,
  type HarnessEntryPreference,
  type HarnessId
} from '../contracts/agents.ts'

import { DomainError } from '../adapters/utils.ts'
import { harnessAdapter, harnessAdapters } from '../adapters/registry.ts'
import {
  absoluteEntry,
  agentEnvironment,
  emptyCatalog,
  executableCommand,
  pathApi,
  pathControlCharacters,
  stopTree
} from '../adapters/shared.ts'
import type {
  CandidatePath,
  DiscoveryEnvironment,
  HarnessAdapter,
  InvocationResult,
  Launch,
  ProbeQuery,
  ProbeInteraction
} from '../adapters/types.ts'

type Preferences = Partial<Record<HarnessId, HarnessEntryPreference>>
type FileProbe = { realPath: string; executable: boolean; readable?: boolean }
export type HarnessScanOptions = Partial<DiscoveryEnvironment> & {
  probeRoot?: string
  id?: HarnessId
  file?: (path: string, signal?: AbortSignal) => Promise<FileProbe | null>
}
const probeOutputLimit = 8 * 1024 * 1024

export async function runProbe(
  path: string,
  flags: string[],
  timeout: number,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal
) {
  const { code, stdout, stderr } = await runProbeProcess(
    path,
    flags,
    timeout,
    platform,
    env,
    tmpdir(),
    signal
  )
  if (code !== 0) throw new Error('Harness 探针未正常退出。')
  return stdout.trim() ? stdout : stderr
}

export function runProbeProcess(
  path: string,
  flags: string[],
  timeout: number,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal?: AbortSignal,
  interaction?: ProbeInteraction
) {
  signal?.throwIfAborted()
  const { command, args, script } = executableCommand(path, flags, platform, env)
  return new Promise<InvocationResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: [interaction ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: script,
      detached: platform !== 'win32'
    })
    const output = child.stdout!,
      diagnostics = child.stderr!
    const stdout: Buffer[] = [],
      stderr: Buffer[] = []
    const decoder = interaction ? new StringDecoder('utf8') : undefined
    let pending = '',
      bytes = 0,
      stopping = false,
      settled = false
    function finish(complete: () => void) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      complete()
    }
    function stop(complete: () => void) {
      if (stopping || settled) return
      stopping = true
      child.stdin?.end()
      output.destroy()
      diagnostics.destroy()
      const stopped = () => finish(complete)
      void stopTree(child, platform, env).then(stopped, stopped)
    }
    const fail = (error: unknown) => stop(() => reject(error))
    const abort = () =>
      fail(signal?.reason instanceof Error ? signal.reason : new Error('Harness 探针已取消。'))
    const timer = setTimeout(() => fail(new Error('Harness 探针超时。')), timeout)
    function send(message: unknown) {
      if (!stopping && !settled) child.stdin!.write(JSON.stringify(message) + '\n')
    }
    function collect(chunk: Buffer, output: Buffer[]) {
      if (stopping || settled) return
      bytes += chunk.length
      if (bytes > probeOutputLimit) return fail(new Error('Harness 探针输出超过 8 MiB。'))
      if (!interaction) {
        output.push(chunk)
        return
      }
      if (output !== stdout) return
      pending += decoder!.write(chunk)
      for (
        let newline = pending.indexOf('\n');
        newline !== -1 && !stopping;
        newline = pending.indexOf('\n')
      ) {
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        try {
          if (interaction.onLine(line, send))
            stop(() => resolve({ code: null, stdout: '', stderr: '' }))
        } catch (error) {
          fail(error)
        }
      }
    }
    output.on('data', (chunk: Buffer) => collect(chunk, stdout))
    diagnostics.on('data', (chunk: Buffer) => collect(chunk, stderr))
    output.on('error', fail)
    diagnostics.on('error', fail)
    child.stdin?.on('error', fail)
    child.once('error', (failure) => {
      if (!stopping) fail(failure)
    })
    child.once('close', (code) => {
      if (stopping) return
      if (interaction) finish(() => reject(new Error('Harness 探针在收到完整响应前退出。')))
      else
        finish(() =>
          resolve({
            code,
            stdout: Buffer.concat(stdout).toString('utf8'),
            stderr: Buffer.concat(stderr).toString('utf8')
          })
        )
    })
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    else if (interaction) {
      try {
        send(interaction.initial)
      } catch (error) {
        fail(error)
      }
    }
  })
}

function discovery(options: HarnessScanOptions = {}): DiscoveryEnvironment {
  const { env = process.env, platform = process.platform, home = homedir(), signal } = options
  const childEnv = agentEnvironment(env)
  return {
    env,
    platform,
    home,
    signal,
    async run(path, flags, timeout, _signal, overrides) {
      signal?.throwIfAborted()
      // Probe overrides cannot weaken the delegation fence or restore inherited grants.
      const probeEnv = {
        ...childEnv,
        ...(overrides ? agentEnvironment(overrides) : {}),
        HARNESSCUE_DEPTH: '0',
        HARNESSCUE_MAX_DEPTH: '0'
      }
      const output = await (options.run
        ? options.run(path, flags, timeout, signal, overrides)
        : runProbe(path, flags, timeout, platform, probeEnv, signal))
      signal?.throwIfAborted()
      return output
    }
  }
}

async function collectProbes<T>(probes: Promise<T>[], signal?: AbortSignal): Promise<T[]> {
  if (!signal) return Promise.all(probes)
  // Let every parallel probe finish stopping its process tree before the scan returns.
  const results = await Promise.allSettled(probes)
  signal.throwIfAborted()
  return results.map((result) => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

async function probeFile(path: string, signal?: AbortSignal): Promise<FileProbe | null> {
  signal?.throwIfAborted()
  try {
    if (!(await stat(path)).isFile()) return null
  } catch {
    return null
  }
  signal?.throwIfAborted()
  const realPath = await realpath(path).catch(() => path)
  signal?.throwIfAborted()
  const executable = await access(path, constants.X_OK).then(
    () => true,
    () => false
  )
  const readable =
    executable ||
    (await access(path, constants.R_OK).then(
      () => true,
      () => false
    ))
  return { realPath, executable, readable }
}

function launchQuery(run: ProbeQuery, launch?: Launch | null): ProbeQuery {
  if (!launch) return run
  return (flags, timeout, overrides) =>
    run([...launch.prefixFlags, ...flags], timeout, { ...launch.env, ...overrides })
}
async function probe(
  adapter: HarnessAdapter,
  preference: HarnessEntryPreference,
  env: DiscoveryEnvironment,
  file: typeof probeFile,
  probeRoot?: string
): Promise<Harness> {
  const { mode, customPath } = preference
  const { signal } = env
  signal?.throwIfAborted()
  const api = pathApi(env.platform)
  const windows = env.platform === 'win32'
  const pathKey = (path: string) => (windows ? api.normalize(path).toLowerCase() : path)
  const custom =
    mode === 'custom' &&
    customPath !== null &&
    customPath.length <= 4096 &&
    absoluteEntry(customPath, env.platform) &&
    !pathControlCharacters.test(customPath)
  const entries = mode === 'custom' ? [] : await adapter.discoverPaths(env)
  signal?.throwIfAborted()
  if (custom && customPath)
    entries.unshift({ path: customPath, source: 'custom', sourceLabel: harnessSourceLabels.custom })
  const paths = new Map<string, CandidatePath>()
  for (const entry of entries) {
    if (!absoluteEntry(entry.path, env.platform) || pathControlCharacters.test(entry.path)) continue
    const key = pathKey(entry.path)
    if (!paths.has(key))
      paths.set(key, windows ? { ...entry, path: api.normalize(entry.path) } : entry)
  }

  const located = await collectProbes(
    [...paths.values()].map(async (entry) => {
      signal?.throwIfAborted()
      const info = await file(entry.path, signal)
      signal?.throwIfAborted()
      if (!info) return null
      return { entry: adapter.classifyPath?.(entry, info.realPath, env) ?? entry, info }
    }),
    signal
  )
  const distinct = new Map<string, NonNullable<(typeof located)[number]>>()
  for (const location of located) {
    if (!location) continue
    const canonical = pathKey(api.normalize(location.info.realPath)),
      previous = distinct.get(canonical)
    // A search-path alias of a known bundled executable is still bundled.
    if (
      !previous ||
      (location.entry.source === 'desktop-bundled' &&
        (previous.entry.source === 'cli' ||
          (previous.entry.source === 'desktop-bundled' &&
            pathKey(location.entry.path) === canonical)))
    )
      distinct.set(canonical, location)
  }
  const priority = { custom: 0, cli: 1, 'desktop-bundled': 2 }
  const ordered = [...distinct.values()].sort(
    (a, b) => priority[a.entry.source] - priority[b.entry.source]
  )
  const helpByPath = new Map<string, Promise<string>>()
  const query =
    (path: string) =>
    (flags: string[], timeoutMs = 5000, overrides?: NodeJS.ProcessEnv) => {
      if (overrides) return env.run(path, flags, timeoutMs, signal, overrides)
      if (flags.length !== 1 || flags[0] !== '--help') return env.run(path, flags, timeoutMs)
      const help = helpByPath.get(path) ?? env.run(path, flags, timeoutMs)
      helpByPath.set(path, help)
      return help
    }
  const candidates = await collectProbes(
    ordered.map(async ({ entry, info }) => {
      signal?.throwIfAborted()
      const { path, source, sourceLabel, skipVerifyReason } = entry
      const result: HarnessCandidate = {
        path,
        source,
        sourceLabel,
        version: null,
        status: 'unverified'
      }
      if (skipVerifyReason) return { ...result, note: skipVerifyReason }
      if (mode !== 'auto' && mode !== 'custom' && source !== mode)
        return { ...result, note: '当前入口模式未启用此来源，未执行探测。' }

      try {
        executableCommand(path, ['--version'], env.platform, env.env)
      } catch {
        return {
          ...result,
          note: '此 Windows 启动脚本路径含有无法安全传递的字符。请检查 .cmd/.bat 路径中的 %、!、& 等特殊字符，或指定可信 .exe。'
        }
      }
      try {
        const launch = adapter.resolveLaunch?.(path, env.platform, env.env)
        if (!info.executable && !launch?.executable)
          return { ...result, note: '当前账户无法执行此文件。' }
        if (launch?.executable && info.readable === false)
          return { ...result, note: '当前账户无法读取此文件。' }
        const run = launchQuery(query(launch?.executable ?? path), launch)
        const verification = adapter.verifyCandidate
          ? await adapter.verifyCandidate(run, source, probeRoot, launch, path)
          : adapter.parseVersion(await run(['--version']), source)
        if (typeof verification === 'string')
          return { ...result, status: 'ready' as const, version: verification }
        if (verification) return { ...result, ...verification }
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof DomainError && adapter.optional && !adapter.resolveLaunch)
          return { ...result, note: '可选入口配置不可用，请检查独立数据目录与模型配置。' }
        if (error instanceof DomainError && adapter.resolveLaunch)
          return { ...result, note: error.message }
        if ((error as NodeJS.ErrnoException).code === 'EPERM')
          return {
            ...result,
            note: '启动探测进程被操作系统拒绝 (EPERM)。请检查宿主沙箱是否限制子进程或标准输入输出管道，在本机终端运行 --doctor 对照。'
          }
      }
      return { ...result, note: '执行 --version 未能识别为 ' + adapter.name + ' 入口。' }
    }),
    signal
  )
  const ready = (source: HarnessCandidate['source']) =>
    candidates.find((candidate) => candidate.source === source && candidate.status === 'ready')
  let selected =
    mode === 'auto'
      ? (ready('cli') ?? ready('desktop-bundled') ?? candidates[0])
      : mode === 'custom'
        ? candidates[0] // Custom discovery supplies only the explicitly selected path.
        : (ready(mode) ??
          (adapter.id === 'qodercn' ? candidates.find((c) => c.source === mode) : undefined))
  let preferenceError: string | null = null
  if (mode === 'custom' && selected?.status !== 'ready')
    preferenceError = selected?.note ?? '手动指定的路径不存在或未指向可执行文件。'
  else if (mode === 'cli' && !selected) preferenceError = '未发现通过验证的纯 CLI 入口。'
  else if (mode === 'desktop-bundled' && !selected)
    preferenceError = '未发现通过验证的 Desktop 内置入口。'

  signal?.throwIfAborted()
  if (!selected && !adapter.optional && env.platform === 'win32' && adapter.id !== 'codex')
    preferenceError =
      (preferenceError ?? '未发现入口。') +
      ' 请核对沙箱中的 LOCALAPPDATA 是否缺失或指向其他用户目录，并检查 PATH。'
  let catalog = emptyCatalog()
  while (selected?.status === 'ready') {
    try {
      const launch = adapter.resolveLaunch?.(selected.path, env.platform, env.env)
      catalog = await adapter.probeCatalog(
        launchQuery(query(launch?.executable ?? selected.path), launch),
        undefined,
        undefined,
        probeRoot,
        launch
      )
      break
    } catch (error) {
      signal?.throwIfAborted()
      if (!adapter.optional && !(error instanceof DomainError && adapter.resolveLaunch)) throw error
      selected.status = 'unverified'
      selected.note =
        error instanceof DomainError && adapter.resolveLaunch
          ? error.message
          : '可选入口配置不可用，请检查独立数据目录与模型配置。'
      const next = mode === 'auto' ? (ready('cli') ?? ready('desktop-bundled')) : ready(mode)
      if (!next) {
        preferenceError = selected.note
        break
      }
      selected = next
    }
  }
  signal?.throwIfAborted()
  const capabilities =
    adapter.id === 'copilot'
      ? {
          ...adapter.capabilities,
          supportsEffort: Boolean(catalog.copilotEffortFlag && catalog.cliEfforts.length)
        }
      : adapter.capabilities
  return {
    ...catalog,
    id: adapter.id,
    capabilities,
    preference,
    preferenceError,
    candidates,
    status: selected?.status ?? 'missing',
    path: selected?.path ?? null,
    version: selected?.version ?? null,
    source: selected?.source ?? null,
    sourceLabel: selected?.sourceLabel ?? null
  }
}

export function visibleHarness(h: Harness) {
  return (
    !harnessAdapter(h.id).optional ||
    h.status !== 'missing' ||
    h.preference.mode !== 'auto' ||
    !!h.preferenceError
  )
}
export function scanHarnesses(searchPath?: string): Promise<Harness[]>
export function scanHarnesses(
  preferences: Preferences,
  options?: HarnessScanOptions
): Promise<Harness[]>
export function scanHarnesses(input?: Preferences | string, options?: HarnessScanOptions) {
  const preferences = typeof input === 'string' ? {} : (input ?? entryPreferences(options?.env))
  const env = discovery(
    typeof input === 'string' ? { env: { ...process.env, PATH: input } } : options
  )
  return collectProbes(
    harnessAdapters
      .filter((a) => !options?.id || a.id === options.id)
      .map((adapter) =>
        probe(
          adapter,
          preferences[adapter.id] ?? { mode: 'auto', customPath: null },
          env,
          options?.file ?? probeFile,
          options?.probeRoot
        )
      ),
    env.signal
  ).then((rows) => (options?.id ? rows : rows.filter(visibleHarness)))
}

function workspaceHarnesses(harnesses: Harness[], workspace: string, signal?: AbortSignal) {
  const env = discovery({ signal })
  return collectProbes(
    harnesses.map(async (harness) => {
      signal?.throwIfAborted()
      const {
        path,
        models,
        reasoning,
        cliEfforts,
        configuredModel,
        defaultReasoning,
        copilotEffortFlag,
        dshDefaultProvider
      } = harness
      if (harness.status !== 'ready' || !path) return harness
      const adapter = harnessAdapter(harness.id)
      const launch = adapter.resolveLaunch?.(path, env.platform, env.env)
      const catalog = await adapter.probeCatalog(
        launchQuery(
          (flags, timeoutMs = 5000, overrides) =>
            env.run(launch?.executable ?? path, flags, timeoutMs, signal, overrides),
          launch
        ),
        workspace,
        {
          models,
          reasoning,
          cliEfforts,
          configuredModel,
          defaultReasoning,
          copilotEffortFlag,
          dshDefaultProvider
        },
        undefined,
        launch
      )
      return { ...harness, ...catalog }
    }),
    signal
  )
}

// Cache and coalesce by entry settings so a stale in-flight scan can never
// replace the inventory used for later runs after a preference changes.
export function harnessInventory(
  readPreferences: () => Preferences = entryPreferences,
  options?: HarnessScanOptions,
  signal = options?.signal
) {
  type Scan = { promise: Promise<Harness[]>; controller: AbortController; readers: number }
  let current: { key: string; snapshot?: Harness[]; pending?: Scan } | undefined
  const inFlight = new Set<Promise<Harness[]>>()
  function track(pending: Promise<Harness[]>) {
    inFlight.add(pending)
    const settled = () => {
      inFlight.delete(pending)
    }
    void pending.then(settled, settled)
    return pending
  }
  const scoped = options?.id ? [harnessAdapter(options.id)] : harnessAdapters
  const keyOf = (preferences: Preferences) =>
    JSON.stringify(
      scoped.map(({ id }) => [preferences[id]?.mode ?? 'auto', preferences[id]?.customPath ?? null])
    )
  async function inventory(
    refresh = false,
    caller?: AbortSignal,
    probeRoot?: string
  ): Promise<Harness[]> {
    signal?.throwIfAborted()
    caller?.throwIfAborted()
    const preferences = readPreferences()
    const key = keyOf(preferences)
    if (current?.key !== key) current = { key }
    const cache = current
    if (!cache.pending) {
      if (cache.snapshot && !refresh) return cache.snapshot
      const controller = new AbortController()
      const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
      const promise = track(
        scanHarnesses(preferences, { ...options, signal: combined, probeRoot })
          .then((result) => {
            combined.throwIfAborted()
            return (cache.snapshot = result)
          })
          .finally(() => {
            if (cache.pending?.controller === controller) cache.pending = undefined
          })
      )
      cache.pending = { promise, controller, readers: 0 }
    }
    const scan = cache.pending
    scan.readers++
    // A cancelled task may release its probe without stopping another task's shared discovery.
    let abort: () => void
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(caller?.reason)
    })
    caller?.addEventListener('abort', abort!, { once: true })
    try {
      return await Promise.race([scan.promise, cancelled])
    } finally {
      caller?.removeEventListener('abort', abort!)
      if (--scan.readers === 0 && cache.pending === scan) {
        cache.pending = undefined
        scan.controller.abort()
        await scan.promise.catch(() => {})
      }
    }
  }
  return Object.assign(inventory, {
    peek: () =>
      current?.snapshot && current.key === keyOf(readPreferences()) ? current.snapshot : null,
    workspace(harnesses: Harness[], root: string, caller?: AbortSignal) {
      if (signal?.aborted) return Promise.reject(signal.reason)
      const combined = signal && caller ? AbortSignal.any([signal, caller]) : (caller ?? signal)
      return track(workspaceHarnesses(harnesses, root, combined))
    },
    async drain() {
      // Shutdown aborts the service signal before draining, so no new scans can enter.
      await Promise.allSettled(inFlight)
    }
  })
}

export function entryPreferences(env = process.env): Preferences {
  const entries: Preferences = {}
  for (const { id } of harnessAdapters) {
    const customPath = env['HARNESSCUE_ENTRY_' + id.toUpperCase()]
    if (customPath) entries[id] = { mode: 'custom', customPath }
  }
  return entries
}
