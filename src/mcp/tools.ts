import { queryThreads } from '../adapters/codex-threads.ts'
import { DomainError } from '../adapters/utils.ts'
import { nativeThreadsPolicy } from '../runner/environment.ts'
import { sanitizeActivityText } from '../adapters/redaction.ts'
import { sessionList, sessionLimit, displayWorktrees } from './display.ts'
import { boundedTasks } from '../storage/tasks.ts'
import { snapshot, harnessList } from './monitor.ts'
import { directory, type Runner } from '../runner/index.ts'
import type { Inputs, Outputs } from '../contracts/tools.ts'

export type Runtime = Runner
type Handlers = {
  [K in keyof Inputs]: (
    runner: Runner,
    args: Inputs[K],
    signal: AbortSignal,
    budget?: number
  ) => Promise<Outputs[K]>
}

const handlers: Handlers = {
  async harness_open_monitor(r, { tab = 'tasks', task_id }, signal) {
    return {
      tab,
      task_id: task_id && sanitizeActivityText(task_id),
      ...(await snapshot(r, { task_id }, signal))
    }
  },
  harness_app_snapshot: snapshot,
  async harness_worktrees(r, args, signal) {
    return displayWorktrees(await r.worktrees(args, signal))
  },
  async harness_threads(r, args, signal, budget) {
    if (nativeThreadsPolicy() !== 'read')
      throw new DomainError('请设置 HARNESSCUE_NATIVE_THREADS=read。')
    const query = args.action === 'list' && args.cwd ? { ...args, cwd: directory(args.cwd) } : args
    const [codex] = await r.list({ harness: 'codex' }, signal)
    signal.throwIfAborted()
    if (!codex?.path || codex.status !== 'ready') throw new DomainError('未找到可用的 Codex 入口。')
    return queryThreads(codex.path, query, signal, budget)
  },
  async harness_list(r, args, signal) {
    return harnessList(await r.list(args, signal))
  },
  async harness_ask(r, args, signal) {
    return r.start(args, signal).done
  },
  async harness_run(r, args, signal) {
    return r.start({ ...args, mode: 'write' }, signal).done
  },
  async harness_start(r, args) {
    const { done, ...receipt } = r.start(args)
    return receipt
  },
  async harness_status(r, args, signal, budget) {
    return { tasks: await r.waitForTasks(args, signal, budget) }
  },
  async harness_cancel(r, args) {
    return r.cancel(args.task_id)
  },
  async harness_sessions(r, { action, cwd, ...rest }) {
    const filter = { ...rest, cwd: cwd && directory(cwd) }
    return action === 'list'
      ? sessionList(r.db.sessions(filter, sessionLimit + 1))
      : { reset: r.resetSessions(filter) }
  }
}

// Called only after the matching input schema has validated the entire object.
export async function executeTool<K extends keyof Inputs>(
  runner: Runner,
  name: K,
  args: unknown,
  signal: AbortSignal,
  budget?: number
) {
  const value = await handlers[name](runner, args as Inputs[K], signal, budget)
  if ('status' in value && 'task_id' in value) return boundedTasks([value], 1)[0]
  return value
}
