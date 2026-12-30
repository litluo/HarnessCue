import type { HarnessId } from '../contracts/agents.ts'
import type { TokenUsage } from '../contracts/runs.ts'
import { activityObject } from './activity.ts'

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

// Counters are snapshots. Never sum streamed duplicates or derive totals from partial usage.
function counters(value: unknown): TokenUsage | null {
  const u = fields(value)
  const usage: TokenUsage = {}
  function set(key: keyof TokenUsage, value: unknown) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) usage[key] = value
  }
  set(
    'inputTokens',
    u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokenCount ?? u.input
  )
  set(
    'cachedInputTokens',
    u.cached_input_tokens ??
      u.cachedInputTokens ??
      u.cache_read_input_tokens ??
      u.cachedContentTokenCount ??
      u.cacheReadTokens ??
      u.cacheRead ??
      u.prompt_cache_hit_tokens ??
      fields(u.prompt_tokens_details).cached_tokens
  )
  set(
    'outputTokens',
    u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? u.output
  )
  set('totalTokens', u.total_tokens ?? u.totalTokens ?? u.totalTokenCount)
  return Object.keys(usage).length ? usage : null
}

function validId(value: unknown): value is string | number {
  return typeof value === 'string'
    ? value.trim().length > 0
    : typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function extractUsage(harness: HarnessId, stdout: string): TokenUsage | null {
  const usage: TokenUsage = {}
  const totals: TokenUsage = {}
  let multiple = false
  function identityObserver() {
    let previous: unknown
    return (id: unknown) => {
      const key = id ?? Symbol()
      if (previous !== undefined && key !== previous) multiple = true
      previous = key
    }
  }
  const observe = identityObserver()
  const observeTurn = identityObserver()
  for (const line of stdout.split(/\r?\n/)) {
    const event = activityObject(line)
    let raw: unknown
    let observeId: unknown
    let turnKey: string | undefined
    let stepEnd = false
    let turnEnd = false
    let final = false
    switch (harness) {
      case 'codex': {
        const payload = fields(event.payload)
        if (event.type === 'turn.completed') {
          final = true
          raw = event.usage ?? fields(event.token_usage).last_token_usage ?? event.token_usage
        } else if (
          event.type === 'token_usage' ||
          event.type === 'token_count' ||
          (event.type === 'event_msg' && payload.type === 'token_count')
        ) {
          // total_token_usage spans the entire native session, including earlier calls.
          observeId = event.turn_id ?? payload.turn_id
          raw =
            fields(event.info ?? payload.info).last_token_usage ??
            event.last_token_usage ??
            fields(event.token_usage).last_token_usage ??
            event.usage ??
            event.token_usage ??
            event
        }
        break
      }
      case 'claude':
        if (event.type === 'result' || (!event.type && typeof event.subtype === 'string')) {
          final = true
          raw = event.usage
        } else if (event.type === 'assistant' || event.type === 'message_start') {
          const message = fields(event.message)
          observeId = message.id
          raw = message.usage
        } else if (event.type === 'stream_event' && fields(event.event).type === 'message_start') {
          const message = fields(fields(event.event).message)
          observeId = message.id
          raw = message.usage
        }
        break
      case 'tokenworks':
      case 'dsh': {
        final = event.type === 'final'
        stepEnd =
          event.type === 'step_end' || (event.type === 'status' && event.phase === 'step_end')
        turnEnd =
          event.type === 'turn_end' || (event.type === 'status' && event.phase === 'turn_end')
        if (final || stepEnd || turnEnd || event.type === 'usage') {
          const turn = event.turn_id ?? event.turnId ?? event.turn
          if (validId(turn)) {
            turnKey = 'turn:' + JSON.stringify(turn)
            if (!stepEnd) observeId = turnKey
            else if (validId(event.step)) observeId = 'step:' + JSON.stringify([turn, event.step])
          }
          raw = event.usage ?? fields(event.reason).usage ?? fields(event.result).usage
        }
        break
      }
      case 'antigravity':
        if (event.event === 'result' || event.type === 'result') {
          const result = fields(event.result)
          final = true
          raw = result.usageMetadata ?? result.usage ?? event.usageMetadata ?? event.usage
        }
        break
    }
    const turns = event.num_turns
    if (final && typeof turns === 'number' && Number.isSafeInteger(turns) && turns > 1)
      multiple = true
    const snapshot = raw && counters(raw)
    // A counterless turn closure identifies its turn, but adds no second snapshot.
    if (!final) {
      if ((harness === 'dsh' || harness === 'tokenworks') && (stepEnd || turnEnd || snapshot))
        observeTurn(turnKey)
      if (stepEnd || snapshot) observe(observeId)
    }
    if (snapshot) Object.assign(final ? totals : usage, snapshot)
  }
  // A single turn can fill gaps in a terminal snapshot. Never mix one
  // message's counters into an aggregate covering multiple turns.
  const result = multiple ? totals : { ...usage, ...totals }
  return Object.keys(result).length ? result : null
}
