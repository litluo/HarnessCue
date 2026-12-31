import { harnessNames, type HarnessId } from '../contracts/agents.ts'
import { DomainError } from '../adapters/utils.ts'
import { Worktrees, immediate } from './worktrees.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import type { Task, Session, SessionFilter } from '../contracts/tools.ts'

import { inactive, registerOwner, retireOwner } from './owner.ts'
import { acquire, release, matching, type Lease } from './sessions.ts'
import { boundedTasks, safeTask, statusBudget } from './tasks.ts'

import { cut, sanitizeActivityText } from '../adapters/redaction.ts'

export function promptPreview(prompt: string) {
  return replyPreview(sanitizeActivityText(prompt).toWellFormed(), true)
}
function replyPreview(reply: string, mark = false) {
  let end = 0,
    remaining = 16384
  for (const char of reply) {
    if (mark && remaining === 1 && end + char.length < reply.length)
      return reply.slice(0, end) + '…'
    end += char.length
    if (--remaining === 0) break
  }
  return reply.slice(0, end)
}

// Count Unicode code points without expanding a multi-MiB snapshot into an array.
export function replyPage(
  task: Task,
  offset = 0,
  length = 16384,
  budget = statusBudget - 1024
): Task {
  let total = 0
  const chars: string[] = []
  for (const char of task.reply ?? '') {
    if (total >= offset && chars.length < length) chars.push(char)
    total++
  }
  // Reserve room for truncated metadata and at least one escaped code point before trimming activity.
  const [page] = boundedTasks(
    [{ ...task, reply: '', reply_offset: offset, reply_total_chars: total, reply_has_more: false }],
    1,
    budget - 64
  )
  // Account for the JSON text block and outer RPC escaping, including the metadata.
  const fits = (reply: string) =>
    Buffer.byteLength(JSON.stringify(JSON.stringify({ ...page, reply, truncated: true }))) <= budget
  if (chars.length && !fits(chars[0])) throw new DomainError('回复预算不足，请缩短请求 ID。')
  let low = 0,
    high = chars.length
  if (fits(chars.join(''))) low = high
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(chars.slice(0, mid).join(''))) low = mid
    else high = mid - 1
  }
  page.reply = chars.slice(0, low).join('')
  page.reply_has_more = offset + low < total
  if (low < chars.length) page.truncated = true
  return page
}
export function dataDir() {
  return (
    process.env.HARNESSCUE_DATA_DIR ||
    (process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'HarnessCue')
      : join(homedir(), '.local', 'share', 'harnesscue'))
  )
}

export const databasePath = () => process.env.HARNESSCUE_DB_PATH || join(dataDir(), 'state.sqlite')

