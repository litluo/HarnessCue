import type { Harness } from '../contracts/agents.ts'
import type { Session, WorktreeResult, ManagedWorktree } from '../contracts/tools.ts'
import { sanitizeActivityText as redact } from '../adapters/redaction.ts'
import { statusBudget, safeWorktree, compactWorktree } from '../storage/tasks.ts'

// Catalogs include model identifiers as object keys as well as values.
function scrub(value: unknown): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(scrub)
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [redact(key), scrub(item)])
    )
  return value
}

export function displayHarness(h: Harness): Harness {
  return scrub(h) as Harness
}

export function displaySession(row: Session) {
  const session_key = redact(row.session_key),
    cwd = redact(row.cwd)
  return {
    session_key,
    cwd,
    harness: row.harness,
    mode: row.mode,
    fast: row.fast,
    updated_at: row.updated_at,
    model: row.model && redact(row.model),
    effort: row.effort && redact(row.effort),
    masked: session_key !== row.session_key || cwd !== row.cwd
  }
}

export function textBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value)))
}

export const sessionLimit = 1000
export function sessionList(rows: Session[]) {
  const sessions = []
  let remaining = statusBudget - 1024
  for (const row of rows) {
    const item = displaySession(row)
    remaining -= textBytes(item) + 1
    if (remaining < 0 || sessions.length === sessionLimit) return { sessions, truncated: true }
    sessions.push(item)
  }
  return { sessions }
}

export function displayWorktrees(
  result: WorktreeResult,
  budget = statusBudget - 1024
): WorktreeResult {
  const worktrees: ManagedWorktree[] = []
  let truncated = result.truncated
  for (const row of result.worktrees) {
    let item = safeWorktree(row)
    if (textBytes(item) + 1 > budget) {
      item = compactWorktree(item)
      truncated = true
    }
    budget -= textBytes(item) + 1
    if (budget < 0) break
    worktrees.push(item)
  }
  return { ...result, worktrees, truncated }
}
