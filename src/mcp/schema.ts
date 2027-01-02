import { nativeThreadsPolicy } from '../runner/environment.ts'
import { nativeSessionPattern } from '../adapters/utils.ts'
import { harnessAdapters } from '../adapters/registry.ts'
import { harnessNames } from '../contracts/agents.ts'
import { monitorUri, maxWaitMs, type Inputs } from '../contracts/tools.ts'

interface Schema {
  const?: boolean
  pattern?: string
  type?: string
  enum?: string[]
  default?: number
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  properties?: Record<string, Schema>
  required?: string[]
  additionalProperties?: false
  items?: Schema
  anyOf?: Schema[]
  if?: { required: string[] }
  then?: { properties: Record<string, Schema> }
}
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function valid(schema: Schema, value: unknown): boolean {
  if (schema.anyOf && !schema.anyOf.some((s) => valid(s, value))) return false
  switch (schema.type) {
    case 'object':
      return (
        record(value) &&
        (!schema.if?.required.every((key) => Object.hasOwn(value, key)) ||
          Object.entries(schema.then!.properties).every(
            ([key, rule]) => !Object.hasOwn(value, key) || valid(rule, value[key])
          )) &&
        schema.required!.every((k) => Object.hasOwn(value, k)) &&
        Object.entries(value).every(
          ([k, v]) => Object.hasOwn(schema.properties!, k) && valid(schema.properties![k], v)
        )
      )
    case 'array':
      return (
        Array.isArray(value) &&
        value.length >= (schema.minItems ?? 0) &&
        value.length <= schema.maxItems! &&
        value.every((x) => valid(schema.items!, x))
      )
    case 'integer':
      return (
        typeof value === 'number' &&
        Number.isSafeInteger(value) &&
        value >= schema.minimum! &&
        value <= schema.maximum!
      )
    case 'string':
      return (
        typeof value === 'string' &&
        (schema.enum
          ? schema.enum.includes(value)
          : value.length <= schema.maxLength! &&
            value.trim().length >= schema.minLength! &&
            (!schema.pattern || new RegExp(schema.pattern).test(value)))
      )
    case 'boolean':
      return typeof value === 'boolean' && (schema.const === undefined || schema.const === value)
    case 'null':
      return value === null
    default:
      return false
  }
}

const string = (maxLength = 256, pattern = '\\S'): Schema => ({
  type: 'string',
  minLength: 1,
  maxLength,
  pattern
})
const choice = (...values: string[]): Schema => ({ type: 'string', enum: values })
const integer = (minimum: number, maximum: number): Schema => ({
  type: 'integer',
  minimum,
  maximum
})
const boolean = { type: 'boolean' }
const object = (properties: Record<string, Schema>, ...required: string[]): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
})
const harness = choice(...Object.keys(harnessNames)),
  cwd = string(4096),
  session_key = string(),
  task_id = string()
