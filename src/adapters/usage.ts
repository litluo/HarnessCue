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

function stepNumber(value: unknown) {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : undefined
}

// DSH headless resets its usage accumulator after each step_end. Only sum
// counters reported by every distinct step of one identified turn.
function sumCounters(steps: Map<number, TokenUsage | null> | (TokenUsage | null)[]) {
  const total: TokenUsage = {}
  counter: for (const key of [
    'inputTokens',
    'cachedInputTokens',
    'outputTokens',
    'totalTokens'
  ] as const) {
    let sum = 0
    for (const step of steps.values()) {
      const value = step?.[key]
      if (value === undefined) continue counter
      sum += value
    }
    if (Number.isSafeInteger(sum)) total[key] = sum
  }
  return total
}

export function extractUsage(harness: HarnessId, stdout: string): TokenUsage | null {
  const usage: TokenUsage = {}
  const totals: TokenUsage = {}
  let multiple = false
  function identityObserver() {
    let previous: unknown
    return (id: unknown) => {
      const key = id ?? Symbol()
      const changed = previous !== undefined && key !== previous
      if (changed) multiple = true
      previous = key
      return changed
    }
  }
  const observe = identityObserver()
  const steps = new Map<number, TokenUsage | null>()
  const observeTurn = identityObserver()
  let canSum = true
  // A mixed stream may only report a final snapshot explicitly tied to its first session.
  let sessionId: string | number | undefined
  let mixedSessions = false
  let matchingFinal: TokenUsage | null = null
  for (const line of stdout.split(/\r?\n/)) {
    const event = activityObject(line)
    let raw: unknown
    let observeId: unknown
    let step: number | undefined
    let stepEnd = false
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
      case 'qodercn':
      case 'claude':
        if (event.type === 'result' || (!event.type && typeof event.subtype === 'string')) {
          final = true
          raw = event.usage
          if (harness === 'qodercn' && !Object.values(counters(raw) ?? {}).some((n) => n > 0)) {
            const models = Object.values(fields(event.modelUsage)).map(counters)
            raw = models.length ? sumCounters(models) : undefined
            if (!Object.values(counters(raw) ?? {}).some((n) => n > 0)) raw = undefined
          }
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
        const session = event.sessionId ?? event.session_id
        if (validId(session)) {
          sessionId ??= session
          if (session !== sessionId) mixedSessions = true
        }
        const phase = event.type === 'status' ? event.phase : event.type
        stepEnd = phase === 'step_end'
        step = stepNumber(event.step)
        const turnEnd = phase === 'turn_end'
        if (final || stepEnd || turnEnd || event.type === 'usage')
          raw = event.usage ?? fields(event.reason).usage ?? fields(event.result).usage
        if (
          !final &&
          (stepEnd || turnEnd || phase === 'step_start' || phase === 'turn_start' || raw)
        ) {
          const turn = event.turn_id ?? event.turnId ?? event.turn
          let turnKey: string | undefined
          if (validId(turn)) {
            turnKey = 'turn:' + JSON.stringify(turn)
            if (!stepEnd) observeId = turnKey
            else if (step !== undefined) observeId = 'step:' + JSON.stringify([turn, step])
          }
          if (observeTurn(turnKey) || !turnKey) canSum = false
          if (stepEnd || phase === 'step_start') {
            if (step === undefined) {
              canSum = false
              multiple = true
            } else if (!steps.has(step)) steps.set(step, null)
          }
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
    if (final && typeof turns === 'number' && Number.isSafeInteger(turns) && turns > 1) {
      multiple = true
      canSum = false
    }
    const snapshot = raw ? counters(raw) : null
    if (final && sessionId !== undefined) {
      matchingFinal = (event.sessionId ?? event.session_id) === sessionId ? snapshot : null
    }
    // Never mix step totals with streamed, turn-level or session-level snapshots.
    if (!final) {
      if (stepEnd && canSum && step !== undefined) steps.set(step, snapshot)
      else if (snapshot && (harness === 'dsh' || harness === 'tokenworks')) canSum = false
      if (stepEnd || snapshot) observe(observeId)
    }
    if (snapshot) Object.assign(final ? totals : usage, snapshot)
  }
  if (mixedSessions) return matchingFinal
  // Positive, unique step numbers must cover the entire range 1..size.
  for (let i = 1; i <= steps.size; i++)
    if (!steps.has(i)) return Object.keys(totals).length ? totals : null
  // A single turn can fill gaps in a terminal snapshot. Never mix one
  // message's counters into an aggregate covering multiple turns.
  if (canSum && steps.size > 1 && !Object.keys(totals).length)
    Object.assign(totals, sumCounters(steps))
  const result = multiple || steps.size > 1 ? totals : { ...usage, ...totals }
  if (harness === 'qodercn' && !Object.values(result).some((n) => n > 0)) return null
  return Object.keys(result).length ? result : null
}
