import { persistSessions } from '../runner/environment.ts'
import { appVersion } from '../contracts/tools.ts'
import type { Runner } from '../runner/index.ts'
import type { Harness, ReasoningOptions } from '../contracts/agents.ts'
import type { Inputs, Snapshot, MonitorHarness, MonitorSession, Task } from '../contracts/tools.ts'
import { sanitizeActivityText as redact } from '../adapters/redaction.ts'
import { compactWorktree, displayTask, statusBudget } from '../storage/tasks.ts'
import { displayHarness, displaySession, displayWorktrees, textBytes } from './display.ts'

// Count both structuredContent and escaped JSON in the text block.
function cost(value: unknown) {
  const json = JSON.stringify(value)
  return Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json)) + 8
}
const clean = (value: string | null | undefined) => (value ? redact(value) : value)

function optionsFor(options?: ReasoningOptions) {
  if (options)
    return {
      levels: options.levels.slice(0, 32).map(redact),
      defaultLevel: clean(options.defaultLevel) ?? null
    }
}

function catalog(h: Harness): MonitorHarness {
  const { id, status, capabilities } = h
  const note = h.preferenceError ?? h.candidates.find((c) => c.path === h.path)?.note
  const result: MonitorHarness = {
    id,
    status,
    capabilities,
    path: clean(h.path)?.slice(0, 1024) ?? null,
    version: clean(h.version)?.slice(0, 80) ?? null,
    configuredModel: clean(h.configuredModel) ?? null,
    cliEfforts: h.cliEfforts.slice(0, 32).map(redact),
    defaultReasoning: optionsFor(h.defaultReasoning),
    models: [],
    reasoning: Object.create(null),
    note: note ? redact(note).slice(0, 256) : undefined
  }
  let remaining = 28 * 1024 - cost(result)
  for (const name of h.models) {
    const model = redact(name)
    const options = Object.hasOwn(h.reasoning, name) ? optionsFor(h.reasoning[name]) : undefined
    remaining -= cost([model, model, options])
    if (remaining < 0) {
      result.truncated = true
      break
    }
    result.models.push(model)
    if (options) result.reasoning[model] = options
  }
  return result
}

export function harnessList(rows: Harness[]) {
  const harnesses = rows.map(displayHarness)
  if (textBytes({ harnesses }) < statusBudget - 1024) return { harnesses }
  return { harnesses: harnesses.map(catalog), truncated: true }
}

export async function monitorSummary(r: Runner, signal: AbortSignal) {
  const inventory = await r.list({}, signal)
  signal.throwIfAborted()
  const { running, queued, sessions, unsaved } = r.monitorCounts()
  const ready = inventory.filter((h) => h.status === 'ready').map((h) => h.id)
  return (
    '当前宿主未声明 MCP Apps UI 能力。缺少 capabilities.extensions["io.modelcontextprotocol/ui"]（text/html;profile=mcp-app）。Codex 请检查 [features] 下 enable_mcp_apps = true，重载 MCP 或新建会话。以下为实时状态摘要。\n' +
    '运行中 ' +
    running +
    ' 个，排队中 ' +
    queued +
    ' 个，已绑定会话 ' +
    sessions +
    ' 个。\n' +
    (unsaved ? '有 ' + unsaved + ' 个已结束任务终态待补写 SQLite。\n' : '') +
    '就绪 Harness ' +
    ready.length +
    '/' +
    inventory.length +
    '：' +
    (ready.join('、') || '无') +
    '。'
  )
}

// Keep the UTF-16 budget but drop a split surrogate at either cut edge.
function clip(text: string, limit: number) {
  return limit < 0
    ? text.slice(limit).replace(/^[\uDC00-\uDFFF]/, '')
    : text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

function taskView(task: Task, detail = false) {
  const view = displayTask(task)
  if (!detail) {
    if (view.worktree) view.worktree = compactWorktree(view.worktree)
    delete view.read_only_dirs
    delete view.prompt
    delete view.reply
    delete view.activity
    delete view.error
    if (view.cwd.length > 240) view.cwd = '…' + clip(view.cwd, -239)
    return view
  }
  // Preserve recent steps even when a large reply needs shortening.
  while (cost(view) > 132 * 1024) {
    view.truncated = true
    if (view.read_only_dirs?.length && cost(view.read_only_dirs) > 32 * 1024)
      view.read_only_dirs =
        view.read_only_dirs.length > 1
          ? view.read_only_dirs.slice(0, -1)
          : [clip(view.read_only_dirs[0], 1024) + '…']
    else if (view.prompt && view.prompt.length > 1024)
      view.prompt = clip(view.prompt, Math.floor(view.prompt.length / 2))
    else if (view.reply && view.reply.length > 4096)
      view.reply = clip(view.reply, Math.floor(view.reply.length / 2))
    else if (view.activity && view.activity.length > 1)
      view.activity = view.activity.slice(Math.ceil(view.activity.length / 2))
    else if (view.worktree && (view.worktree.diff_stat || view.worktree.changed_files.length))
      view.worktree = compactWorktree(view.worktree)
    else {
      view.cwd = clip(view.cwd, -512)
      view.error = view.error && clip(view.error, 1024)
      view.warning = view.warning && clip(view.warning, -1024)
      view.reply = view.reply && clip(view.reply, 1024)
      if (cost(view) > 132 * 1024) delete view.read_only_dirs
      break
    }
  }
  return view
}

export async function snapshot(
  r: Runner,
  args: Inputs['harness_app_snapshot'],
  signal: AbortSignal
): Promise<Snapshot> {
  const policy = persistSessions()
  const inventory = await r.list(
    { refresh: args.refresh_harnesses },
    signal,
    args.include_all_harnesses,
    args.refresh_harness
  )
  signal.throwIfAborted()
  const recent = await r.waitForTasks({ limit: args.limit ?? 30 }, signal)
  const id = args.task_id ?? recent[0]?.task_id
  const selected = id ? r.monitorTask(id) : undefined
  const detail = selected ? taskView(selected, true) : undefined
  const harnessOrder =
    args.harness_order === undefined
      ? r.db.harnessOrder()
      : r.db.setHarnessOrder(args.harness_order)
  const harnesses = inventory.map((h) => catalog(displayHarness(h)))
  const ranks = new Map(harnessOrder.map((id, i) => [id, i]))
  harnesses.sort((a, b) => (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size))
  const tasks: Task[] = [],
    sessions: MonitorSession[] = []
  let truncated = Boolean(detail?.truncated || harnesses.some((h) => h.truncated))
  let budget = 104 * 1024
  for (const row of recent) {
    const task = taskView(row)
    budget -= cost(task)
    if (budget < 0) {
      truncated = true
      break
    }
    tasks.push(task)
  }
  let sessionsTruncated = false
  budget = 64 * 1024
  for (const row of r.db.sessions({}, 101)) {
    const item = displaySession(row)
    budget -= cost(item)
    if (budget < 0 || sessions.length === 100) {
      sessionsTruncated = true
      truncated = true
      break
    }
    sessions.push(item)
  }
  const trees = displayWorktrees(await r.worktrees({ action: 'list' }), 22 * 1024)
  return {
    serverVersion: appVersion,
    persistSessions: policy,
    harnessOrder,
    readOnly: r.readOnly,
    tasks,
    detail,
    harnesses,
    sessions,
    sessionsTruncated,
    worktrees: trees.worktrees,
    truncated: truncated || Boolean(trees.truncated)
  }
}
