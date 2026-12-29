import type { DatabaseSync } from 'node:sqlite'
import type { Session, SessionFilter } from '../contracts/tools.ts'
import { DomainError } from '../adapters/utils.ts'
import { inactive } from './owner.ts'

type Key = Required<SessionFilter>
export type Lease = { key: Key; version: number; owner: string; previous?: Session }
const primary = 'session_key=? AND harness=? AND cwd=?'
const params = (key: Key) => [key.session_key, key.harness, key.cwd]

// The placeholder and the lease become visible together. A reset keeps a versioned tombstone.
export function acquire(db: DatabaseSync, owner: string, key: Key): Lease {
  const values = params(key)
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(
      "INSERT OR IGNORE INTO sessions(session_key,harness,cwd,snapshot) VALUES(?,?,?,'null')"
    ).run(...values)
    const row = db.prepare('SELECT * FROM sessions WHERE ' + primary).get(...values)!
    if (row.leaseOwner && !inactive(String(row.leaseOwner)))
      throw new DomainError('会话正由其他任务占用，请稍后重试。')
    const previous = JSON.parse(String(row.snapshot)) ?? undefined
    db.prepare('UPDATE sessions SET leaseOwner=?,version=version+1 WHERE ' + primary).run(
      owner,
      ...values
    )
    db.exec('COMMIT')
    return { owner, key, version: Number(row.version) + 1, previous }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function release(db: DatabaseSync, lease: Lease, next?: Session | null) {
  // undefined preserves the prior handle on failure. null explicitly invalidates it.
  const snapshot = next === undefined ? null : JSON.stringify(next)
  const result = db
    .prepare(`UPDATE sessions SET snapshot=coalesce(?,snapshot),leaseOwner=NULL
    WHERE ${primary} AND leaseOwner=? AND version=?`)
    .run(snapshot, ...params(lease.key), lease.owner, lease.version)
  return result.changes === 1
}

export function matching(filter: SessionFilter) {
  const { session_key, harness, cwd } = filter
  return {
    where:
      'WHERE (? IS NULL OR session_key=?) AND (? IS NULL OR harness=?) AND (? IS NULL OR cwd=?)',
    values: [session_key, harness, cwd].flatMap((v) => [v ?? null, v ?? null])
  }
}
