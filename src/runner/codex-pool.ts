import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { realpathSync, statSync } from 'node:fs'
import { CodexServer, type AppTurn } from '../adapters/codex-appserver.ts'
import type { ServerPolicy } from '../adapters/types.ts'
import type { Mode } from '../contracts/tools.ts'
import { DomainError } from '../adapters/utils.ts'
import { scratch } from './scratch.ts'

const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const environment = (env: NodeJS.ProcessEnv) =>
  digest(
    Object.keys(env)
      .sort()
      .map((key) => [key, env[key]])
  )
function fileIdentity(path: string, includeTime = true) {
  const info = statSync(path, { bigint: true })
  return [
    path,
    realpathSync.native(path),
    info.dev,
    info.ino,
    ...(includeTime ? [info.mtimeNs, info.size] : [])
  ].map(String)
}

type Slot = {
  scope: string
  busy: boolean
  last: number
  dir?: Awaited<ReturnType<typeof scratch>>
  cleanup?: Pick<Scope, 'workspace' | 'mode' | 'warn'>
  signature?: string
  server?: CodexServer
  timer?: NodeJS.Timeout
  retiring?: Promise<string | undefined>
}
type Scope = {
  fast?: boolean
  path: string
  env: NodeJS.ProcessEnv
  workspace: string
  protectedRoots: string | string[]
  mode: Mode
  signal: AbortSignal
  previous?: string
  once: boolean
  warn: (text: string, pid: number | undefined) => void
}

export class CodexPool {
  private slots = new Set<Slot>()
  private available = new EventEmitter().setMaxListeners(0)
  private tick = 0
  private idleMs: number
  constructor(idleMs = 600000) {
    this.idleMs = idleMs
  }

  private retire(slot: Slot) {
    return (slot.retiring ??= this.disposeSlot(slot))
  }
  private async closeServer(slot: Slot) {
    const { server, cleanup } = slot
    if (!server) return
    slot.server = undefined
    slot.cleanup = undefined
    server.onIdleFailure = undefined
    let warning: string | undefined
    try {
      warning = await server.close()
    } catch {
      warning = 'Codex 实例关闭异常，无法确认进程树已停止。'
    }
    if (warning) cleanup?.warn(warning, server.pid)
    return warning
  }
  private async disposeSlot(slot: Slot) {
    slot.busy = true
    clearTimeout(slot.timer)
    try {
      return await this.closeServer(slot)
    } finally {
      try {
        await slot.dir?.dispose()
      } catch {
        console.error('Codex 临时目录清理失败。')
      }
      this.slots.delete(slot)
      this.available.emit('free')
    }
  }

  private async reserve(scope: string, signal: AbortSignal, previous?: string) {
    for (;;) {
      signal.throwIfAborted()
      if (
        previous &&
        [...this.slots].some((s) => s.busy && s.scope === scope && s.server?.has(previous))
      ) {
        await once(this.available, 'free', { signal })
        continue
      }
      const idle = [...this.slots].filter((s) => !s.busy).sort((a, b) => a.last - b.last)
      const matching = idle.filter((s) => s.scope === scope && s.server?.reusable)
      const hit = (previous && matching.find((s) => s.server?.has(previous))) || matching.at(-1)
      if (hit) {
        clearTimeout(hit.timer)
        hit.busy = true
        return hit
      }
      if (this.slots.size < 4) {
        const slot: Slot = { scope, busy: true, last: 0 }
        this.slots.add(slot)
        return slot
      }
      const victim = idle.find((s) => !s.server?.alive) ?? idle[0]
      if (victim) await this.retire(victim)
      else await once(this.available, 'free', { signal })
    }
  }

  // Reserve the scratch directory before the offline probe. The process is eligible
  // for reuse only after the probe has supplied the complete policy signature.
  async acquire(options: Scope) {
    const { path, mode, workspace, signal, env, previous } = options
    const image = fileIdentity(path)
    const scope = digest([
      image,
      workspace,
      mode,
      options.fast,
      environment(env),
      options.protectedRoots
    ])
    const slot = await this.reserve(scope, signal, previous)
    try {
      slot.dir ??= await scratch(options.protectedRoots)
    } catch (error) {
      await this.retire(slot)
      throw error
    }
    let succeeded = false
    return {
      dir: slot.dir.dir,
      run: async (
        cwd: string,
        childEnv: NodeJS.ProcessEnv,
        policy: ServerPolicy,
        input: AppTurn
      ) => {
        const directory = fileIdentity(cwd, false)
        const signature = digest([
          image,
          directory,
          mode,
          options.fast,
          policy.flags,
          policy.fingerprint,
          environment(childEnv)
        ])
        if (slot.server && (slot.signature !== signature || !slot.server.reusable)) {
          if (await this.closeServer(slot)) throw new DomainError('无法确认旧 Codex 实例已退出。')
        }
        await policy.verify()
        signal.throwIfAborted()
        if (digest(fileIdentity(path)) !== digest(image))
          throw new DomainError('Codex 入口已变化，请重新探测。')
        if (digest(fileIdentity(cwd, false)) !== digest(directory))
          throw new DomainError('Codex 工作目录身份已变更。')
        if (slot.server && !slot.server.alive && (await this.closeServer(slot)))
          throw new DomainError('Codex 实例异常退出。')
        signal.throwIfAborted()
        const owner = { workspace, mode, warn: options.warn }
        if (!slot.server) {
          slot.server = new CodexServer(path, policy.flags, cwd, mode, childEnv)
          slot.server.onIdleFailure = () => {
            if (!slot.busy) void this.retire(slot)
          }
          slot.cleanup = owner
        }
        slot.signature = signature
        const result = await slot.server.run({
          ...input,
          launched() {
            slot.cleanup = owner
            input.launched()
          }
        })
        succeeded = true
        return result
      },
      dispose: async () => {
        if (!succeeded || options.once || !slot.server?.reusable) {
          await this.retire(slot)
          return
        }
        if (mode !== 'write') slot.cleanup = undefined
        slot.last = ++this.tick
        slot.busy = false
        slot.timer = setTimeout(() => {
          void this.retire(slot).catch(() => console.error('Codex 空闲实例清理失败。'))
        }, this.idleMs).unref()
        this.available.emit('free')
      }
    }
  }
  async close() {
    await Promise.allSettled([...this.slots].map((slot) => this.retire(slot)))
  }
}
