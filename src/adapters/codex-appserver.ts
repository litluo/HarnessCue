import { checkServiceTier } from './codex-config.ts'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { appVersion, type Mode } from '../contracts/tools.ts'
import type { TokenUsage } from '../contracts/runs.ts'
import { isEffortId, isModelId, record } from '../harnesses/models.ts'
import { executableCommand, stopTree } from './shared.ts'
import { DomainError, isNativeSessionId } from './utils.ts'
import { CodexEvents, isTurnProgress } from './codex-events.ts'
import type { ActivityInput } from './redaction.ts'

import {
  networkSignal,
  NetworkFailure,
  sandboxFailure,
  toolFailed,
  failedSandboxOutput
} from './network.ts'
import type { ExecutionObservers } from './types.ts'

export type AppTurn = ExecutionObservers & {
  excludeTmpdirEnvVar?: boolean
  excludeSlashTmp?: boolean
  fast?: boolean
  prompt: string
  model: string | null
  effort: string | null
  signal: AbortSignal
  previous?: string
  version?: number
  pulse: () => void
  emit: (event: ActivityInput) => void
  beforeTurn: () => Promise<void>
  launched: () => void
}
type Identity = { model: string | null; effort: string | null }
type Reply = Identity & {
  redactions: number
  reply: string
  usage: TokenUsage | null
  resumed: boolean
  token?: string
}
type Operation = {
  input: AppTurn
  events: CodexEvents
  resolve: (value: Reply) => void
  reject: (error: Error) => void
  phase: 'initialize' | 'thread/start' | 'checking' | 'turn/start' | 'running'
  id?: number
  thread?: string
  turn?: string
  resumed: boolean
  identity: Identity
  sandboxCommands: Map<string, string | true>
  earlyApprovals: Set<string>
  early: Array<[string, Record<string, unknown>]>
  cancel?: Error
  grace?: NodeJS.Timeout
  handshake?: NodeJS.Timeout
  interruptId?: number
}
const stdoutLimit = 8 * 1024 * 1024,
  stderrLimit = 1024 * 1024,
  frameLimit = 1024 * 1024
const invalid = () => new DomainError('Codex app-server 返回无效的协议帧或终态。')
const disconnected = () => new DomainError('Codex app-server 意外断开，未重放任务。')

export class CodexServer {
  private child: ChildProcessWithoutNullStreams
  private cwd: string
  private mode: Mode
  private seq = 0
  private initialized = false
  private op?: Operation
  private decoder = new StringDecoder('utf8')
  private pending = ''
  private outBytes = 0
  private errBytes = 0
  private frameBytes = 0
  private threads = new Map<
    string,
    Identity & {
      thread: string
      version: number
      inputModel: string | null
      inputFast?: boolean
      inputEffort: string | null
    }
  >()
  private opened = 0
  private dead = false
  private force = false
  private interruptedExit = false
  private closing?: Promise<string | undefined>
  private closed: Promise<void>
  onIdleFailure?: () => void

  constructor(path: string, flags: string[], cwd: string, mode: Mode, env: NodeJS.ProcessEnv) {
    this.cwd = cwd
    this.mode = mode
    const { command, args, script } = executableCommand(path, flags, process.platform, env)
    const child = (this.child = spawn(command, args, {
      cwd,
      env,
      stdio: 'pipe',
      windowsHide: true,
      windowsVerbatimArguments: script,
      detached: process.platform !== 'win32'
    }))
    this.closed = new Promise((resolve) => child.once('close', () => resolve()))
    const disconnect = () => {
      if (this.closing) return
      if (this.op?.phase === 'running' || this.op?.phase === 'turn/start')
        this.interruptedExit = true
      this.fail(disconnected())
    }
    // An inherited pipe can remain open even after its parent process exits.
    child.once('exit', disconnect)
    child.once('close', disconnect)
    child.on('error', disconnect)
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', disconnect)
    child.stdout.on('end', disconnect)
    child.stdout.on('data', (data: Buffer) => {
      try {
        this.read(data)
      } catch (error) {
        this.fail(error instanceof DomainError ? error : invalid())
      }
    })
    child.stderr.on('data', (data: Buffer) => {
      this.errBytes += data.length
      if (this.errBytes > stderrLimit)
        return this.fail(new DomainError('Codex app-server stderr 超过 1 MiB。'))
      // stderr belongs to the process. It has no thread or turn identity.
    })
  }
  get pid() {
    return this.child.pid
  }
  get alive() {
    return !this.dead && this.child.exitCode === null && this.child.signalCode === null
  }
  get reusable() {
    return this.alive && this.opened < 64 && !this.frameBytes
  }
  has(token: string) {
    return this.threads.has(token)
  }

