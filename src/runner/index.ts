import { setTimeout as delay } from 'node:timers/promises'
import { NetworkFailure } from '../adapters/network.ts'
import { safeTempRoot } from './scratch.ts'
import { CodexPool } from './codex-pool.ts'
import { join } from 'node:path'
import { GitStopped } from './worktree-git.ts'
import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { harnessAdapter, harnessAdapters } from '../adapters/registry.ts'
import { containsPath, DomainError } from '../adapters/utils.ts'
import { boundedTasks, safeTask } from '../storage/tasks.ts'
import { bounded, sanitizeActivityText } from '../adapters/redaction.ts'
import { entryPreferences, visibleHarness, harnessInventory } from '../harnesses/index.ts'
import { isEffortId, isModelId } from '../harnesses/models.ts'
import { qoderWriteRefsError, claudeWriteRefsError, type HarnessId } from '../contracts/agents.ts'
import { maxWaitMs } from '../contracts/tools.ts'
import type { Task, Start, Inputs, SessionFilter, WorktreeResult } from '../contracts/tools.ts'
import { Storage, replyPage, promptPreview } from '../storage/index.ts'
import {
  resolveEphemeral,
  codexTransport,
  concurrency,
  delegation,
  networkTimeout,
  networkRetryMax,
  idleTimeout,
  queuedLimit,
  queuedPromptBytes
} from './environment.ts'
import {
  createWorktree,
  executionDirectory,
  finishWorktree,
  planWorktree,
  removeWorktree,
  type WorktreePlan
} from './worktree.ts'
import { managed, type TreeRecord } from '../storage/worktrees.ts'
import { emergencyRecord } from '../storage/emergency.ts'
import { execute, type Turn } from './execute.ts'

type Job = {
  task: Task
  input: Start
  controller: AbortController
  lock?: string
  plan?: WorktreePlan
  timer?: NodeJS.Timeout
  networkTimer?: NodeJS.Timeout
  retryMax: number
  idleTimer?: NodeJS.Timeout
  appServer: boolean
  cause?: 'cancelled' | 'interrupted' | 'timeout' | 'idle' | 'network'
  done: Promise<Task>
  finish: (task: Task) => void
}
const writePath = (job: Job) => job.plan?.summary.worktree_path ?? job.task.cwd
const overlaps = (a: string, b: string) => containsPath(a, b) || containsPath(b, a)

export function directory(path: string, field = 'cwd') {
  try {
    if (path.trim() && statSync(path).isDirectory()) return realpathSync.native(path)
  } catch {}
  throw new DomainError(field + ' 必须是存在且可访问的目录。')
}
function checkWorktreeRefs(plan: WorktreePlan, refs?: string[]) {
  for (const dir of refs ?? []) {
    const current = directory(dir, 'read_only_dirs')
    if (
      current !== dir ||
      [plan.summary.repo_root, plan.summary.worktree_path, plan.common].some((root) =>
        overlaps(current, root)
      )
    )
      throw new DomainError(
        'read_only_dirs 目录已变化或与 Worktree、主仓库、Git 公共管理目录重叠。'
      )
  }
}
type RunnerOptions = { readOnly?: boolean }
function pendingCopy(task: Task) {
  return {
    ...task,
    warning: [task.warning, '终态写入 SQLite 失败，已安排补写。'].filter(Boolean).join(' ')
  }
}
export class Runner {
  readonly readOnly: boolean
  readonly db: Storage
  private codexPool = new CodexPool()
  private max = concurrency()
  private maxQueued = queuedLimit()
  private retryTimer?: NodeJS.Timeout
  private backoff = 100
  private shutdown = new AbortController()
  readonly shutdownSignal = this.shutdown.signal
  private scans = new Map<HarnessId, ReturnType<typeof harnessInventory>>()
  private unsaved = new Map<string, Task>()
  private jobs = new Map<string, Job>()
  private events = new EventEmitter().setMaxListeners(0)
  private locks = new Set<string>()
  private pendingRisks = new Map<string, string>()
  private blockedWrites = new Map<string, string>()
  private running = 0
  private managing = new Set<Promise<WorktreeResult>>()