function migrate(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE')
  try {
    if (
      !db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .some((row) => row.name === 'preview')
    )
      db.exec('ALTER TABLE tasks ADD COLUMN preview TEXT')
    if (
      !db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .some((row) => row.name === 'effective_cwd')
    ) {
      db.exec(`ALTER TABLE tasks ADD COLUMN effective_cwd TEXT;
        UPDATE tasks SET effective_cwd=coalesce(
          (SELECT worktree_path FROM worktrees WHERE task_id=tasks.id),json_extract(snapshot,'$.cwd'))
        WHERE json_extract(snapshot,'$.mode')='write'`)
    }
    db.exec(`CREATE INDEX IF NOT EXISTS tasks_active_writers ON tasks(effective_cwd)
        WHERE status IN ('queued','running') AND effective_cwd IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_active_owners ON tasks(owner) WHERE status IN ('queued','running');
      CREATE INDEX IF NOT EXISTS tasks_write_risk ON tasks(effective_cwd)
        WHERE effective_cwd IS NOT NULL AND json_extract(snapshot,'$.cleanup_incomplete')=1`)
    const names = db
      .prepare('PRAGMA table_info(sessions)')
      .all()
      .map((r) => r.name)
    if (!names.includes('version'))
      db.exec('ALTER TABLE sessions ADD COLUMN version INTEGER NOT NULL DEFAULT 0')
    if (!names.includes('leaseOwner')) db.exec('ALTER TABLE sessions ADD COLUMN leaseOwner TEXT')
    db.exec('CREATE TABLE IF NOT EXISTS ui_prefs(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function cleanOrder(value: unknown): HarnessId[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value.filter(
        (id): id is HarnessId => typeof id === 'string' && Object.hasOwn(harnessNames, id)
      )
    )
  ]
}
export class Storage {
  harnessOrder(): HarnessId[] {
    const row = this.db.prepare("SELECT value FROM ui_prefs WHERE key='harness_order'").get()
    if (!row) return []
    try {
      return cleanOrder(JSON.parse(String(row.value)))
    } catch {
      return []
    }
  }
  setHarnessOrder(order: HarnessId[]): HarnessId[] {
    const ids = cleanOrder(order)
    if (ids.length)
      this.db
        .prepare(
          "INSERT INTO ui_prefs(key,value) VALUES('harness_order',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        )
        .run(JSON.stringify(ids))
    else this.db.prepare("DELETE FROM ui_prefs WHERE key='harness_order'").run()
    return ids
  }
  readonly path: string
  private nextCheck = 0
  private recoveryFailed = false
  readonly worktrees: Worktrees
  readonly owner = registerOwner()
  private db: DatabaseSync
  private pendingReleases = new Map<Lease, Session | null | undefined>()
  constructor(path = databasePath()) {
    this.path = path === ':memory:' ? path : resolve(path)
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS tasks(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, status TEXT NOT NULL, snapshot TEXT NOT NULL, preview TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions(
        session_key TEXT, harness TEXT, cwd TEXT, snapshot TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 0, leaseOwner TEXT,
        PRIMARY KEY(session_key,harness,cwd)
      );
    `)
    this.worktrees = new Worktrees(this.db, this.owner, () => this.reconcileDeadOwners(true))
    migrate(this.db)
    this.recover()
  }
  recover() {
    this.reconcileDeadOwners(true)
  }
  // A failed recovery must not hide readable snapshots or authorize new writes.
  reconcileForRead(force = false) {
    try {
      this.reconcileDeadOwners(force)
    } catch {
      /* read the last committed state */
    }
  }
  reconcileDeadOwners(force = false) {
    const now = performance.now()
    if (!force && now < this.nextCheck) {
      if (this.recoveryFailed) throw new DomainError('外部宿主恢复失败，请检查 SQLite 后重试。')
      return
    }
    this.nextCheck = now + 300
    this.recoveryFailed = true
    this.recoverInactiveOwners()
    this.recoveryFailed = false
  }
  private recoverInactiveOwners() {
    const owners = this.db
      .prepare(`SELECT owner FROM tasks WHERE status IN ('queued','running') AND owner<>?
      UNION SELECT owner FROM worktrees WHERE status IN ('creating','active','removing') AND owner<>?`)
      .all(this.owner, this.owner)
      .map((row) => String(row.owner))
      .filter(inactive)
    if (!owners.length) return
    // Check liveness before taking a write lock. Recheck ownership and state in the UPDATE.
    const interrupt = this.db.prepare(`UPDATE tasks SET status='interrupted',preview=NULL,
      snapshot=json_set(CASE WHEN status='running' AND effective_cwd IS NOT NULL
        THEN json_set(snapshot,'$.cleanup_incomplete',json('true')) ELSE snapshot END,
        '$.status','interrupted','$.finished_at',?,
        '$.duration_ms',max(0,?-coalesce(json_extract(snapshot,'$.started_at'),json_extract(snapshot,'$.created_at'))))
      WHERE owner=? AND status IN ('queued','running')`)
    const at = Date.now()
    immediate(this.db, () => {
      for (const owner of owners) interrupt.run(at, at, owner)
      this.worktrees.recover(owners)
    })
  }
  save(task: Task, effectiveCwd?: string) {
    const safe = safeTask(task)
    if (safe.prompt) safe.prompt = promptPreview(safe.prompt)
    const snapshot = JSON.stringify(safe)
    // A stored prompt contributes one property and its separating comma.
    const promptBytes =
      safe.prompt === undefined
        ? 0
        : Buffer.byteLength('"prompt":' + JSON.stringify(safe.prompt) + ',')
    // Keep status reads bounded even when a batch references many multi-MiB replies.
    const preview =
      Buffer.byteLength(snapshot) - promptBytes > statusBudget
        ? JSON.stringify({
            ...safe,
            truncated: true,
            reply: safe.reply && replyPreview(safe.reply),
            activity: safe.activity?.slice(-8),
            error: safe.error && cut(safe.error, 1024)
          })
        : null
    const target =
      task.mode === 'write' ? (effectiveCwd ?? task.worktree?.worktree_path ?? task.cwd) : null
    const active = task.status === 'queued' || task.status === 'running'
    immediate(this.db, () => {
      if (active && target) {
        const reason = this.worktrees.writeBlockReason(target, task.task_id)
        if (reason) throw new DomainError(reason)
        if (this.worktrees.writerConflict(target, task.task_id) && task.status === 'running')
          throw new DomainError('重叠目录已有运行中的写任务。')
      }
      const result = this.db
        .prepare(`INSERT INTO tasks(id,owner,status,snapshot,preview,effective_cwd)
        VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        status=excluded.status,snapshot=excluded.snapshot,preview=excluded.preview
        WHERE tasks.owner=excluded.owner AND tasks.status IN ('queued','running')`)
        .run(task.task_id, this.owner, task.status, snapshot, preview, target)
      if (!result.changes) throw new Error('任务归属或终态已变更。')
      if (!active && safe.worktree)
        this.worktrees.finish(task.task_id, safe.worktree, Boolean(task.cleanup_incomplete))
    })
  }
  markWriteRisk(taskId: string, warning = '进程树清理未确认，请人工核实。') {
    // Idle eviction can happen long after the originating task was committed.
    immediate(this.db, () => {
      const result = this.db
        .prepare(`UPDATE tasks SET
        snapshot=json_set(snapshot,'$.cleanup_incomplete',json('true'),'$.warning',?),
        preview=json_set(preview,'$.cleanup_incomplete',json('true'),'$.warning',?)
        WHERE owner=? AND id=? AND effective_cwd IS NOT NULL`)
        .run(warning, warning, this.owner, taskId)
      if (result.changes)
        this.db
          .prepare(`UPDATE worktrees SET
        summary_json=json_set(summary_json,'$.cleanup_incomplete',json('true')),updated_at=?
        WHERE task_id=? AND status!='removed'`)
          .run(Date.now(), taskId)
    })
  }
  monitorCounts(excludeLocal: string[] = []) {
    this.reconcileForRead()
    return this.db
      .prepare(`SELECT count(*) FILTER (WHERE status='running') AS running,
      count(*) FILTER (WHERE status='queued') AS queued,
      (SELECT count(*) FROM sessions WHERE snapshot!='null') AS sessions
      FROM tasks WHERE status IN ('queued','running')
        AND NOT (owner=? AND id IN (SELECT value FROM json_each(?)))`)
      .get(this.owner, JSON.stringify(excludeLocal))!
  }
  statuses(ids?: string[], limit = 20) {
    const filter = ids?.length ? 'WHERE id IN (SELECT value FROM json_each(?))' : ''
    return this.db
      .prepare('SELECT id,status,owner FROM tasks ' + filter + ' ORDER BY rowid DESC LIMIT ?')
      .all(...(ids?.length ? [JSON.stringify(ids)] : []), limit)
      .map((row) => ({ id: String(row.id), status: String(row.status), owner: String(row.owner) }))
  }
  task(id: string, brief = false) {
    const query = brief
      ? 'SELECT coalesce(preview,snapshot) AS snapshot FROM tasks WHERE id=?'
      : 'SELECT snapshot FROM tasks WHERE id=?'
    const row = this.db.prepare(query).get(id)
    if (!row) return
    const task: Task = JSON.parse(String(row.snapshot))
    if (task.worktree) {
      const record = this.worktrees.get(task.worktree.worktree_id)
      if (record?.task_id === id) {
        task.worktree = record.summary
        if (record.unsafe) task.cleanup_incomplete = true
      }
    }
    return safeTask(task)
  }
  tasks(ids?: string[], limit = 20): Task[] {
    return this.statuses(ids, limit).map(({ id }) => this.task(id)!)
  }
  get pendingReleaseCount() {
    return this.pendingReleases.size
  }
  get hasPendingReleases() {
    return this.pendingReleases.size > 0
  }
  flushLeases() {
    const deadline = Date.now() + 100
    for (const [lease, next] of [...this.pendingReleases]) {
      try {
        // A false CAS result means the generation was reset or already released.
        this.release(lease, next)
        this.pendingReleases.delete(lease)
      } catch {
        this.pendingReleases.delete(lease)
        this.pendingReleases.set(lease, next)
      }
      if (Date.now() >= deadline) break
    }
  }
  finishLease(lease: Lease, next?: Session | null) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.release(lease, next)
        return true
      } catch {}
    }
    this.pendingReleases.set(lease, next)
    return false
  }
  acquire(key: Required<SessionFilter>) {
    this.flushLeases()
    if (this.pendingReleases.size >= 64) throw new Error('会话租约待释放数量已达上限。')
    return acquire(this.db, this.owner, key)
  }
  ownsLease(lease: Lease) {
    const { key, owner, version } = lease
    return Boolean(
      this.db
        .prepare(
          'SELECT 1 FROM sessions WHERE session_key=? AND harness=? AND cwd=? AND leaseOwner=? AND version=?'
        )
        .get(key.session_key, key.harness, key.cwd, owner, version)
    )
  }
  release(lease: Lease, next?: Session | null) {
    return release(this.db, lease, next)
  }
  bind(session: Session) {
    const { session_key, harness, cwd } = session
    this.finishLease(this.acquire({ session_key, harness, cwd }), session)
  }
  sessions(filter: SessionFilter = {}, limit = -1): Session[] {
    this.flushLeases()
    const { where, values } = matching(filter)
    return this.db
      .prepare(
        'SELECT snapshot FROM sessions ' +
          where +
          " AND snapshot!='null' ORDER BY rowid DESC LIMIT ?"
      )
      .all(...values, limit)
      .map((row) => JSON.parse(String(row.snapshot)))
  }
  reset(filter: SessionFilter) {
    this.flushLeases()
    const { where, values } = matching(filter)
    return Number(
      this.db
        .prepare(
          "UPDATE sessions SET snapshot='null',version=version+1,leaseOwner=NULL " +
            where +
            " AND (snapshot!='null' OR leaseOwner IS NOT NULL)"
        )
        .run(...values).changes
    )
  }
  close({ flushLeases = true } = {}) {
    if (flushLeases) this.flushLeases()
    if (this.pendingReleases.size)
      console.error('关闭时仍有未释放的会话租约', this.pendingReleases.size)
    this.db.close()
    retireOwner(this.owner)
  }
}
