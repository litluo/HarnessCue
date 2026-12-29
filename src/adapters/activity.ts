import { createHash, type Hash } from 'node:crypto'
import {
  streamMask,
  thinkingParts,
  thinkingText,
  sanitizeActivityText,
  type ActivityInput
} from './redaction.ts'
import { record } from '../harnesses/models.ts'

export function activityObject(line: string) {
  try {
    return record(JSON.parse(line))
  } catch {
    return {}
  }
}

function snippet(value: unknown, limit = 400, maskText?: (text: string) => string) {
  if (typeof value !== 'string') return ''
  const text = maskText ? maskText(value) : value
  return sanitizeActivityText(text)
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, limit)
}

type Mask = (value: string) => string
const textStreams = new WeakMap<Mask, ReturnType<typeof streamMask>>()
const streams = new WeakMap<Mask, ReturnType<typeof streamMask>>()
// Compare full snapshots without retaining the unsanitized thought or accumulating deltas in memory.
const snapshots = new WeakMap<Mask, { length: number; digest: Hash }>()

export function thinkingFields(deltas: unknown[], full: unknown[], mask?: Mask): ActivityInput[] {
  const values = [...deltas, ...full]
  const index = values.findIndex((value) => typeof value === 'string' && value.length > 0)
  if (index < 0) return []
  let text = values[index] as string
  if (mask && full.length) {
    const previous = snapshots.get(mask)
    if (index < deltas.length) {
      const digest = previous?.digest ?? createHash('sha256')
      snapshots.set(mask, {
        digest: digest.update(text),
        length: (previous?.length ?? 0) + text.length
      })
    } else {
      snapshots.set(mask, { digest: createHash('sha256').update(text), length: text.length })
      if (previous && previous.length <= text.length) {
        const prefix = createHash('sha256').update(text.slice(0, previous.length)).digest()
        if (prefix.equals(previous.digest.digest())) text = text.slice(previous.length)
      }
    }
  }
  const events = describedActivity('thinking', '思考', text, mask)
  // An unselected fallback can still contain a private-key boundary.
  if (mask)
    for (const other of values.slice(index + 1)) {
      if (typeof other === 'string' && other) mask(other)
    }
  return events
}

export function flushActivity(mask: Mask): ActivityInput[] {
  const thinking = streams.get(mask)?.flush() ?? ''
  const text = textStreams.get(mask)?.flush()
  streams.delete(mask)
  textStreams.delete(mask)
  return [
    ...describedActivity('thinking', '思考', thinking),
    ...describedActivity('text', 'Agent 输出', text)
  ]
}

export function resetThinking(mask?: Mask) {
  if (!mask) return
  snapshots.delete(mask)
}

export function describedActivity(
  kind: ActivityInput['kind'],
  label: string,
  value: unknown,
  maskText?: (text: string) => string
): ActivityInput[] {
  if (kind === 'thinking' && typeof value === 'string') {
    let filter = maskText && streams.get(maskText)
    if (maskText && !filter) {
      filter = streamMask()
      streams.set(maskText, filter)
    }
    const clean = maskText && filter ? filter(maskText(value)) : thinkingText(value)
    return thinkingParts(clean).map((detail) => ({ kind, label, detail }))
  }
  if (kind === 'text' && maskText && typeof value === 'string') {
    let filter = textStreams.get(maskText)
    if (!filter) textStreams.set(maskText, (filter = streamMask()))
    value = filter(maskText(value))
    maskText = undefined
  }
  const detail = snippet(value, 400, maskText)
  return detail ? [{ kind, label, detail }] : []
}

export function textActivity(line: string, stream: 'stdout' | 'stderr'): ActivityInput[] {
  const detail = snippet(line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''))
  if (!detail) return []
  return stream === 'stderr'
    ? [{ kind: 'log', label: 'Harness 日志', detail }]
    : [{ kind: 'text', label: 'Agent 输出', detail }]
}