const fastHarness = choice(
  ...harnessAdapters.filter((a) => a.capabilities.supportsFast).map((a) => a.id)
)
const base = {
  harness,
  prompt: string(1048576),
  read_only_dirs: { type: 'array', items: cwd, minItems: 1, maxItems: 16 } as Schema,
  cwd,
  session_key,
  fast: boolean,
  ephemeral: boolean,
  timeout_sec: integer(0, 2147483),
  network_timeout_sec: integer(0, 2147483),
  idle_timeout_sec: integer(0, 2147483),
  model: string(256, '^[a-zA-Z0-9][a-zA-Z0-9_.:@/+\\[\\]-]{0,255}$'),
  effort: string(24, '^[a-z][a-z0-9_-]{0,23}$')
}
const read = { ...base, allow_fallback: boolean, mode: choice('read', 'text') }
const write = { ...base, isolation: choice('inplace', 'worktree') }
const cleanup = { dry_run: boolean, force: boolean }
const confirm_token = string(64, '^[0-9a-f]{64}$')
const managed = object(
  {
    ...cleanup,
    confirm_token,
    all_repos: boolean,
    action: choice('list', 'remove', 'prune'),
    worktree_id: string(),
    repo_root: cwd
  },
  'action'
)
managed.anyOf = [
  object(
    {
      action: choice('remove'),
      worktree_id: string(),
      repo_root: cwd,
      force: { ...boolean, const: true },
      dry_run: { ...boolean, const: false },
      confirm_token
    },
    'action',
    'worktree_id',
    'force',
    'confirm_token'
  ),
  object({ action: choice('list'), repo_root: cwd }, 'action'),
  object({ ...cleanup, action: choice('prune'), repo_root: cwd, all_repos: boolean }, 'action'),
  object(
    { ...cleanup, repo_root: cwd, worktree_id: string(), action: choice('remove') },
    'action',
    'worktree_id'
  )
]
function referenceBranches(branch: Schema, writeMode: boolean) {
  const { read_only_dirs, ...plain } = branch.properties!
  const required = branch.required!
  const without = object(plain, ...required)
  if (writeMode)
    return [
      without,
      object(
        { ...plain, read_only_dirs, harness: choice('codex', 'dsh', 'tokenworks') },
        ...required,
        'read_only_dirs'
      )
    ]
  const refs = {
    ...plain,
    read_only_dirs,
    harness: choice('codex', 'claude', 'dsh', 'tokenworks', 'qodercn'),
    mode: choice('read')
  }
  return [
    without,
    object(refs, ...required, 'read_only_dirs', 'mode'),
    object(refs, ...required, 'read_only_dirs', 'cwd')
  ]
}
function readSchema() {
  const schema = object(read, 'harness', 'prompt')
  schema.anyOf = referenceBranches(schema, false)
  return schema
}
function writeSchema(asyncTask: boolean) {
  const mode: Record<string, Schema> = asyncTask
    ? { mode: choice('write'), allow_fallback: boolean }
    : {}
  const { session_key: _, ...isolated } = base
  const schema = object(
    {
      ...write,
      ...(asyncTask ? { allow_fallback: boolean, mode: choice('write', 'read', 'text') } : {})
    },
    'harness',
    'prompt'
  )
  const required = asyncTask ? ['mode'] : []
  schema.anyOf = [
    object({ ...base, ...mode, isolation: choice('inplace') }, 'cwd', ...required),
    object({ ...isolated, ...mode, isolation: choice('worktree') }, 'cwd', 'isolation', ...required)
  ]
  schema.anyOf = schema.anyOf.flatMap((branch) => referenceBranches(branch, true))
  if (asyncTask)
    schema.anyOf.push(
      ...referenceBranches(object({ ...read, isolation: choice('inplace') }), false)
    )
  return schema
}
function tool(
  name: keyof Inputs,
  description: string,
  inputSchema: Schema,
  readOnlyHint = false,
  openWorldHint = false
) {
  return {
    name,
    description: ['harness_ask', 'harness_start', 'harness_run'].includes(name)
      ? description +
        ' read_only_dirs 为可选外部只读参考目录列表（1–16 个），Codex、DSH 和词元工坊支持 read 和 write（含 worktree），Claude Code 和 Qoder CN 仅支持 read，不支持 text 或无工作区读取能力的入口。 timeout_sec 默认不限时（省略或传 0 表示不限时，可由主代理按需指定）。network_timeout_sec 仅限制连续网络中断，默认 300 秒，0 关闭。fast 仅 Codex 支持，true 开启快速模式，false 关闭，省略沿用本机配置。'
      : description,
    inputSchema: inputSchema.properties?.fast
      ? {
          ...inputSchema,
          if: { required: ['fast'] },
          then: { properties: { harness: fastHarness } }
        }
      : inputSchema,
    annotations: {
      readOnlyHint,
      destructiveHint: !readOnlyHint,
      idempotentHint:
        name === 'harness_threads' ||
        name === 'harness_list' ||
        name === 'harness_status' ||
        name === 'harness_cancel',
      openWorldHint
    }
  }
}

const wait = { wait_ms: integer(0, maxWaitMs), include_activity: boolean }
const task_ids: Schema = { type: 'array', items: task_id, minItems: 1, maxItems: 100 }
const limit = integer(1, 100)
const single = {
  ...wait,
  task_id,
  reply_offset: integer(0, 100000000),
  reply_length: { ...integer(1, 131072), default: 16384 }
}
const status = object({ ...single, task_ids, limit })
status.anyOf = [
  object(single, 'task_id'),
  object({ ...wait, task_ids }, 'task_ids'),
  object({ ...wait, limit })
]

const threadBase = { harness: choice('codex'), cursor: string(512) }
const threadList = {
  ...threadBase,
  action: choice('list'),
  query: string(),
  cwd,
  limit: integer(1, 50)
}
const threadRead = {
  ...threadBase,
  action: choice('read'),
  thread_id: string(128, nativeSessionPattern.source),
  turn_limit: integer(1, 20),
  order: choice('desc', 'asc'),
  include_outputs: boolean
}
const threads = object(
  { ...threadList, ...threadRead, action: choice('list', 'read') },
  'action',
  'harness'
)
threads.anyOf = [
  object(threadList, 'action', 'harness'),
  object(threadRead, 'action', 'harness', 'thread_id')
]

