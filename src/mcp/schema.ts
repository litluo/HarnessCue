import { harnessNames } from '../contracts/agents.ts'
import { monitorUri, maxWaitMs, type Inputs } from '../contracts/tools.ts'

interface Schema {
  pattern?: string
  type?: string
  enum?: string[]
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
      return typeof value === 'boolean'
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
const base = {
  harness,
  prompt: string(1048576),
  cwd,
  session_key,
  ephemeral: boolean,
  timeout_sec: integer(0, 2147483),
  idle_timeout_sec: integer(0, 2147483),
  model: string(256, '^[a-zA-Z0-9][a-zA-Z0-9_.:@/+\\[\\]-]{0,255}$'),
  effort: string(24, '^[a-z][a-z0-9_-]{0,23}$')
}
const read = { ...base, mode: choice('read', 'text') }
const write = { ...base, isolation: choice('inplace', 'worktree') }
const cleanup = { dry_run: boolean, force: boolean }
const managed = object(
  {
    ...cleanup,
    all_repos: boolean,
    action: choice('list', 'remove', 'prune'),
    worktree_id: string(),
    repo_root: cwd
  },
  'action'
)
managed.anyOf = [
  object({ action: choice('list'), repo_root: cwd }, 'action'),
  object({ ...cleanup, action: choice('prune'), repo_root: cwd, all_repos: boolean }, 'action'),
  object(
    { ...cleanup, repo_root: cwd, worktree_id: string(), action: choice('remove') },
    'action',
    'worktree_id'
  )
]
function writeSchema(asyncTask: boolean) {
  const mode: Record<string, Schema> = asyncTask ? { mode: choice('write') } : {}
  const { session_key: _, ...isolated } = base
  const schema = object(
    { ...write, ...(asyncTask ? { mode: choice('write', 'read', 'text') } : {}) },
    'harness',
    'prompt'
  )
  schema.anyOf = [
    object({ ...base, ...mode, isolation: choice('inplace') }, 'cwd'),
    object({ ...isolated, ...mode, isolation: choice('worktree') }, 'cwd', 'isolation')
  ]
  if (asyncTask) schema.anyOf.push(object({ ...read, isolation: choice('inplace') }, 'mode'))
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
    description,
    inputSchema,
    annotations: {
      readOnlyHint,
      destructiveHint: !readOnlyHint,
      idempotentHint:
        name === 'harness_list' || name === 'harness_status' || name === 'harness_cancel',
      openWorldHint
    }
  }
}

const wait = { wait_ms: integer(0, maxWaitMs), include_activity: boolean }
const task_ids: Schema = { type: 'array', items: task_id, minItems: 1, maxItems: 100 }
const limit = integer(1, 100)
const status = object({ ...wait, task_id, task_ids, limit })
status.anyOf = [
  object({ ...wait, task_id }, 'task_id'),
  object({ ...wait, task_ids }, 'task_ids'),
  object({ ...wait, limit })
]

export const tools = [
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
      '获取看板快照。',
      object({ refresh_harnesses: boolean, task_id, limit: integer(1, 100) }),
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
    '同步只读问答。有 cwd 默认 read，否则 text。不支持目录只读时降级为 text。',
    object(read, 'harness', 'prompt'),
    true,
    true
  ),
  tool(
    'harness_worktrees',
    '列出托管工作树，按 ID 移除或批量清理已结束的工作树。prune 需 repo_root 或 all_repos:true。可用 dry_run 预览，仅在人工确认丢弃成果后传 force:true。',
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
    '异步委派并返回 task_id。默认 write，写入必须传 cwd。worktree 仅限写入且不支持 session_key。',
    writeSchema(true),
    false,
    true
  ),
  tool(
    'harness_status',
    '按 task_id 或 task_ids（最多 100 项）查询任务，未传 ID 时可用 limit 列表查询。wait_ms 最多等待 150 秒，任一任务结束即返回。响应限制 512 KiB。',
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
  const visible = apps ? tools : textTools
  if (!readOnly) return visible
  return visible
    .filter((t) => t.name !== 'harness_run' && t.name !== 'harness_worktrees')
    .map((t) => {
      if (t.name === 'harness_start')
        return tool(
          t.name,
          '异步只读委派。有 cwd 默认 read，否则 text。返回 task_id。',
          object(read, 'harness', 'prompt'),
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
