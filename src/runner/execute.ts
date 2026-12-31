import { realpathSync, statSync } from 'node:fs'
import type { CodexPool } from './codex-pool.ts'
import { harnessAdapter } from '../adapters/registry.ts'
import { DomainError } from '../adapters/utils.ts'
import { extractUsage } from '../adapters/usage.ts'
import type { ActivityInput } from '../adapters/redaction.ts'
import type {
  ExecutionObservers,
  CallProbe,
  PreparedCall,
  InvocationResult
} from '../adapters/types.ts'
import type { Task, Request, Session } from '../contracts/tools.ts'
import { reasoningOptions, type Harness } from '../contracts/agents.ts'
import type { Lease } from '../storage/sessions.ts'
import { activityObject } from '../adapters/activity.ts'
import { record } from '../harnesses/models.ts'
import { scratch } from './scratch.ts'
import { runProbeProcess } from '../harnesses/index.ts'
import { resolveEphemeral, childEnvironment } from './environment.ts'
import { redact } from '../adapters/redaction.ts'
import { invoke } from './process.ts'

// Qoder can exit zero after init on a stale handle. The adapter must also match the exact ID.
function rejectedBeforeTurn(result: InvocationResult, allowInitOnly: boolean) {
  if (result.code === null) return false
  let failed = result.code !== 0 || allowInitOnly
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const event = activityObject(line)
    if ((event.type === 'system' && event.subtype === 'init') || event.event === 'init') continue
    if (
      event.type === 'error' ||
      event.type === 'turn.failed' ||
      (event.type === 'result' && event.num_turns === 0 && event.is_error === true) ||
      (event.type === 'final' && record(event.reason).kind === 'error') ||
      (event.event === 'result' &&
        record(event.result).num_turns === 0 &&
        record(event.result).error)
    ) {
      failed = true
      continue
    }
    return false
  }
  return failed
}

export function validateEffort(catalog: Harness, model: string | null, effort: string | null) {
  if (!effort) return
  const selected = model ?? catalog.configuredModel
  const explicit =
    selected && Object.hasOwn(catalog.reasoning, selected) ? catalog.reasoning[selected] : undefined
  const levels = (explicit ?? reasoningOptions(catalog, model)).levels
  if (
    !catalog.capabilities.supportsEffort ||
    (catalog.id === 'copilot' && !catalog.copilotEffortFlag) ||
    !levels.includes(effort)
  )
    throw new DomainError(
      catalog.id +
        ' 的模型 ' +
        (model ?? catalog.configuredModel ?? '默认模型') +
        ' 不支持显式 effort=' +
        effort +
        '。请检查 harness_list 或省略 effort。'
    )
}

export type Turn = ExecutionObservers & {
  redactions?: number
  pool?: CodexPool
  leaseValid?: () => boolean
  pulse?: () => void
  stopIdle?: () => void
  workspace?: string
  launched?: boolean
  lease?: Lease
  invalidatedSession?: string
  next?: Session | null
  beforeWrite?: () => void
  blockWrite?: (warning: string, pid: number | undefined) => void
}

export async function execute(
  task: Task,
  input: Request,
  catalog: Harness,
  turn: Turn,
  signal: AbortSignal,
  emit: (event: ActivityInput) => void
) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await invokeTurn(task, input, catalog, turn, signal, emit, attempt === 0)) return
    emit({ kind: 'phase', label: '原生会话已失效，重新预检并创建会话' })
  }
}

