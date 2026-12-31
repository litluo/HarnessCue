import type { TokenUsage } from '../contracts/runs.ts'
import { record } from '../harnesses/models.ts'
import { shellActivitySummary } from './activity.ts'
import { streamMask, redact, thinkingParts, type ActivityInput } from './redaction.ts'
import { DomainError } from './utils.ts'

type Channel = 'text' | 'commentary' | 'thinking' | 'tool'
type Message = { phase?: string; parts: string[]; sent: number; full?: string }
const labels = { text: 'Agent 输出', commentary: '进度说明', thinking: '思考', tool: '工具活动' }

function usage(value: unknown): TokenUsage | null {
  const u = record(value)
  const last = record(u.last ?? u.lastTokenUsage ?? u.last_token_usage ?? u.total ?? u)
  const result: TokenUsage = {}
  for (const key of ['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens'] as const) {
    const count = last[key] ?? last[key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) result[key] = count
  }
  return Object.keys(result).length ? result : null
}

// Progress validation is independent of what is safe or useful to show in the timeline.
export function isTurnProgress(method: string, p: Record<string, unknown>) {
  switch (method) {
    case 'turn/started':
      return typeof record(p.turn).id === 'string'
    case 'turn/plan/updated':
      return Array.isArray(p.plan)
    case 'turn/diff/updated':
      return typeof p.diff === 'string'
    case 'item/started':
    case 'item/completed':
      return typeof record(p.item).type === 'string'
    case 'item/agentMessage/delta':
    case 'item/plan/delta':
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta':
    case 'item/reasoning/delta':
    case 'item/commandExecution/outputDelta':
    case 'item/fileChange/outputDelta':
      return typeof p.delta === 'string' && p.delta.length > 0
    case 'item/reasoning/summaryPartAdded':
      return Number.isSafeInteger(p.summaryIndex) && Number(p.summaryIndex) >= 0
    case 'reasoning':
      return typeof (p.delta ?? p.text) === 'string'
    case 'thread/tokenUsage/updated':
      return usage(p.tokenUsage ?? p.usage) !== null
    case 'hook/started':
    case 'hook/completed':
      return typeof record(p.run).id === 'string'
    case 'model/rerouted':
      return typeof p.fromModel === 'string' && typeof p.toModel === 'string'
    case 'model/safetyBuffering/updated':
      return typeof p.showBufferingUi === 'boolean'
    case 'model/verification':
      return Array.isArray(p.verifications)
    case 'item/mcpToolCall/progress':
      return typeof p.message === 'string'
    case 'item/fileChange/patchUpdated':
      return Array.isArray(p.changes)
    case 'item/commandExecution/terminalInteraction':
      return typeof p.processId === 'string' && typeof p.stdin === 'string'
    case 'item/autoApprovalReview/started':
    case 'item/autoApprovalReview/completed':
      return typeof p.reviewId === 'string' && !!p.review
    case 'turn/moderationMetadata':
      return Object.hasOwn(p, 'metadata')
    case 'thread/goal/updated':
      return typeof p.goal === 'object' && !!p.goal
    case 'thread/compacted':
      return true
    default:
      return false
  }
}

// Each turn owns its decoders and redaction tails. Never display arbitrary RPC diagnostics.
export class CodexEvents {
  private emit: (event: ActivityInput) => void
  private masks = {
    text: streamMask(),
    commentary: streamMask(),
    thinking: streamMask(),
    tool: streamMask()
  }
  private messages = new Map<string, Message>()
  private summaries = new Map<string, Map<number, string>>()
  private tokens: TokenUsage | null = null
  constructor(emit: (event: ActivityInput) => void) {
    this.emit = emit
  }

