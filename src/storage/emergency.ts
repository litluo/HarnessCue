import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
  writeFileSync,
  type BigIntStats
} from 'node:fs'
import { relative } from 'node:path'
import { diskPath } from '../adapters/utils.ts'
import type { Task } from '../contracts/tools.ts'
import { sanitizeActivityText as redact } from '../adapters/redaction.ts'
import type { Storage } from './index.ts'

const conflict = new Error('Unsafe emergency file')
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino

// Check aliases as well as hard links. Windows path.relative compares without case.
function checkTarget(path: string, dbPath: string, file?: BigIntStats) {
  const target = diskPath(path)
  const database = realpathSync.native(dbPath)
  for (const root of new Set([dbPath, database])) {
    for (const suffix of ['', '-wal', '-shm']) {
      const protectedPath = root + suffix
      if (relative(target, protectedPath) === '') throw conflict
      const info = statSync(protectedPath, { bigint: true, throwIfNoEntry: false })
      if (file && info && sameFile(info, file)) throw conflict
    }
  }
  if (file && (!file.isFile() || file.nlink !== 1n)) throw conflict
}

// Keep recovery metadata only. Never copy prompts, replies, credentials or activity logs.
export function emergencyRecord(db: Storage, tasks: Map<string, Task>, risks: Map<string, string>) {
  const rows = [
    ...Array.from(tasks.values(), (task) => ({
      kind: 'task',
      task_id: task.task_id,
      status: task.status,
      finished_at: task.finished_at,
      worktree_id: task.worktree?.worktree_id,
      cleanup_incomplete: task.cleanup_incomplete
    })),
    ...Array.from(risks.keys(), (task_id) => ({ kind: 'risk', task_id, cleanup_incomplete: true })),
    ...db.worktrees.pendingRemovalSummaries()
  ]
  const leases = db.pendingReleaseCount
  const unpersisted = rows.length + leases
  if (!unpersisted || db.path === ':memory:') return { unpersisted }
  const fallbackPath = db.path + '.unpersisted-recovery.jsonl'
  try {
    const prior = lstatSync(fallbackPath, { bigint: true, throwIfNoEntry: false })
    checkTarget(fallbackPath, db.path, prior)
    const fd = openSync(
      fallbackPath,
      constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600
    )
    try {
      const file = fstatSync(fd, { bigint: true })
      checkTarget(fallbackPath, db.path, file)
      if (prior && !sameFile(prior, file)) throw conflict
      const records = leases ? [...rows, { kind: 'lease-release', count: leases }] : rows
      for (const row of records)
        writeFileSync(
          fd,
          JSON.stringify({ ...row, owner: db.owner, at: Date.now() }, (_, value) =>
            typeof value === 'string' ? redact(value) : value
          ) + '\n'
        )
    } finally {
      closeSync(fd)
    }
    return { unpersisted, fallbackPath }
  } catch (error) {
    console.error(
      error === conflict
        ? '应急文件与 SQLite 数据库或伴生文件路径冲突或身份不安全，已跳过写入。'
        : '未能写入本地应急记录，请检查数据库目录权限。'
    )
    return { unpersisted }
  }
}
