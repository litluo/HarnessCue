import type { Request, SessionPolicy } from '../contracts/tools.ts'
import { agentEnvironment } from '../adapters/shared.ts'
import { DomainError } from '../adapters/utils.ts'

function setting(env: NodeJS.ProcessEnv, key: string, fallback: number) {
  const value = env[key] ?? String(fallback)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new DomainError(key + ' 必须为非负整数。')
  return Number(value)
}
export const queuedLimit = () => setting(process.env, 'HARNESSCUE_MAX_QUEUED', 32)
export const queuedPromptBytes = 4 * 1024 * 1024

export function concurrency() {
  const limit = setting(process.env, 'HARNESSCUE_MAX_CONCURRENCY', 4)
  if (!limit) throw new DomainError('并发上限必须大于 0。')
  return limit
}
export function delegation(env = process.env) {
  const depth = setting(env, 'HARNESSCUE_DEPTH', 0)
  const max = setting(env, 'HARNESSCUE_MAX_DEPTH', 1)
  if (depth >= max) throw new DomainError('已达到 HARNESSCUE_MAX_DEPTH 递归深度上限，拒绝委派。')
  return { HARNESSCUE_DEPTH: String(depth + 1), HARNESSCUE_MAX_DEPTH: String(max) }
}
export function childEnvironment(overrides?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...agentEnvironment({ ...process.env, ...overrides }), ...delegation() }
}

export function networkTimeout(value?: number, env = process.env) {
  const seconds = value ?? setting(env, 'HARNESSCUE_NETWORK_TIMEOUT_SEC', 300)
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 2147483)
    throw new DomainError(
      'network_timeout_sec / HARNESSCUE_NETWORK_TIMEOUT_SEC 必须是 0–2147483 的整数。'
    )
  return seconds
}
export function networkRetryMax(env = process.env) {
  const max = setting(env, 'HARNESSCUE_NETWORK_RETRY_MAX', 0)
  if (max > 5) throw new DomainError('HARNESSCUE_NETWORK_RETRY_MAX 必须是 0–5 的整数。')
  return max
}

export function idleTimeout(value?: number, env = process.env) {
  const seconds = value ?? setting(env, 'HARNESSCUE_IDLE_TIMEOUT_SEC', 0)
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 2147483)
    throw new DomainError(
      'idle_timeout_sec / HARNESSCUE_IDLE_TIMEOUT_SEC 必须是 0–2147483 的整数。'
    )
  return seconds
}

export function nativeThreadsPolicy(env = process.env) {
  const policy = env.HARNESSCUE_NATIVE_THREADS ?? 'off'
  if (policy !== 'off' && policy !== 'read')
    throw new DomainError('HARNESSCUE_NATIVE_THREADS 只支持 off 或 read。')
  return policy
}

export function codexTransport(env = process.env) {
  const mode = env.HARNESSCUE_CODEX_TRANSPORT ?? 'exec'
  if (mode !== 'exec' && mode !== 'app-server')
    throw new DomainError('HARNESSCUE_CODEX_TRANSPORT 只支持 exec 或 app-server。')
  return mode
}

export function persistSessions(env = process.env): SessionPolicy {
  const policy = env.HARNESSCUE_PERSIST_SESSIONS ?? 'auto'
  if (policy !== 'auto' && policy !== 'always' && policy !== 'never')
    throw new DomainError('HARNESSCUE_PERSIST_SESSIONS 只支持 auto、always 或 never。')
  return policy
}
export function resolveEphemeral(
  input: Pick<Request, 'ephemeral' | 'session_key'>,
  appServer: boolean
) {
  if (appServer) return true
  if (input.ephemeral !== undefined) return input.ephemeral
  const policy = persistSessions()
  return policy === 'auto' ? !input.session_key : policy === 'never'
}