async function invokeTurn(
  task: Task,
  input: Request,
  catalog: Harness,
  turn: Turn,
  signal: AbortSignal,
  emit: (event: ActivityInput) => void,
  first: boolean
) {
  signal.throwIfAborted()
  if (input.fast !== undefined && typeof input.fast !== 'boolean')
    throw new DomainError('fast 必须为布尔值。')
  const { path } = catalog
  if (!path || catalog.status !== 'ready')
    throw new DomainError(catalog.preferenceError || 'Harness 入口未就绪，请运行 --doctor。')
  const { harness, effective_mode: mode } = task
  const workspace = turn.workspace ?? task.cwd
  const adapter = harnessAdapter(harness)
  const pool = harness === 'codex' ? turn.pool : undefined
  const ephemeral = resolveEphemeral(input, Boolean(pool))
  const key = turn.lease?.key
  const model = input.model ?? null,
    effort = input.effort ?? null
  if (effort && (!adapter.capabilities.supportsEffort || !catalog.capabilities.supportsEffort))
    throw new DomainError(harness + ' 当前入口不支持显式 effort。')
  const fast = input.fast
  if (
    fast !== undefined &&
    (!adapter.capabilities.supportsFast || !catalog.capabilities.supportsFast)
  )
    throw new DomainError(harness + ' 当前入口不支持显式 fast 参数。')
  const launch = adapter.resolveLaunch?.(path)
  const readOnlyDirs = task.read_only_dirs
  const prompt = readOnlyDirs?.length
    ? '以下为外部只读参考目录，仅供查阅，严禁修改、创建或删除其中任何文件：\n' +
      readOnlyDirs
        .map((dir) => '- ' + dir.replaceAll('\n', '\\n').replaceAll('\r', '\\r'))
        .join('\n') +
      '\n\n' +
      input.prompt
    : input.prompt
  const options = {
    readOnlyDirs,
    launch,
    fast,
    model,
    effort,
    ephemeral,
    catalog,
    appServer: Boolean(pool)
  }
  const build =
    mode === 'write'
      ? adapter.buildWriteCall
      : mode === 'read'
        ? adapter.buildWorkspaceReadCall
        : adapter.buildTextCall
  const env = childEnvironment()
  const preparedEnv = {
    ...(adapter.prepareEnvironment ? await adapter.prepareEnvironment(env) : env),
    ...launch?.env
  }
  const probe: CallProbe = async (flags, cwd, interaction) => {
    await runProbeProcess(
      launch?.executable ?? path,
      [...(launch?.prefixFlags ?? []), ...flags],
      15000,
      process.platform,
      { ...preparedEnv, ...interaction.env },
      cwd,
      signal,
      interaction
    )
  }
  const protectedRoots = [
    ...(readOnlyDirs ?? []),
    ...(task.worktree ? [task.worktree.repo_root, task.worktree.worktree_path] : [workspace]),
    ...(adapter.protectedTempRoots?.() ?? [])
  ]
  const warn =
    mode === 'write' && turn.blockWrite
      ? turn.blockWrite
      : (warning: string) => {
          task.cleanup_incomplete = true
          task.warning = [task.warning, warning].filter(Boolean).join(' ')
        }
  const slot = await pool?.acquire({
    fast,
    path,
    workspace,
    mode,
    env: preparedEnv,
    protectedRoots,
    signal,
    warn,
    once: task.isolation === 'worktree',
    previous: turn.lease?.previous?.nativeSessionId
  })
  const scratchDir =
    slot ??
    (adapter.prepareCallNeedsTempDir || mode === 'text'
      ? await scratch(protectedRoots, mode === 'text' && key ? JSON.stringify(key) : undefined)
      : undefined)
  const tempDir = scratchDir?.dir
  try {
    // Do not build provisional flags from a stale default before native config resolution.
    const call: PreparedCall =
      (await adapter.prepareCall?.({
        ...options,
        mode,
        workspace,
        tempDir,
        probe,
        childEnv: preparedEnv
      })) ?? build(options)
    const cwd = call.scratch ? tempDir : workspace
    if (!cwd) throw new DomainError('缺少隔离调用目录。')
    const childEnv = { ...preparedEnv, ...call.env }
    const preflight = () => {
      if (mode !== 'write') adapter.preflightRead?.(workspace, cwd, childEnv)
      for (const dir of readOnlyDirs ?? []) {
        if (
          !statSync(dir, { throwIfNoEntry: false })?.isDirectory() ||
          realpathSync.native(dir) !== dir
        )
          throw new DomainError('read_only_dirs 目录身份已变化，已阻止调用。')
        adapter.preflightRead?.(dir, cwd, childEnv)
      }
    }
    preflight()
    const identity =
      call.sessionIdentity ??
      ((key || effort || harness === 'qodercn') && adapter.resolveSessionIdentity
        ? await adapter.resolveSessionIdentity({ ...options, workspace: cwd })
        : { model: model ?? catalog.configuredModel, effort })
    // Claude and Antigravity validate the live provider and model in their resolvers.
    if (harness !== 'claude' && harness !== 'antigravity')
      validateEffort(catalog, identity.model ?? model, effort)
    task.model =
      harness === 'qodercn' ? identity.model : (identity.model ?? model ?? catalog.configuredModel)
    task.effort =
      identity.effort ??
      effort ??
      reasoningOptions(
        catalog,
        identity.model !== catalog.configuredModel ? (identity.model ?? model) : model
      ).defaultLevel
    const binding = {
      ...(readOnlyDirs ? { readOnlyDirs } : {}),
      mode,
      fast,
      requestedModel: model,
      requestedEffort: effort,
      ...identity
    }
    const previous =
      first &&
      (!turn.invalidatedSession ||
        turn.lease?.previous?.nativeSessionId !== turn.invalidatedSession)
        ? turn.lease?.previous
        : undefined
    const sameRequest =
      previous &&
      JSON.stringify(previous.readOnlyDirs ?? []) === JSON.stringify(readOnlyDirs ?? []) &&
      previous.mode === mode &&
      previous.fast === fast &&
      previous.requestedModel === model &&
      previous.requestedEffort === effort
    if (slot) {
      const policy = call.serverPolicy
      if (!policy) throw new DomainError('Codex 离线隔离预检未完成，拒绝启动 app-server。')
      const result = await slot
        .run(cwd, childEnv, policy, {
          prompt,
          excludeTmpdirEnvVar: policy.excludeTmpdirEnvVar,
          excludeSlashTmp: policy.excludeSlashTmp,
          ...identity,
          signal,
          emit,
          onNetworkIssue: turn.onNetworkIssue,
          onNetworkRecovered: turn.onNetworkRecovered,
          onToolFailure: turn.onToolFailure,
          onSandboxFailure: turn.onSandboxFailure,
          pulse: () => turn.pulse?.(),
          previous:
            sameRequest && previous.model !== null && previous.transport === 'app-server'
              ? previous.nativeSessionId
              : undefined,
          version: turn.lease?.version,
          async beforeTurn() {
            await policy.verify()
            preflight()
            signal.throwIfAborted()
            if (turn.leaseValid && !turn.leaseValid())
              throw new DomainError('会话已重置，已阻止提交本轮请求。')
            if (mode === 'write') turn.beforeWrite?.()
          },
          launched() {
            turn.launched = true
          }
        })
        .finally(turn.stopIdle)
      signal.throwIfAborted()
      turn.redactions = result.redactions
      task.reply = result.reply
      task.usage = result.usage
      task.resumed = result.resumed
      task.model = result.model
      task.effort = result.effort
      if (key)
        turn.next =
          result.token && result.model !== null
            ? {
                ...key,
                ...binding,
                model: result.model,
                effort: result.effort,
                transport: 'app-server',
                nativeSessionId: result.token,
                updated_at: Date.now()
              }
            : null
      return true
    }
    const resume =
      sameRequest &&
      identity.model !== null &&
      previous.model === identity.model &&
      previous.effort === identity.effort &&
      !previous.transport
        ? previous.nativeSessionId
        : undefined
    const flags = resume
      ? (call.resumeFlags?.(resume) ?? build({ ...options, resumeSessionId: resume }).flags)
      : call.flags
    preflight()
    if (mode === 'write') turn.beforeWrite?.()
    const result = await invoke(
      path,
      flags,
      prompt,
      cwd,
      signal,
      childEnv,
      adapter,
      emit,
      warn,
      () => {
        turn.launched = true
      },
      turn.pulse,
      call.stdinReady,
      turn,
      launch
    ).finally(turn.stopIdle)
    signal.throwIfAborted()
    task.usage = extractUsage(harness, result.stdout)
    try {
      const reply = redact(adapter.parseReply(result, mode === 'write'))
      task.reply = reply.text
      turn.redactions = reply.count
    } catch (error) {
      if (
        !resume ||
        !rejectedBeforeTurn(result, harness === 'qodercn') ||
        !adapter.isMissingSessionError?.(result, resume)
      )
        throw error
      turn.next = null
      turn.invalidatedSession = resume
      // No CLI transcript proves that arbitrary writes have not already happened.
      if (mode === 'write')
        throw new DomainError('写入会话已失效，无法确认是否产生副作用，未自动重试。')
      return false
    }
    task.resumed = Boolean(resume)
    if (key) {
      const nativeSessionId = adapter.extractSessionId?.(result) ?? resume
      turn.next =
        nativeSessionId && identity.model !== null
          ? { ...key, ...binding, nativeSessionId, updated_at: Date.now() }
          : null
    }
    return true
  } finally {
    await scratchDir?.dispose()
  }
}