export function fileActivityName(value: unknown) {
  if (typeof value !== 'string') return ''
  return snippet(value.split(/[\\/]/).at(-1), 100)
}

const safeActions: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'git',
    [
      'status',
      'diff',
      'log',
      'show',
      'branch',
      'fetch',
      'pull',
      'push',
      'add',
      'commit',
      'merge',
      'rebase',
      'checkout',
      'switch',
      'rev-parse'
    ]
  ],
  ['pnpm', ['test', 'build', 'lint', 'check', 'install', 'run', 'exec', 'typecheck']],
  ['npm', ['test', 'build', 'lint', 'check', 'install', 'run', 'exec', 'ci']],
  ['yarn', ['test', 'build', 'lint', 'check', 'install', 'run', 'exec']],
  ['node', ['--test', '--check']],
  ['bun', ['test', 'run', 'build', 'install']],
  ['cargo', ['test', 'build', 'check', 'run', 'fmt', 'clippy']],
  ['go', ['test', 'build', 'run', 'vet', 'fmt']],
  ['docker', ['build', 'run', 'ps', 'compose']],
  ['dotnet', ['test', 'build', 'run', 'restore']],
  ['python', []],
  ['python3', []],
  ['pytest', []],
  ['make', []],
  ['curl', []],
  ['bash', []],
  ['sh', []],
  ['pwsh', []],
  ['powershell', []],
  ['cmd', []],
  ['rg', []],
  ['grep', []],
  ['ls', []]
])

// Only known command names and actions enter the timeline. Never keep operands or flags with values.
export function shellActivitySummary(command: unknown, exitCode?: unknown) {
  let summary = 'Shell 命令'
  if (typeof command === 'string') {
    const line = command
      .trimStart()
      .replace(
        /^(?:env[ \t]+)?(?:(?:[A-Za-z_][\w]*=)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;&|]+)[ \t]+)+/,
        ''
      )
    const tokens = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|]+))(?:[ \t]+([^\s;&|]+))?/.exec(line)
    const program = (tokens?.[1] ?? tokens?.[2] ?? tokens?.[3])
      ?.split(/[\\/]/)
      .at(-1)
      ?.toLowerCase()
      .replace(/\.(exe|cmd|bat)$/, '')
    const actions = program && safeActions.get(program)
    if (program && actions)
      summary = program + (actions.includes(tokens?.[4] ?? '') ? ' ' + tokens![4] : '')
  }
  return Number.isSafeInteger(exitCode) ? summary + ' (exit ' + exitCode + ')' : summary
}

export function toolActivity(name: unknown, parameters: unknown): ActivityInput[] {
  const tool = snippet(name, 120)
  if (!tool) return []
  const input = record(parameters),
    kind = tool.toLowerCase()
  const file = fileActivityName(input.file_path ?? input.path ?? input.filePath ?? input.file)
  const action =
    kind === 'read'
      ? '读取'
      : kind === 'write'
        ? '写入'
        : ['edit', 'multiedit', 'apply_patch', 'replace'].includes(kind)
          ? '编辑'
          : null
  let label = action ? (file ? action + ' ' + file : action + '文件') : '调用 ' + tool
  let detail = ''
  if (
    [
      'bash',
      'pwsh',
      'powershell',
      'shell',
      'exec',
      'command',
      'shell_command',
      'run_command',
      'exec_command',
      'run_shell_command',
      'terminal'
    ].includes(kind)
  ) {
    label = '执行命令'
    detail = shellActivitySummary(input.command ?? input.cmd ?? input.script)
  } else if (kind === 'glob' || kind === 'grep') {
    label = kind === 'glob' ? '查找文件' : '搜索内容'
    detail = snippet(input.pattern)
  }
  return [{ kind: 'tool', label, tool, status: 'running', ...(detail ? { detail } : {}) }]
}

export function toolOutcome(failed: boolean): ActivityInput[] {
  return [
    {
      kind: 'tool',
      label: failed ? '工具执行失败' : '工具执行完成',
      status: failed ? 'failed' : 'completed'
    }
  ]
}
