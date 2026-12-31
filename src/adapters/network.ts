import { record } from '../harnesses/models.ts'
import { DomainError } from './utils.ts'

export class NetworkFailure extends DomainError {
  constructor() {
    super('无法连接模型服务，请检查网络和提供方配置。')
  }
}
export const sandboxFailure =
  /setup helper exited with (?:status|code)\s*[:=]?\s*(?:Some\(\s*)?[+-]?0*[1-9]\d*\b|sandbox setup failed|windows sandbox[^\r\n]{0,160}(?:initialization|setup|start)[^\r\n]{0,160}(?:failed|error)/i
// Source line and column numbers are not HTTP status codes.
export function withoutSourceLocations(text: string) {
  return text.replace(/(\.[a-z][\w+-]{0,15}):\d+(?::\d+)?\b/gi, '$1')
}
const nonRetryable =
  /\b(?:400|401|403|404|422|429)\b|authenticat|unauthori[sz]ed|forbidden|permission denied|login required|not logged in|(?:missing|invalid|no)[ _-]?api[_ -]?key|missing.credential|rate.limit|quota|insufficient.credit|(?:invalid|unknown|unsupported|unexpected|bad)[ _-]+(?:argument|option|flag|request|param\w*|model|reasoning)|model.{0,50}(?:not found|not supported|does not exist|invalid)|not authorized|access denied|invalid_request|conflicts with --effort|--effort is not supported|cancelled|canceled|aborted|deadline exceeded|\b(?:task|idle|request|operation) time(?:d out|out)\b/i
const outage =
  /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EAI_AGAIN|stream disconnected|connection closed|reconnecting|failed to fetch|socket hang up|network error|(?:HTTP(?:\/\d(?:\.\d)?)?|(?:error_)?status(?:Code|_code)?)["\s:=]+50[234]|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i
export function networkSignal(message: string, willRetry = false) {
  if (nonRetryable.test(withoutSourceLocations(message))) return
  // Never copy raw diagnostics (possibly credentials or split private keys) to the task.
  const hit = outage.exec(message)?.[0]
  if (hit) return hit.slice(0, 64)
  return willRetry ? 'Codex willRetry' : undefined
}

// A prior reconnect notice alone cannot justify replaying a later unrelated failure.
export function retryableFailure(primary: string, fallback: string) {
  if (
    nonRetryable.test(withoutSourceLocations(primary)) ||
    nonRetryable.test(withoutSourceLocations(fallback))
  )
    return false
  const lines = (primary.trim() || fallback).split(/[\r\n]+/)
  for (let i = lines.length - 1; i >= 0; i--) {
    const detail = diagnostic(lines[i]).trim()
    if (detail) return Boolean(networkSignal(detail))
  }
  return false
}

// Keep status metadata in diagnostics, but never treat model or tool output as a transport error.
type Row = Record<string, unknown>
function errorEvent(event: Row) {
  return (
    event.is_error ||
    event.error ||
    event.type === 'error' ||
    event.type === 'turn.failed' ||
    event.status === 'failed' ||
    record(event.reason).kind === 'error'
  )
}
function transport(event: Row) {
  if (
    event.type === 'tool_result' ||
    event.type === 'item.completed' ||
    event.type === 'user' ||
    event.type === 'assistant' ||
    event.type === 'reasoning' ||
    event.type === 'thinking' ||
    event.type === 'text'
  )
    return ''
  if (
    errorEvent(event) ||
    event.willRetry === true ||
    event.subtype === 'api_retry' ||
    ['warning', 'log', 'retry'].includes(String(event.type)) ||
    (!event.type && event.message)
  )
    return JSON.stringify(event)
  return ''
}
export function diagnostic(line: string) {
  if (!line.trimStart().startsWith('{')) return line
  try {
    return transport(record(JSON.parse(line)))
  } catch {
    return ''
  }
}

export function toolFailed(item: Row) {
  const exit = item.exitCode ?? item.exit_code
  return (
    item.status === 'failed' ||
    item.status === 'error' ||
    item.status === 'declined' ||
    item.success === false ||
    item.is_error === true ||
    Boolean(item.error) ||
    record(item.result).isError === true ||
    (typeof exit === 'number' && exit !== 0)
  )
}
export function failedSandboxOutput(item: Row) {
  return (
    toolFailed(item) &&
    sandboxFailure.test(
      JSON.stringify([
        item.error,
        item.output,
        item.result,
        item.content,
        item.stderr,
        item.aggregatedOutput,
        item.aggregated_output
      ])
    )
  )
}
function contentParts(event: Row) {
  const nested = record(event.message).content
  return [
    ...(Array.isArray(nested) ? nested : []),
    ...(Array.isArray(event.content) ? event.content : [])
  ]
}
export function toolResults(event: Row) {
  if (event.type === 'tool_result') return [event]
  if (event.type === 'item.completed') {
    const item = record(event.item)
    if (
      ['command_execution', 'file_change', 'mcp_tool_call', 'dynamic_tool_call'].includes(
        String(item.type)
      )
    )
      return [item]
  }
  const content = contentParts(event)
  if (event.type === 'user' && content.length)
    return content.map(record).filter((part) => part.type === 'tool_result')
  return []
}

export type Observation = { kind: 'issue'; detail: string } | { kind: 'progress' | 'noise' }
const noise: Observation = { kind: 'noise' },
  progress: Observation = { kind: 'progress' }
const heartbeat =
  /^(?:ping|pong|heartbeat|keep[ _-]?alive|api_retry|retry(?:ing)?|:\s*ping|:)(?:\s|$)/i
export function classifyOutput(line: string, event?: Row): Observation {
  if (!line.trim()) return noise
  const detail = networkSignal(event ? transport(event) : line)
  if (detail) return { kind: 'issue', detail }
  if (!event)
    return heartbeat.test(line.trim()) ||
      /^(?:event:\s*(?:ping|heartbeat)|data:\s*\{\s*\})$/i.test(line.trim())
      ? noise
      : progress
  if (event.event === 'step_update') {
    const step = record(event.step_update)
    return step.text_delta || step.thought_delta || step.thinking_delta || step.step_type === 'tool'
      ? progress
      : noise
  }
  if (event.type === 'tool_result' || event.type === 'item.completed') return progress
  if (event.subtype === 'api_retry' || heartbeat.test(String(event.type)) || errorEvent(event))
    return noise
  if (event.type === 'status')
    return ['step_start', 'step_end', 'turn_start', 'turn_end'].includes(String(event.phase))
      ? progress
      : noise
  if (event.type === 'assistant' || event.type === 'user') {
    const content = contentParts(event)
    return content.some((v) => {
      const part = record(v)
      return (
        part.type === 'tool_result' ||
        part.type === 'tool_use' ||
        Boolean(part.text || part.thinking || part.reasoning)
      )
    })
      ? progress
      : noise
  }
  if (event.type === 'text' || event.type === 'thinking' || event.type === 'reasoning')
    return event.text || event.delta || event.reasoning || event.thinking ? progress : noise
  if (event.type === 'stream_event')
    return record(event.event).type === 'content_block_delta' ? progress : noise
  return [
    'item.started',
    'turn.started',
    'turn.completed',
    'tool_call',
    'step_start',
    'step_end',
    'turn_start',
    'turn_end',
    'final',
    'result'
  ].includes(String(event.type))
    ? progress
    : noise
}
export function systemSandboxFailure(event: Row) {
  return (
    (event.type === 'error' ||
      event.type === 'turn.failed' ||
      (event.type === 'system' &&
        (event.subtype === 'error' || !!event.error || event.level === 'error')) ||
      (event.type === 'result' && !!event.is_error) ||
      record(event.reason).kind === 'error') &&
    sandboxFailure.test(
      JSON.stringify([
        event.error,
        event.message,
        event.errors,
        event.reason,
        event.text,
        event.result
      ])
    )
  )
}