const snapshotFields = {
  harness_order: { type: 'array', items: harness, minItems: 0, maxItems: 32 } as Schema,
  include_all_harnesses: boolean,
  task_id,
  limit: integer(1, 100)
}
const snapshotInput = object({
  ...snapshotFields,
  refresh_harness: harness,
  refresh_harnesses: boolean
})
snapshotInput.anyOf = [
  object({ ...snapshotFields, refresh_harnesses: boolean }),
  object(
    {
      ...snapshotFields,
      refresh_harness: harness,
      refresh_harnesses: { ...boolean, const: false }
    },
    'refresh_harness'
  )
]

export const tools = [
  tool(
    'harness_threads',
    '只读查询本机 Codex 原生会话。list 可按 query 和 cwd 搜索，read 按 thread_id 读取消息，默认最近 5 轮。仅按需开启 include_outputs 获取命令与工具摘要。用 next_cursor 翻页。',
    threads,
    true
  ),
  {
    ...tool(
      'harness_open_monitor',
      '打开 HarnessCue 实时任务、模型与会话看板。',
      object({ tab: choice('tasks', 'harnesses', 'sessions'), task_id }),
      true
    ),
    _meta: {
      ui: { resourceUri: monitorUri },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'HarnessCue' },
          { type: 'global', title: 'HarnessCue' }
        ]
      }
    }
  },
  {
    ...tool(
      'harness_app_snapshot',
      '获取看板快照。refresh_harness 仅重扫指定入口，不能与 refresh_harnesses: true 同用。可保存本机入口展示顺序，空数组恢复默认。',
      snapshotInput,
      true
    ),
    _meta: { ui: { visibility: ['app'] } }
  },
  tool(
    'harness_list',
    '探测本机入口、模型、思考强度与隔离能力。',
    object({ refresh: boolean, harness }),
    true
  ),
  tool(
    'harness_ask',
    '同步只读问答。有 cwd 默认 read，否则 text。显式 read 需 allow_fallback:true 才能降级为 text，默认 read 可传 false 禁止降级。',
    readSchema(),
    true,
    true
  ),
  tool(
    'harness_worktrees',
    '列出托管工作树，按 ID 移除或批量清理已结束的工作树。prune 需 repo_root 或 all_repos:true。可用 dry_run 预览，仅在人工确认丢弃成果后传 force:true。单删时请同时回传预检的 confirm_token，状态变化须重新预检。',
    managed
  ),
  tool(
    'harness_run',
    '同步写入。默认 inplace，可选 worktree 基于 HEAD 隔离，不支持 session_key。',
    writeSchema(false),
    false,
    true
  ),
  tool(
    'harness_start',
    '异步返回 task_id、请求和实际模式。有 cwd 默认 read，否则 text。显式 read 需 allow_fallback:true 才能降级，默认 read 可传 false 禁止降级。写入必须显式传 mode:write 和 cwd。worktree 仅限写入且不支持 session_key。',
    writeSchema(true),
    false,
    true
  ),
  tool(
    'harness_status',
    '按 task_id 或 task_ids（最多 100 项）查询任务，未传 ID 时可用 limit 列表查询。wait_ms 最多等待 150 秒，任一任务结束即返回。单查可用 reply_offset 和 reply_length（默认 16384 字符）分段读取。响应限制 512 KiB。',
    status,
    true
  ),
  tool('harness_cancel', '取消排队任务或停止运行中的进程树。', object({ task_id }, 'task_id')),
  tool(
    'harness_sessions',
    '按条件列出或重置会话绑定。无筛选条件时 reset 清除所有绑定。',
    object({ action: choice('list', 'reset'), session_key, harness, cwd }, 'action')
  )
]

export const textTools = tools
  .filter((t) => t.name !== 'harness_app_snapshot')
  .map((tool) => {
    if (tool.name !== 'harness_open_monitor') return tool
    const { name, inputSchema, annotations } = tool
    return {
      name,
      inputSchema,
      annotations,
      description: '查看实时任务、就绪 Harness 与会话数量摘要。'
    }
  })

export function availableTools(apps: boolean, readOnly: boolean) {
  const enabled = nativeThreadsPolicy() === 'read'
  const visible = (apps ? tools : textTools).filter((t) => enabled || t.name !== 'harness_threads')
  if (!readOnly) return visible
  return visible
    .filter((t) => t.name !== 'harness_run' && t.name !== 'harness_worktrees')
    .map((t) => {
      if (t.name === 'harness_start')
        return tool(
          t.name,
          '异步只读委派。有 cwd 默认 read，否则 text。显式 read 需 allow_fallback:true 才能降级，默认 read 可传 false 禁止降级。返回 task_id、请求和实际模式。',
          readSchema(),
          true,
          true
        )
      if (t.name === 'harness_sessions')
        return tool(
          t.name,
          '按条件列出会话绑定。',
          object({ action: choice('list'), session_key, harness, cwd }, 'action'),
          true
        )
      return t
    })
}