  private send(message: object) {
    if (!this.alive || !this.child.stdin.writable) throw disconnected()
    const frame = JSON.stringify({ jsonrpc: '2.0', ...message })
    if (Buffer.byteLength(frame) > stdoutLimit) throw new DomainError('Codex 请求超过 8 MiB。')
    this.child.stdin.write(frame + '\n')
  }
  private request(
    op: Operation,
    method: 'initialize' | 'thread/start' | 'turn/start',
    params: object
  ) {
    op.phase = method
    op.id = ++this.seq
    this.send({ id: op.id, method, params })
  }
  private read(data: Buffer) {
    this.outBytes += data.length
    if (this.outBytes > stdoutLimit) throw new DomainError('Codex app-server stdout 超过 8 MiB。')
    let start = 0
    while (start < data.length && !this.dead) {
      const newline = data.indexOf(10, start)
      const end = newline === -1 ? data.length : newline
      this.frameBytes += end - start
      if (this.frameBytes > frameLimit) throw new DomainError('Codex app-server 单帧超过 1 MiB。')
      this.pending += this.decoder.write(data.subarray(start, end))
      if (newline < 0) return
      const line = this.pending + this.decoder.end()
      this.pending = ''
      this.frameBytes = 0
      start = end + 1
      if (line.trim()) this.message(record(JSON.parse(line)))
    }
  }
  private message(msg: Record<string, unknown>) {
    if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') throw invalid()
    const op = this.op
    if (typeof msg.method === 'string' && Object.hasOwn(msg, 'id')) {
      this.send({
        id: msg.id,
        error: { code: -32601, message: 'Interactive requests are disabled' }
      })
      if (!op) return
      const p = record(msg.params)
      const thread = p.threadId ?? record(p.thread).id
      const turn = p.turnId ?? record(p.turn).id
      if (thread != null && thread !== op.thread) return
      if (turn != null && turn !== op.turn) {
        // The server can request approval before acknowledging turn/start.
        if (op.phase === 'turn/start' && typeof turn === 'string') op.earlyApprovals.add(turn)
        return
      }
      this.rejectInteraction(op)
      return
    }
    if (msg.method === 'thread/closed') {
      const id = record(msg.params).threadId
      for (const [token, entry] of this.threads) if (entry.thread === id) this.threads.delete(token)
      if (op?.thread && op.thread === id) throw disconnected()
      return
    }
    if (!op) return
    if (typeof msg.method === 'string') {
      const p = record(msg.params)
      if (msg.method === 'turn/completed' && (typeof p.threadId !== 'string' || !p.threadId))
        throw invalid()
      if (p.threadId !== undefined && p.threadId !== op.thread) return
      if (msg.method === 'error' && op.phase !== 'running' && op.phase !== 'turn/start')
        throw new DomainError('Codex app-server 初始化失败。')
      if (op.phase === 'turn/start') {
        if (op.early.length >= 1024) throw invalid()
        op.early.push([msg.method, p])
      } else if (op.phase === 'running') this.notification(op, msg.method, p)
      return
    }
    if (op.interruptId !== undefined && msg.id === op.interruptId) {
      if (msg.error) this.fail(op.cancel ?? invalid())
      return
    }
    if (
      op.id === undefined ||
      msg.id !== op.id ||
      msg.error ||
      !msg.result ||
      typeof msg.result !== 'object' ||
      Array.isArray(msg.result)
    )
      throw new DomainError('Codex app-server 请求失败或响应 ID 不匹配。')
    const result = record(msg.result)
    op.id = undefined
    if (op.phase === 'initialize') {
      this.initialized = true
      this.send({ method: 'initialized', params: {} })
      this.startThread(op)
    } else if (op.phase === 'thread/start') {
      const thread = record(result.thread)
      checkServiceTier(op.input.fast, result.serviceTier, thread.serviceTier)
      if (!isNativeSessionId(thread.id) || thread.ephemeral !== true || result.ephemeral === false)
        throw new DomainError('Codex 未确认无痕线程，已阻止提交提示词。')
      op.identity = {
        model: op.input.model ?? (isModelId(result.model) ? result.model : null),
        effort:
          op.input.effort ?? (isEffortId(result.reasoningEffort) ? result.reasoningEffort : null)
      }
      op.thread = thread.id
      this.opened++
      this.startTurn(op)
    } else if (op.phase === 'turn/start') {
      const turn = record(result.turn)
      if (!isNativeSessionId(turn.id) || turn.error || turn.status === 'failed') throw invalid()
      op.turn = turn.id
      op.phase = 'running'
      clearTimeout(op.handshake)
      if (op.earlyApprovals.has(op.turn)) this.rejectInteraction(op)
      if (op.cancel) this.interrupt(op)
      for (const [method, p] of op.early) {
        if (this.op !== op) break
        this.notification(op, method, p)
      }
      op.early = []
    } else throw invalid()
  }