  constructor(db: Storage | RunnerOptions = new Storage(), options: RunnerOptions = {}) {
    this.db = db instanceof Storage ? db : new Storage()
    this.readOnly =
      (db instanceof Storage ? options : db).readOnly ??
      /^(1|true)$/i.test(process.env.HARNESSCUE_READ_ONLY ?? '')
    for (const { id } of harnessAdapters)
      this.scans.set(id, harnessInventory(undefined, { id, signal: this.shutdownSignal }))
  }
  async list(
    { harness, refresh }: Inputs['harness_list'] = {},
    signal?: AbortSignal,
    includeAll = false,
    refreshHarness?: HarnessId
  ) {
    const ids = harness ? [harness] : [...this.scans.keys()]
    if (refreshHarness) {
      const refreshed = await this.scans.get(refreshHarness)!(true, signal)
      const preferences = entryPreferences()
      const rows = ids.flatMap((id) => {
        if (id === refreshHarness) return refreshed
        const cached = this.scans.get(id)!.peek()
        if (cached) return cached
        const adapter = harnessAdapter(id)
        return [
          {
            id,
            status: 'missing' as const,
            path: null,
            version: null,
            models: [],
            reasoning: Object.create(null),
            cliEfforts: [],
            configuredModel: null,
            source: null,
            sourceLabel: null,
            candidates: [],
            capabilities: adapter.capabilities,
            preference: preferences[id] ?? { mode: 'auto' as const, customPath: null },
            preferenceError: null
          }
        ]
      })
      return harness || includeAll ? rows : rows.filter(visibleHarness)
    }
    const rows = (await Promise.all(ids.map((id) => this.scans.get(id)!(refresh, signal)))).flat()
    return harness || includeAll ? rows : rows.filter(visibleHarness)
  }
  private writeBlockReason(cwd: string, taskId?: string) {
    for (const [blocked, reason] of this.blockedWrites) {
      if (overlaps(blocked, cwd)) return reason
    }
    return this.db.worktrees.writeBlockReason(cwd, taskId)
  }
  private checkWrite(cwd: string, taskId?: string) {
    const reason = this.writeBlockReason(cwd, taskId)
    if (reason) throw new DomainError(reason)
  }
  start(input: Start, signal?: AbortSignal) {
    delegation()
    this.shutdownSignal.throwIfAborted()
    signal?.throwIfAborted()
    if (input.fast !== undefined && typeof input.fast !== 'boolean')
      throw new DomainError('fast 必须为布尔值。')
    const { harness, model, effort, session_key } = input
    const mode = input.mode ?? (input.cwd ? 'read' : 'text')
    if (this.readOnly && ((mode !== 'read' && mode !== 'text') || input.isolation === 'worktree'))
      throw new DomainError('只读服务禁止写入和 Worktree 隔离。')
    if (mode === 'write') this.db.reconcileDeadOwners()
    const appServer = harness === 'codex' && codexTransport() === 'app-server'
    const ephemeral = resolveEphemeral(input, appServer)
    const network_timeout_sec = networkTimeout(input.network_timeout_sec)
    const retryMax = networkRetryMax()
    const idle_timeout_sec = idleTimeout(input.idle_timeout_sec)
    if (
      !input.prompt.trim() ||
      (model !== undefined && !isModelId(model)) ||
      (effort !== undefined && !isEffortId(effort))
    )
      throw new DomainError('无效的 prompt、model 或 effort。')
    const cwd = directory(input.cwd ?? (mode === 'write' ? '' : process.cwd()))
    if (input.isolation !== undefined && !['worktree', 'inplace'].includes(input.isolation))
      throw new DomainError('无效的 isolation。')
    const isolated = input.isolation === 'worktree'
    if (isolated && mode !== 'write')
      throw new DomainError('isolation: worktree 仅支持 write 模式。')
    if (isolated && session_key !== undefined)
      throw new DomainError('worktree 隔离不支持 session_key。')
    if (mode === 'write' && !isolated) this.checkWrite(cwd)
    const capabilities = harnessAdapter(harness).capabilities
    let refs: string[] | undefined
    if (input.read_only_dirs !== undefined) {
      if (mode === 'text')
        throw new DomainError('read_only_dirs 仅支持 read 或 write 模式，不支持 text 模式。')
      if (!capabilities.supportsWorkspaceRead)
        throw new DomainError(harness + ' 不支持工作区读取，无法使用 read_only_dirs。')
      if (mode === 'write' && harness === 'qodercn') throw new DomainError(qoderWriteRefsError)
      if (mode === 'write' && harness === 'claude') throw new DomainError(claudeWriteRefsError)
      const dirs = input.read_only_dirs
      if (!Array.isArray(dirs) || !dirs.length || dirs.length > 16)
        throw new DomainError('read_only_dirs 必须包含 1–16 个目录。')
      const key = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path)
      const unique = new Map<string, string>()
      for (const path of dirs) {
        if (typeof path !== 'string' || !path.trim() || path.length > 4096)
          throw new DomainError('read_only_dirs 目录无效。')
        const dir = directory(path, 'read_only_dirs')
        if (mode === 'read' && key(dir) === key(cwd)) continue
        if (mode === 'write' && overlaps(dir, cwd))
          throw new DomainError('read_only_dirs 不得与主写入目录重叠。')
        unique.set(key(dir), dir)
      }
      if (unique.size) refs = [...unique.keys()].sort().map((k) => unique.get(k)!)
    }
    if (input.fast !== undefined && !capabilities.supportsFast)
      throw new DomainError(harness + ' 当前入口不支持显式 fast 参数。')
    if (effort && !capabilities.supportsEffort)
      throw new DomainError(harness + ' 当前入口不支持显式 effort。')
    if (mode === 'write' && !capabilities.supportsWrite)
      throw new DomainError(capabilities.sessionNote)
    const degraded = mode === 'read' && !capabilities.supportsWorkspaceRead
    const allowFallback =
      input.allow_fallback === true ||
      (input.mode === undefined && input.allow_fallback === undefined)
    if (degraded && !allowFallback)
      throw new DomainError(
        harness +
          ' 不支持工作区只读。请省略 mode 或显式传 mode: "text" 或 allow_fallback: true，并随 prompt 提供必要源码片段。'
      )
    const fallback = degraded
      ? {
          degraded: true as const,
          warning:
            harness +
            ' 不支持工作区只读，已降级为 text，无法直接读取目标目录。请随 prompt 提供必要源码片段。'
        }
      : {}
    const lock =
      session_key && (appServer || !ephemeral) && capabilities.supportsSessionResume
        ? JSON.stringify([harness, cwd, session_key])
        : undefined
    const queued = [...this.jobs.values()].filter((job) => job.task.status === 'queued')
    const waiting =
      mode === 'write' &&
      !isolated &&
      (this.db.worktrees.writerConflict(cwd) ||
        queued.some((job) => job.task.mode === 'write' && overlaps(writePath(job), cwd)))
    if (waiting || this.running >= this.max || (lock && this.locks.has(lock))) {
      if (queued.length >= this.maxQueued) throw new DomainError('等待队列任务数已达上限。')
      const bytes = queued.reduce(
        (sum, job) => sum + Buffer.byteLength(job.input.prompt),
        Buffer.byteLength(input.prompt)
      )
      if (bytes > queuedPromptBytes) throw new DomainError('等待队列 prompt 总量超过 4 MiB。')
    }
    // Reserve one fallback slot for every accepted task. Never evict an unsaved terminal state.
    if (this.jobs.size + this.unsaved.size >= this.max + this.maxQueued) {
      this.flushTasks()
      if (this.jobs.size + this.unsaved.size >= this.max + this.maxQueued)
        throw new DomainError('待补写任务过多，请检查 SQLite。')
    }
    const plan = isolated ? planWorktree(cwd) : undefined
    if (plan) checkWorktreeRefs(plan, refs)
    if (plan) this.checkWrite(plan.summary.worktree_path)
    const task: Task = {
      ...(refs ? { read_only_dirs: refs } : {}),
      prompt: promptPreview(input.prompt),
      isolation: input.isolation,
      task_id: randomUUID(),
      status: 'queued',
      created_at: Date.now(),
      duration_ms: 0,
      harness,
      mode,
      cwd,
      model,
      effort,
      fast: input.fast,
      ...fallback,
      effective_mode: degraded ? 'text' : mode,
      activity: []
    }
    this.db.save(task, plan ? join(plan.summary.worktree_path, plan.subpath) : undefined)
    const controller = new AbortController()
    let finish!: Job['finish']
    const done = new Promise<Task>((resolve) => {
      finish = resolve
    })
    const job = {
      task,
      retryMax,
      input: { ...input, ephemeral, idle_timeout_sec, network_timeout_sec },
      lock,
      controller,
      done,
      finish,
      plan,
      appServer
    }
    this.jobs.set(task.task_id, job)
    const abort = () => this.stop(job, this.shutdownSignal.aborted ? 'interrupted' : 'cancelled')
    signal?.addEventListener('abort', abort, { once: true })
    void done.then(() => signal?.removeEventListener('abort', abort))
    this.pump()
    return {
      task_id: task.task_id,
      requested_mode: mode,
      effective_mode: task.effective_mode,
      ...fallback,
      done
    }
  }
  private pump() {
    if (this.shutdownSignal.aborted) return
    if (this.running >= this.max || !this.jobs.size) return
    const waiting: string[] = []
    for (const job of this.jobs.values()) {
      if (this.running >= this.max) break
      if (job.task.status !== 'queued') continue
      const locked = job.lock && this.locks.has(job.lock)
      if (job.task.mode === 'write') {
        const path = writePath(job)
        try {
          this.db.reconcileDeadOwners()
          this.checkWrite(path)
          // Reserve earlier waiters' scopes too, so sibling writes cannot starve their parent.
          if (
            locked ||
            waiting.some((earlier) => overlaps(earlier, path)) ||
            this.db.worktrees.writerConflict(path)
          ) {
            waiting.push(path)
            continue
          }
        } catch (error) {
          job.task.status = 'failed'
          job.task.error = error instanceof DomainError ? error.message : '无法确认写目录占用状态。'
          this.complete(job)
          continue
        }
      } else if (locked) continue
      if (job.lock) this.locks.add(job.lock)
      this.running++
      void this.run(job)
    }
  }
  // Slots retain only the owning write scope and ID, never the job or prompt.
  private writeRisk(taskId: string, root: string) {
    return (warning: string, pid: number | undefined) => {
      const message =
        sanitizeActivityText(warning) + '写任务的工作区可能仍有残余后代进程，请检查后再继续操作。'
      this.blockedWrites.set(
        root,
        '任务 ' +
          taskId +
          '（PID ' +
          pid +
          '）未确认进程树清理完成。已阻止此目录写入，请人工核实残余进程。'
      )
      const task = this.jobs.get(taskId)?.task ?? this.unsaved.get(taskId)
      if (task) {
        task.cleanup_incomplete = true
        task.warning = [task.warning, message].filter(Boolean).join(' ')
      }
      console.error(message, taskId)
      try {
        this.db.markWriteRisk(taskId, message)
      } catch {
        this.pendingRisks.set(taskId, message)
        this.scheduleFlush()
      }
    }
  }
  private flushRisks() {
    for (const [id, warning] of this.pendingRisks) {
      try {
        this.db.markWriteRisk(id, warning)
        this.pendingRisks.delete(id)
      } catch {
        break
      }
    }
  }
  private async run(job: Job) {
    const { task, input, controller } = job
    task.status = 'running'
    task.started_at = Date.now()
    let seq = 0
    const writeRoot = job.plan?.summary.worktree_path ?? task.cwd
    let tree: TreeRecord | undefined
    let sandbox = false,
      failures = 0
    const networkPhase = '网络异常，正在重连…'
    const turn: Turn = {
      onToolFailure: () => {
        failures++
      },
      onSandboxFailure: () => {
        sandbox = true
      },
      onNetworkIssue: (detail) => {
        if (job.cause) return
        const old = task.network_issue
        const now = Date.now()
        task.network_issue = {
          degraded: true,
          retries: (old?.retries ?? 0) + 1,
          since: old?.degraded ? old.since : now,
          last_message: detail
        }
        task.phase = networkPhase
        if (old?.degraded) return
        if (input.network_timeout_sec)
          job.networkTimer = setTimeout(
            () => this.stop(job, 'network'),
            input.network_timeout_sec * 1000
          )
        task.activity!.push({
          kind: 'phase',
          label: networkPhase,
          seq: ++seq,
          at: new Date().toISOString()
        })
        if (task.activity!.length > 64) task.activity!.shift()
      },
      onNetworkRecovered: () => {
        if (job.cause || !task.network_issue?.degraded) return
        clearTimeout(job.networkTimer)
        job.networkTimer = undefined
        task.network_issue.degraded = false
        task.phase = '网络已恢复'
      },
      pool: job.appServer ? this.codexPool : undefined,
      leaseValid: () => !turn.lease || this.db.ownsLease(turn.lease),
      pulse: () => {
        if (!input.idle_timeout_sec || job.cause) return
        if (job.idleTimer) job.idleTimer.refresh()
        else job.idleTimer = setTimeout(() => this.stop(job, 'idle'), input.idle_timeout_sec * 1000)
      },
      stopIdle: () => {
        clearTimeout(job.idleTimer)
        job.idleTimer = undefined
      },
      // A concurrent cancellation can finish during asynchronous preflight.
      beforeWrite: () => {
        this.checkWrite(writeRoot, task.task_id)
        if (tree && job.plan) {
          executionDirectory(tree, job.plan)
          this.db.worktrees.update(tree, tree.summary)
        } else if (directory(task.cwd) !== task.cwd)
          throw new DomainError('写入目录在排队期间发生变化，已拒绝调用。')
      },
      blockWrite: this.writeRisk(task.task_id, writeRoot)
    }
    if (input.timeout_sec)
      job.timer = setTimeout(() => this.stop(job, 'timeout'), input.timeout_sec * 1000)
    try {
      if (job.plan) {
        checkWorktreeRefs(job.plan, task.read_only_dirs)
        this.db.worktrees.register(task.task_id, job.plan.summary)
        tree = this.db.worktrees.get(job.plan.summary.worktree_id)!
        task.worktree = tree.summary
      }
      this.db.save(task)
      if (job.plan && tree) {
        turn.workspace = await createWorktree(this.db.worktrees, tree, job.plan, controller.signal)
        controller.signal.throwIfAborted()
      }
      if (job.lock)
        turn.lease = this.db.acquire({
          harness: task.harness,
          cwd: task.cwd,
          session_key: input.session_key!
        })
      if (task.effective_mode === 'read')
        harnessAdapter(task.harness).preflightRead?.(task.cwd, task.cwd)
      for (const dir of task.read_only_dirs ?? [])
        harnessAdapter(task.harness).preflightRead?.(dir, turn.workspace ?? task.cwd)
      const scan = this.scans.get(task.harness)!
      const extraRoots = [
        ...(harnessAdapter(task.harness).protectedTempRoots?.() ?? []),
        ...(task.read_only_dirs ?? [])
      ]
      const probeRoot = extraRoots.length
        ? await safeTempRoot([
            ...extraRoots,
            ...(task.worktree ? [task.worktree.repo_root, task.worktree.worktree_path] : [task.cwd])
          ])
        : undefined
      const [entry] = await scan(false, controller.signal, probeRoot)
      controller.signal.throwIfAborted()
      const [catalog] =
        task.effective_mode === 'text'
          ? [entry]
          : await scan.workspace([entry], turn.workspace ?? task.cwd, controller.signal)
      for (let retry = 0; ; retry++) {
        try {
          await execute(task, input, catalog, turn, controller.signal, (event) => {
            const events = task.activity!
            const summary = bounded(event)
            if (!task.network_issue?.degraded) task.phase = summary.label
            events.push({ ...summary, seq: ++seq, at: new Date().toISOString() })
            if (events.length > 64) events.shift()
          })
          break
        } catch (error) {
          if (!(error instanceof NetworkFailure) || job.cause) throw error
          if (!task.network_issue?.degraded) turn.onNetworkIssue?.('网络连接失败')
          if (task.mode === 'write' || task.cleanup_incomplete || retry >= job.retryMax) throw error
          const wait = Math.min(60000, 3000 * 2 ** retry * (1 + Math.random() * 0.2))
          await delay(wait, undefined, { signal: controller.signal })
        }
      }
      controller.signal.throwIfAborted()
      turn.onNetworkRecovered?.()
      task.status = 'succeeded'
    } catch (error) {
      if (error instanceof GitStopped && error.incomplete) {
        task.cleanup_incomplete = true
        task.warning = error.message
      }
      task.status = job.cause === 'cancelled' || job.cause === 'interrupted' ? job.cause : 'failed'
      task.error =
        job.cause === 'network'
          ? '网络持续中断或重连超过 ' + input.network_timeout_sec + ' 秒，已请求终止。'
          : job.cause === 'idle'
            ? '任务空闲超时（连续 ' + input.idle_timeout_sec + ' 秒无输出），已请求终止。'
            : job.cause === 'timeout'
              ? '任务超时，已请求终止。'
              : job.cause
                ? task.cleanup_incomplete
                  ? '已请求停止，未确认进程树清理完成。'
                  : '任务已停止。'
                : error instanceof DomainError
                  ? sanitizeActivityText(error.message)
                  : '执行失败，请检查本地环境与入口。'
    } finally {
      clearTimeout(job.networkTimer)
      turn.stopIdle?.()
      if (job.plan && tree) {
        const terminal = task.status
        task.status = 'running'
        // An already cancelled model still needs bounded read-only accounting.
        // A new cancellation during finalization must stop the Git child.
        const signal = controller.signal.aborted ? undefined : controller.signal
        await finishWorktree(
          this.db.worktrees,
          tree,
          job.plan,
          task,
          Boolean(turn.launched),
          signal
        )
        task.status =
          job.cause === 'network' || job.cause === 'timeout' || job.cause === 'idle'
            ? 'failed'
            : (job.cause ?? terminal)
        if (job.cause && !task.error)
          task.error = job.cause === 'timeout' ? '任务超时。' : '任务已停止。'
        if (task.cleanup_incomplete && !this.blockedWrites.has(writeRoot))
          turn.blockWrite?.(task.warning ?? '工作树进程清理未确认。', undefined)
      }
      const warnings = [task.warning]
      if (turn.redactions)
        warnings.push('回复内容触发了 ' + turn.redactions + ' 处脱敏替换，若包含源码片段请核对。')
      if (task.status === 'succeeded') {
        if (sandbox) warnings.push('Windows 沙箱初始化失败，请检查日志或改用 text 模式。')
        if (failures) warnings.push('存在 ' + failures + ' 次命令/工具执行失败，请核对活动流。')
      }
      if (warnings.length > 1) task.warning = warnings.filter(Boolean).join(' ')
      clearTimeout(job.timer)
      this.db.flushLeases()
      if (turn.lease && !this.db.finishLease(turn.lease, turn.next)) {
        task.warning = [task.warning, '会话租约释放失败，等待重试。'].filter(Boolean).join(' ')
        this.scheduleFlush()
      }
      this.running--
      if (job.lock) this.locks.delete(job.lock)
      this.complete(job)
      this.pump()
    }
  }
  private scheduleFlush() {
    if (this.retryTimer || this.shutdownSignal.aborted) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.flushRisks()
      this.flushTasks()
      this.pump()
      this.db.flushLeases()
      this.db.worktrees.flushRemovals()
      const pending =
        this.pendingRisks.size > 0 ||
        this.unsaved.size > 0 ||
        this.db.hasPendingReleases ||
        this.db.worktrees.hasPendingRemovals
      this.backoff = pending ? Math.min(5000, this.backoff * 2) : 100
      if (pending) this.scheduleFlush()
    }, this.backoff).unref()
  }
  private flushTasks() {
    const deadline = Date.now() + 100
    for (const [id, task] of [...this.unsaved]) {
      this.unsaved.delete(id)
      try {
        this.db.save(task)
      } catch {
        this.unsaved.set(id, task)
      }
      if (Date.now() >= deadline) break
    }
  }
  private complete(job: Job) {
    const { task } = job
    task.finished_at = Date.now()
    task.duration_ms = task.finished_at - (task.started_at ?? task.created_at)
    let safe = safeTask(task)
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        this.db.save(safe)
        break
      } catch {
        if (attempt < 3) continue
        this.unsaved.set(task.task_id, safe)
        safe = pendingCopy(safe)
        console.error(safe.warning, task.task_id)
        this.scheduleFlush()
      }
    }
    this.jobs.delete(task.task_id)
    job.finish(safe)
    this.events.emit('end', task.task_id)
  }
  private stop(job: Job, cause: Job['cause'] = 'cancelled') {
    if (job.cause) return job.done
    job.cause = cause
    clearTimeout(job.networkTimer)
    clearTimeout(job.timer)
    clearTimeout(job.idleTimer)
    job.controller.abort()
    if (job.task.status === 'queued') {
      job.task.status = cause === 'interrupted' ? 'interrupted' : 'cancelled'
      this.complete(job)
      this.pump()
    }
    return job.done
  }
  worktrees(args: Inputs['harness_worktrees'], signal = this.shutdownSignal) {
    this.shutdownSignal.throwIfAborted()
    if (this.readOnly && args.action !== 'list') throw new DomainError('只读服务禁止清理工作树。')
    if (args.action === 'list') this.db.reconcileForRead()
    else this.db.reconcileDeadOwners(!args.dry_run)
    const pending = this.manage(args, AbortSignal.any([signal, this.shutdownSignal]))
    this.managing.add(pending)
    const done = () => this.managing.delete(pending)
    void pending.then(done, done)
    return pending
  }
  private async manage(
    {
      action,
      repo_root,
      worktree_id,
      dry_run,
      force,
      confirm_token,
      all_repos
    }: Inputs['harness_worktrees'],
    signal: AbortSignal
  ): Promise<WorktreeResult> {
    signal.throwIfAborted()
    if (action === 'prune' && repo_root === undefined && all_repos !== true)
      throw new DomainError('prune 必须指定 repo_root，跨仓清理须显式传入 all_repos: true。')
    if (confirm_token !== undefined && (action !== 'remove' || force !== true || dry_run))
      throw new DomainError('confirm_token 仅限强制移除。')
    const options = { dry_run, force, confirm_token }
    const repo = repo_root === undefined ? undefined : directory(repo_root)
    const store = this.db.worktrees
    const blocked = (path: string) => this.writeBlockReason(path)
    if (action === 'remove') {
      const row = worktree_id && store.get(worktree_id)
      if (!row || (repo && row.summary.repo_root !== repo))
        throw new DomainError('找不到对应的托管工作树。')
      const existed = row.state !== 'removed'
      const saved = await removeWorktree(store, row, blocked, signal, {
        ...options,
        refreshSummary: true
      })
      if (dry_run)
        return {
          confirm_token: row.confirmToken,
          worktrees: [managed(row)],
          dry_run: true,
          removed: 0,
          would_remove: existed && saved !== 'dirty' ? [worktree_id!] : [],
          skipped_dirty: saved === 'dirty' ? [worktree_id!] : []
        }
      if (saved === 'dirty')
        throw new DomainError(
          '工作树含未保存改动、HEAD 已偏移或无法确认干净状态，请先保存成果。人工确认放弃后才可传 force: true。'
        )
      if (!saved) this.scheduleFlush()
      return {
        worktrees: [managed(row)],
        removed: existed ? 1 : 0,
        pending_updates: saved ? undefined : 1
      }
    }
    if (action === 'list') {
      const rows = store.list(repo, 101)
      return { worktrees: rows.slice(0, 100).map(managed), truncated: rows.length > 100 }
    }
    if (action !== 'prune' || worktree_id !== undefined)
      throw new DomainError('无效的工作树清理参数。')
    let removed = 0,
      skipped = 0,
      pending = 0,
      dirty = 0,
      planned = 0
    const skipped_dirty: string[] = [],
      would_remove: string[] = []
    for (const batch of store.batches(repo))
      for (const row of batch) {
        signal.throwIfAborted()
        if (
          row.busy ||
          row.unsafe ||
          row.summary.status === 'active' ||
          blocked(row.summary.worktree_path)
        ) {
          skipped++
          continue
        }
        try {
          // Once claimed, complete this item even if the caller cancels the batch.
          const result = await removeWorktree(store, row, blocked, this.shutdownSignal, options)
          if (result === 'dirty') {
            skipped++
            dirty++
            if (skipped_dirty.length < 100) skipped_dirty.push(row.summary.worktree_id)
            continue
          }
          if (dry_run) {
            planned++
            if (would_remove.length < 100) would_remove.push(row.summary.worktree_id)
            continue
          }
          if (!result) {
            pending++
            this.scheduleFlush()
          }
          removed++
        } catch {
          skipped++
        }
      }
    signal.throwIfAborted()
    return {
      worktrees: [],
      removed,
      skipped,
      pending_updates: pending || undefined,
      skipped_dirty,
      skipped_dirty_count: dirty,
      ...(dry_run ? { dry_run, would_remove, would_remove_count: planned } : {}),
      truncated: dirty > 100 || planned > 100
    }
  }
  resetSessions(filter: SessionFilter) {
    if (this.readOnly) throw new DomainError('只读服务禁止重置会话。')
    return this.db.reset(filter)
  }
  private storedTask(id: string, brief = true) {
    const pending = this.unsaved.get(id)
    return pending ? pendingCopy(pending) : this.db.task(id, brief)
  }
  monitorCounts() {
    const { running, queued, sessions } = this.db.monitorCounts([...this.unsaved.keys()])
    return { running, queued, sessions, unsaved: this.unsaved.size }
  }
  async cancel(id: string) {
    const job = this.jobs.get(id)
    let task = job ? await this.stop(job) : this.storedTask(id)
    if (!job && task && (task.status === 'queued' || task.status === 'running')) {
      this.db.reconcileForRead(true)
      task = this.db.task(id, true)
    }
    if (!task) throw new DomainError('任务不存在。')
    if (task.status === 'queued' || task.status === 'running')
      throw new DomainError('任务归属其他服务实例，请从启动该任务的宿主取消。')
    return boundedTasks([task], 1)[0]
  }
  private *snapshots(ids: string[], includeActivity = false, brief = true) {
    for (const id of ids) {
      const live = this.jobs.get(id)?.task
      const task = live ? safeTask(live) : this.storedTask(id, brief)
      if (!task) continue
      const duration_ms = task.finished_at
        ? task.duration_ms
        : Date.now() - (task.started_at ?? task.created_at)
      yield { ...task, duration_ms, activity: includeActivity ? task.activity : undefined }
    }
  }
  monitorTask(id: string) {
    return this.snapshots([id], true).next().value
  }
  async waitForTasks(
    options: Inputs['harness_status'],
    signal = this.shutdownSignal,
    budget?: number
  ) {
    const { task_id, task_ids, include_activity, wait_ms = 0, limit } = options
    const paging = options.reply_offset !== undefined || options.reply_length !== undefined
    if (paging && (!task_id || task_ids || limit !== undefined))
      throw new DomainError('分段读取仅支持单个 task_id。')
    const ids =
      task_id !== undefined || task_ids !== undefined
        ? [...new Set([...(task_id !== undefined ? [task_id] : []), ...(task_ids ?? [])])]
        : undefined
    if (ids && (!ids.length || ids.length > 100))
      throw new DomainError('任务 ID 去重后必须为 1 至 100 项。')
    if (
      limit !== undefined &&
      (!Number.isInteger(limit) || limit < 1 || limit > 100 || limit < (ids?.length ?? 0))
    )
      throw new DomainError('limit 必须为 1 至 100 且不能小于去重后的任务 ID 数量。')
    const local = ids?.map((id) => this.jobs.get(id)?.task ?? this.unsaved.get(id))
    const known = local?.every((task) => task !== undefined)
    if (!known) this.db.reconcileForRead()
    const rows = known
      ? local.map(({ task_id: id, status }) => ({ id, status, owner: this.db.owner }))
      : this.db.statuses(ids, ids?.length ?? limit ?? 20)
    const pending = rows.filter(
      (row) => !this.unsaved.has(row.id) && ['queued', 'running'].includes(row.status)
    )
    if (wait_ms > 0 && pending.length && pending.length === rows.length && !signal.aborted) {
      const remote = pending.filter((row) => row.owner !== this.db.owner).map((row) => row.id)
      const events = this.events
      await new Promise<void>((resolve, reject) => {
        const end = (id: string) => {
          if (pending.some((row) => row.id === id)) finish()
        }
        const timer = setTimeout(finish, Math.min(wait_ms, maxWaitMs))
        // Local jobs publish completion. Only foreign owners need bounded SQLite checks.
        const poll = remote.length
          ? setInterval(() => {
              try {
                this.db.reconcileForRead()
                if (
                  this.db
                    .statuses(remote, remote.length)
                    .some((r) => !['queued', 'running'].includes(r.status))
                )
                  finish()
              } catch (error) {
                reject(error)
                finish()
              }
            }, 150)
          : undefined
        function finish() {
          clearTimeout(timer)
          clearInterval(poll)
          events.off('end', end)
          signal.removeEventListener('abort', finish)
          resolve()
        }
        events.on('end', end)
        signal.addEventListener('abort', finish, { once: true })
      })
    }
    if (paging && task_id) {
      const [task] = this.snapshots([task_id], include_activity, false)
      return task ? [replyPage(task, options.reply_offset, options.reply_length, budget)] : []
    }
    return boundedTasks(
      this.snapshots(ids ?? rows.map((row) => row.id), include_activity),
      rows.length,
      budget
    )
  }
  async close() {
    this.shutdown.abort()
    clearTimeout(this.retryTimer)
    await Promise.all([...this.jobs.values()].map((job) => this.stop(job, 'interrupted')))
    await this.codexPool.close()
    await Promise.allSettled(this.managing)
    await Promise.all([...this.scans.values()].map((scan) => scan.drain()))
    for (let i = 0; i < 3 && this.unsaved.size; i++) this.flushTasks()
    if (this.unsaved.size) console.error('关闭时仍有未落盘的终态任务', this.unsaved.size)
    for (let i = 0; i < 3 && this.db.worktrees.hasPendingRemovals; i++)
      this.db.worktrees.flushRemovals()
    if (this.db.worktrees.hasPendingRemovals) console.error('关闭时仍有已删除工作树的登记未落盘。')
    for (let i = 0; i < 3 && this.pendingRisks.size; i++) this.flushRisks()
    if (this.pendingRisks.size)
      console.error('关闭时仍有写入风险标记未落盘。', this.pendingRisks.size)
    for (let i = 0; i < 3 && this.db.hasPendingReleases; i++) this.db.flushLeases()
    try {
      return emergencyRecord(this.db, this.unsaved, this.pendingRisks)
    } finally {
      this.db.close({ flushLeases: false })
    }
  }
}