  private publish(kind: Channel, text: string) {
    for (const detail of thinkingParts(text)) {
      if (detail.trim())
        this.emit({ kind: kind === 'commentary' ? 'text' : kind, label: labels[kind], detail })
    }
  }
  private push(kind: Channel, value: unknown) {
    if (typeof value === 'string') this.publish(kind, this.masks[kind](value))
  }
  private message(id: unknown, phase: unknown) {
    const key = typeof id === 'string' ? id : ''
    let entry = this.messages.get(key)
    if (!entry) this.messages.set(key, (entry = { parts: [], sent: 0 }))
    if (typeof phase === 'string') entry.phase = phase
    return entry
  }
  private drain(message: Message) {
    const channel = message.phase === 'commentary' ? 'commentary' : 'text'
    while (message.sent < message.parts.length) this.push(channel, message.parts[message.sent++])
  }
  private complete(item: Record<string, unknown>) {
    const message = this.message(item.id, item.phase)
    const streamed = message.full ?? message.parts.slice(0, message.sent).join('')
    const full =
      typeof item.text === 'string' ? item.text : (message.full ?? message.parts.join(''))
    if (full.startsWith(streamed))
      this.push(message.phase === 'commentary' ? 'commentary' : 'text', full.slice(streamed.length))
    message.full = full
    message.parts = []
    message.sent = 0
  }
  flush() {
    for (const message of this.messages.values()) this.drain(message)
    for (const kind of Object.keys(this.masks) as Channel[])
      this.publish(kind, this.masks[kind].flush())
  }
  accept(method: string, p: Record<string, unknown>) {
    const item = record(p.item)
    switch (method) {
      case 'turn/started':
        this.emit({ kind: 'phase', status: 'running', label: 'Codex 开始处理' })
        break
      case 'item/agentMessage/delta':
        if (typeof p.delta === 'string') {
          const message = this.message(p.itemId, p.phase)
          if (message.full !== undefined) break
          message.parts.push(p.delta)
          // An unclassified item may still complete as commentary. Preserve the answer mask's tail.
          if (message.phase !== undefined) this.drain(message)
        }
        break
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
      case 'item/reasoning/delta':
      case 'reasoning': {
        const delta = p.delta ?? p.text
        if (typeof delta === 'string' && typeof p.itemId === 'string') {
          const index = typeof p.summaryIndex === 'number' ? p.summaryIndex : 0
          let parts = this.summaries.get(p.itemId)
          if (!parts) this.summaries.set(p.itemId, (parts = new Map()))
          parts.set(index, (parts.get(index) ?? '') + delta)
        }
        this.push('thinking', delta)
        break
      }
      case 'item/started':
      case 'item/completed': {
        const completed = method === 'item/completed'
        if (item.type === 'agentMessage') {
          if (completed) this.complete(item)
          else this.message(item.id, item.phase)
        } else if (item.type === 'reasoning' && completed) {
          const summary = item.summary ?? item.text
          const parts = typeof item.id === 'string' ? this.summaries.get(item.id) : undefined
          for (const [index, part] of (Array.isArray(summary) ? summary : [summary]).entries()) {
            const seen = parts?.get(index) ?? ''
            if (typeof part === 'string' && part.startsWith(seen))
              this.push('thinking', part.slice(seen.length))
          }
        } else if (
          completed &&
          (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') &&
          (item.status === 'failed' || item.success === false || item.error)
        ) {
          this.emit({ kind: 'tool', label: '工具执行失败', status: 'failed', tool: item.type })
        } else if (item.type === 'commandExecution' || item.type === 'fileChange') {
          const command = item.type === 'commandExecution'
          const detail = command
            ? shellActivitySummary(item.command, item.exitCode)
            : '文件变更 ' + (Array.isArray(item.changes) ? item.changes.length : 0) + ' 项'
          // Keep only recognized command actions and counts, never arguments, patches or paths.
          this.emit({
            kind: 'tool',
            label: command ? '执行命令' : '文件变更',
            tool: item.type,
            status: !completed
              ? 'running'
              : item.status === 'failed' ||
                  item.status === 'declined' ||
                  (typeof item.exitCode === 'number' && item.exitCode !== 0)
                ? 'failed'
                : 'completed',
            detail: this.masks.tool(detail + '\n').trim()
          })
        }
        break
      }
      case 'thread/tokenUsage/updated':
        this.tokens = usage(p.tokenUsage ?? p.usage) ?? this.tokens
        break
    }
  }
  result(turn: Record<string, unknown>, allowEmpty: boolean) {
    if (Array.isArray(turn.items))
      for (const raw of turn.items) {
        const item = record(raw)
        if (item.type === 'agentMessage') this.complete(item)
      }
    // Assemble before redacting: a credential can span several distinct answer items.
    const answer = [...this.messages.values()]
      .filter((item) => item.phase !== 'commentary')
      .map((item) => item.full ?? item.parts.join(''))
      .join('')
    const { text: reply, count: redactions } = redact(answer.trim())
    if (!reply && !allowEmpty) throw new DomainError('Codex 完成了 turn，但没有返回模型文本。')
    return { reply, redactions, usage: usage(turn.tokenUsage ?? turn.usage) ?? this.tokens }
  }
}