  private startThread(op: Operation) {
    const { previous, version, model } = op.input
    const binding = previous && this.threads.get(previous)
    if (
      binding &&
      binding.model !== null &&
      binding.version + 1 === version &&
      binding.inputModel === model &&
      binding.inputFast === op.input.fast &&
      binding.inputEffort === op.input.effort
    ) {
      op.identity = { model: binding.model, effort: binding.effort }
      op.thread = binding.thread
      op.resumed = true
      this.threads.delete(previous!)
      this.startTurn(op)
      return
    }
    this.request(op, 'thread/start', {
      cwd: this.cwd,
      model: model ?? undefined,
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox: this.mode === 'write' ? 'workspace-write' : 'read-only'
    })
  }
  private startTurn(op: Operation) {
    op.phase = 'checking'
    void op.input
      .beforeTurn()
      .then(() => {
        if (this.op !== op || op.cancel) return
        const { prompt, model, effort } = op.input
        const sandboxPolicy =
          this.mode === 'write'
            ? {
                type: 'workspaceWrite',
                writableRoots: [this.cwd],
                networkAccess: false,
                excludeTmpdirEnvVar: op.input.excludeTmpdirEnvVar,
                excludeSlashTmp: op.input.excludeSlashTmp
              }
            : { type: 'readOnly', networkAccess: false }
        this.request(op, 'turn/start', {
          threadId: op.thread,
          cwd: this.cwd,
          approvalPolicy: 'never',
          sandboxPolicy,
          input: [{ type: 'text', text: prompt, text_elements: [] }],
          model: model ?? undefined,
          effort: effort ?? undefined
        })
        op.input.launched()
        op.input.pulse()
      })
      .catch((error) => {
        if (this.op === op) this.fail(error instanceof DomainError ? error : invalid())
      })
  }
  private notification(op: Operation, method: string, p: Record<string, unknown>) {
    const turn = record(p.turn)
    if (method === 'turn/completed' && !isNativeSessionId(turn.id)) throw invalid()
    const id = p.turnId ?? turn.id
    if (
      (p.turnId !== undefined && p.turnId !== op.turn) ||
      (turn.id !== undefined && turn.id !== op.turn)
    )
      return
    if (
      method === 'turn/completed' &&
      (p.threadId !== op.thread ||
        turn.id !== op.turn ||
        typeof turn.status !== 'string' ||
        !['completed', 'failed', 'interrupted'].includes(turn.status))
    )
      throw invalid()
    if (id === undefined && method !== 'error' && method !== 'turn/failed') {
      if (method === 'thread/tokenUsage/updated' && p.threadId === op.thread)
        op.events.accept(method, p)
      return
    }
    if (
      method === 'error' ||
      method === 'turn/failed' ||
      (method === 'turn/completed' && turn.status === 'failed')
    ) {
      const detail = JSON.stringify({
        error: p.error ?? turn.error,
        message: p.message,
        code: p.code,
        status: p.status,
        statusCode: p.statusCode
      })
      if (sandboxFailure.test(detail)) op.input.onSandboxFailure?.()
      const retry = method === 'error' && p.willRetry === true
      const issue = networkSignal(detail, retry)
      if (issue) op.input.onNetworkIssue?.(issue)
      if (retry) return
      this.fail(
        op.cancel ?? (issue ? new NetworkFailure() : new DomainError('Codex turn 执行失败。')),
        method === 'error'
      )
      return
    }
    if (method === 'turn/completed') {
      if (op.cancel) {
        this.fail(op.cancel, turn.status !== 'interrupted' && turn.status !== 'failed')
        return
      }
      if (turn.status !== 'completed' || turn.error || p.error) throw invalid()
      op.input.onNetworkRecovered?.()
      const result = op.events.result(turn, this.mode === 'write')
      const token =
        op.input.version === undefined || op.identity.model === null ? undefined : randomUUID()
      if (token)
        this.threads.set(token, {
          thread: op.thread!,
          version: op.input.version!,
          ...op.identity,
          inputModel: op.input.model,
          inputFast: op.input.fast,
          inputEffort: op.input.effort
        })
      this.op = undefined
      op.resolve({ ...result, ...op.identity, token, resumed: op.resumed })
      return
    }
    const progressTurn = method === 'turn/started' ? turn.id : p.turnId
    if (
      !op.cancel &&
      p.threadId === op.thread &&
      progressTurn === op.turn &&
      isTurnProgress(method, p)
    ) {
      if (
        method === 'item/commandExecution/outputDelta' &&
        typeof p.itemId === 'string' &&
        typeof p.delta === 'string'
      ) {
        const tails = op.sandboxCommands
        const previous = tails.get(p.itemId)
        if (previous !== true) {
          const output = (previous ?? '') + p.delta
          if (previous === undefined && tails.size >= 128) tails.delete(tails.keys().next().value!)
          // Keep enough overlap for a split diagnostic. A hit needs no further output.
          tails.set(
            p.itemId,
            sandboxFailure.test(output) ? true : Buffer.from(output.slice(-512)).toString()
          )
        }
      }
      if (method === 'item/completed') {
        const item = record(p.item)
        if (
          ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall'].includes(
            String(item.type)
          ) &&
          toolFailed(item)
        ) {
          op.input.onToolFailure?.()
          if (
            failedSandboxOutput(item) ||
            (typeof item.id === 'string' && op.sandboxCommands.get(item.id) === true)
          )
            op.input.onSandboxFailure?.()
        }
        if (typeof item.id === 'string') op.sandboxCommands.delete(item.id)
      }
      op.input.onNetworkRecovered?.()
      op.input.pulse()
      op.events.accept(method, p)
    }
  }
  private rejectInteraction(op: Operation) {
    this.cancel(op, new DomainError('Codex 请求审批或交互输入，已拒绝并中止。'), 250)
  }
  private interrupt(op: Operation) {
    if (op.interruptId !== undefined) return
    op.interruptId = ++this.seq
    this.send({
      id: op.interruptId,
      method: 'turn/interrupt',
      params: { threadId: op.thread, turnId: op.turn }
    })
  }
  private cancel(op: Operation, error: Error, grace = 2000) {
    if (this.op !== op || op.cancel) return
    op.cancel = error
    clearTimeout(op.handshake)
    if (op.phase !== 'running' && op.phase !== 'turn/start') return this.fail(error)
    op.grace = setTimeout(() => this.fail(error), grace)
    if (op.turn)
      try {
        this.interrupt(op)
      } catch {
        this.fail(error)
      }
  }
  private fail(error: Error, force = true) {
    this.dead = true
    this.force ||= force
    this.threads.clear()
    const op = this.op
    this.op = undefined
    if (op) op.reject(op.cancel ?? error)
    else if (!this.closing) {
      void this.close().catch(() => console.error('Codex 进程异常断开，关闭失败。'))
      this.onIdleFailure?.()
    }
  }

  async run(input: AppTurn): Promise<Reply> {
    if (!this.alive || this.op) throw disconnected()
    input.signal.throwIfAborted()
    this.outBytes = 0
    let op!: Operation
    const result = new Promise<Reply>((resolve, reject) => {
      op = {
        input,
        events: new CodexEvents(input.emit),
        phase: 'initialize',
        resumed: false,
        early: [],
        resolve,
        reject,
        identity: { model: null, effort: null },
        sandboxCommands: new Map(),
        earlyApprovals: new Set()
      }
      this.op = op
    })
    const abort = () => this.cancel(op, new DomainError('Codex 调用已取消。'))
    input.signal.addEventListener('abort', abort, { once: true })
    op.handshake = setTimeout(
      () => this.fail(new DomainError('Codex app-server 握手或启动超时。')),
      30000
    )
    try {
      input.pulse()
      try {
        if (this.initialized) this.startThread(op)
        else
          this.request(op, 'initialize', {
            clientInfo: { name: 'harnesscue', version: appVersion }
          })
      } catch (error) {
        this.fail(error instanceof DomainError ? error : disconnected())
      }
      return await result
    } finally {
      clearTimeout(op.grace)
      clearTimeout(op.handshake)
      input.signal.removeEventListener('abort', abort)
      op.sandboxCommands.clear()
      op.events.flush()
    }
  }
  close() {
    const op = this.op
    if (op) {
      this.op = undefined
      this.force = true
      op.reject(op.cancel ?? disconnected())
    }
    this.dead = true
    this.threads.clear()
    return (this.closing ??= this.shutdown())
  }
  private async shutdown() {
    this.child.stdin.end()
    if (!this.force) {
      let timer: NodeJS.Timeout | undefined
      await Promise.race([
        this.closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 500)
        })
      ])
      clearTimeout(timer)
    }
    this.child.stdout.destroy()
    this.child.stderr.destroy()
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      if (this.interruptedExit && this.mode === 'write')
        return 'Codex 意外退出，无法确认后代进程已停止。'
      return
    }
    const warning = await stopTree(this.child)
    if (warning) this.child.unref()
    return warning
  }
}
