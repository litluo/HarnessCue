import { lstatSync } from 'node:fs'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { containsPath, DomainError } from '../adapters/utils.ts'
import type { ManagedWorktree, WorktreeSummary } from '../contracts/tools.ts'
import { inactive } from './owner.ts'

export function immediate<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

const overlaps = (a: string, b: string) => containsPath(a, b) || containsPath(b, a)
type State = WorktreeSummary['status'] | 'creating' | 'removing'
export type TreeRecord = {
  // Only carried by the in-memory preview, never persisted.
  confirmToken?: string
  summary: WorktreeSummary
  task_id: string
  owner: string
  state: State
  identity?: string
  unsafe: boolean
  busy: boolean
}
type Row = Record<string, SQLOutputValue>
const select = `SELECT w.*,w.rowid AS cursor_id,t.status AS task_status,json_extract(t.snapshot,'$.cleanup_incomplete') AS risk
  FROM worktrees w LEFT JOIN tasks t ON t.id=w.task_id`

function decode(row: Row): TreeRecord {
  const state = String(row.status) as State
  const { identity, cleanup_incomplete, ...data } = JSON.parse(String(row.summary_json))
  const summary: WorktreeSummary = {
    ...data,
    worktree_id: String(row.worktree_id),
    repo_root: String(row.repo_root),
    worktree_path: String(row.worktree_path),
    base_commit: String(row.base_commit),
    status: state === 'creating' || state === 'removing' ? 'active' : state
  }
  return {
    summary,
    state,
    identity,
    owner: String(row.owner),
    task_id: String(row.task_id),
    unsafe: Boolean(cleanup_incomplete || row.risk),
    busy: !row.task_status || row.task_status === 'queued' || row.task_status === 'running'
  }
}

export function managed(row: TreeRecord): ManagedWorktree {
  return { ...row.summary, task_id: row.task_id, cleanup_incomplete: row.unsafe }
}

export class Worktrees {
  private db: DatabaseSync
  private owner: string
  private pendingRemovals = new Map<string, { taskId: string; cleanedAt: number }>()
  private reconcile: () => void
  constructor(db: DatabaseSync, owner: string, reconcile: () => void) {
    this.reconcile = reconcile
    this.db = db
    this.owner = owner
    db.exec(`CREATE TABLE IF NOT EXISTS worktrees(
      worktree_id TEXT PRIMARY KEY, task_id TEXT UNIQUE NOT NULL, owner TEXT NOT NULL,
      repo_root TEXT NOT NULL, worktree_path TEXT NOT NULL, base_commit TEXT NOT NULL,
      status TEXT NOT NULL, summary_json TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS worktrees_status_created ON worktrees(status,created_at);
    CREATE INDEX IF NOT EXISTS worktrees_history ON worktrees(created_at) WHERE status!='removed';
    CREATE INDEX IF NOT EXISTS worktrees_risk ON worktrees(worktree_path)
      WHERE json_extract(summary_json,'$.cleanup_incomplete')=1;
    `)
  }
  register(taskId: string, tree: WorktreeSummary) {
    const now = Date.now()
    this.db
      .prepare("INSERT INTO worktrees VALUES(?,?,?,?,?,?,'creating',?,?,?)")
      .run(
        tree.worktree_id,
        taskId,
        this.owner,
        tree.repo_root,
        tree.worktree_path,
        tree.base_commit,
        JSON.stringify(tree),
        now,
        now
      )
  }
  get(id: string) {
    const row = this.db.prepare(select + ' WHERE w.worktree_id=?').get(id)
    return row ? decode(row) : undefined
  }
  list(repo?: string, limit = 100) {
    return this.db
      .prepare(
        select +
          ` WHERE w.status!='removed' AND (? IS NULL OR w.repo_root=?)
      ORDER BY w.created_at DESC,w.rowid DESC LIMIT ?`
      )
      .all(repo ?? null, repo ?? null, limit)
      .map(decode)
  }
  *batches(repo?: string) {
    // Keyset pagination: removing rows never shifts the next page. No cursor survives an await.
    const max = this.db.prepare('SELECT max(rowid) AS id FROM worktrees').get()!.id
    if (max === null) return
    const query = this.db.prepare(
      select +
        ` WHERE w.status!='removed' AND (? IS NULL OR w.repo_root=?)
      AND w.rowid<=? AND (w.created_at,w.rowid)<(?,?)
      ORDER BY w.created_at DESC,w.rowid DESC LIMIT 32`
    )
    let time = Number.MAX_SAFE_INTEGER,
      id = Number.MAX_SAFE_INTEGER
    for (;;) {
      const rows = query.all(repo ?? null, repo ?? null, max, time, id)
      if (!rows.length) return
      const last = rows.at(-1)!
      time = Number(last.created_at)
      id = Number(last.cursor_id)
      yield rows.map(decode)
      if (rows.length < 32) return
    }
  }
  writeBlockReason(cwd: string, taskId?: string) {
    const paths = this.db.prepare(`
      SELECT worktree_path AS path,task_id,status AS cause FROM worktrees
        WHERE status='removing' OR (status='creating' AND NOT (task_id=? AND owner=?))
      UNION ALL SELECT worktree_path,task_id,'unsafe' FROM worktrees WHERE json_extract(summary_json,'$.cleanup_incomplete')=1
      UNION ALL SELECT coalesce(w.worktree_path,t.effective_cwd),t.id,'unsafe'
        FROM tasks t LEFT JOIN worktrees w ON w.task_id=t.id
        WHERE t.effective_cwd IS NOT NULL AND json_extract(t.snapshot,'$.cleanup_incomplete')=1`)
    for (const row of paths.iterate(taskId ?? '', this.owner)) {
      if (!overlaps(cwd, String(row.path))) continue
      if (row.cause === 'creating') return '工作树正在创建或预检，拒绝其他任务向重叠目录写入。'
      return row.cause === 'removing'
        ? '工作树正在清理，拒绝向重叠目录写入。'
        : '任务 ' + row.task_id + ' 未确认进程树清理完成，已阻止重叠目录写入，请人工核实残余进程。'
    }
  }
  writerConflict(cwd: string, taskId?: string) {
    const rows = this.db.prepare(
      "SELECT id,owner,effective_cwd FROM tasks WHERE status='running' AND effective_cwd IS NOT NULL"
    )
    let local = false
    for (const row of rows.all()) {
      if (row.id === taskId || !overlaps(cwd, String(row.effective_cwd))) continue
      if (row.owner !== this.owner && !this.db.isTransaction && inactive(String(row.owner))) {
        this.reconcile()
        const reason = this.writeBlockReason(cwd, taskId)
        if (reason) throw new DomainError(reason)
        continue
      }
      if (row.owner !== this.owner)
        throw new DomainError(
          '其他宿主正在写入重叠目录，请等待完成或改用 isolation: worktree 并行。'
        )
      local = true
    }
    return local
  }
  recordIdentity(row: TreeRecord, identity: string) {
    const result = this.db
      .prepare(`UPDATE worktrees SET summary_json=json_set(summary_json,'$.identity',?),updated_at=?
      WHERE worktree_id=? AND task_id=? AND owner=? AND status='creating'`)
      .run(identity, Date.now(), row.summary.worktree_id, row.task_id, this.owner)
    if (!result.changes) throw new DomainError('工作树创建登记已变更。')
    row.identity = identity
  }
  pendingRemovalSummaries() {
    return Array.from(this.pendingRemovals, ([worktree_id, { taskId, cleanedAt }]) => ({
      kind: 'removal',
      worktree_id,
      task_id: taskId,
      cleaned_at: cleanedAt
    }))
  }
  get hasPendingRemovals() {
    return this.pendingRemovals.size > 0
  }
  // Git has already finished. Retry only the owner-checked removing -> removed update.
  confirmRemoval(row: TreeRecord, summary: WorktreeSummary & { cleaned_at: number }) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        this.update(row, summary)
        return true
      } catch {}
    }
    this.pendingRemovals.set(summary.worktree_id, {
      taskId: row.task_id,
      cleanedAt: summary.cleaned_at
    })
    row.summary = summary
    console.error('Git 已移除工作树，SQLite 登记待补写。', summary.worktree_id)
    return false
  }
  flushRemovals() {
    const deadline = Date.now() + 100
    for (const [id, pending] of [...this.pendingRemovals]) {
      this.pendingRemovals.delete(id)
      try {
        const current = this.get(id)
        if (
          current?.state === 'removing' &&
          current.owner === this.owner &&
          current.task_id === pending.taskId
        )
          this.update(current, {
            ...current.summary,
            status: 'removed',
            cleaned_at: pending.cleanedAt,
            error: undefined
          })
      } catch {
        this.pendingRemovals.set(id, pending)
      }
      if (Date.now() >= deadline) break
    }
  }
  update(
    row: TreeRecord,
    summary: WorktreeSummary,
    unsafe = row.unsafe,
    identity = row.identity,
    recovering = false
  ) {
    const result = this.db
      .prepare(`UPDATE worktrees SET status=?,summary_json=?,updated_at=?
      WHERE worktree_id=? AND task_id=? AND owner=? AND status=?`)
      .run(
        summary.status,
        JSON.stringify({ ...summary, identity, cleanup_incomplete: unsafe }),
        Date.now(),
        row.summary.worktree_id,
        row.task_id,
        row.owner,
        row.state
      )
    if (!result.changes) {
      if (recovering) return // Another host already reconciled this generation.
      throw new DomainError('工作树登记已变更，请刷新后重试。')
    }
    Object.assign(row, { summary, state: summary.status, unsafe, identity })
  }
  claim(row: TreeRecord, preparationFailed = false, preview = false) {
    const claimed = immediate(this.db, () => {
      const current = this.get(row.summary.worktree_id)
      if (
        !current ||
        current.owner !== row.owner ||
        current.state !== row.state ||
        current.unsafe ||
        (preparationFailed
          ? !['creating', 'active'].includes(current.state) || current.owner !== this.owner
          : !['retained', 'failed'].includes(current.state) || current.busy)
      )
        throw new DomainError('工作树仍在使用或清理状态未确认，拒绝移除。')
      if (!current.identity || current.identity !== row.identity)
        throw new DomainError('缺少可验证的工作树目录身份，拒绝移除。')
      const path = current.summary.worktree_path
      // Automatic cleanup must preserve other writers' results, even after they finish.
      const writers = this.db.prepare(
        'SELECT id,effective_cwd FROM tasks WHERE effective_cwd IS NOT NULL' +
          (preparationFailed ? '' : " AND status IN ('queued','running')")
      )
      for (const writer of writers.iterate()) {
        if (preparationFailed && writer.id === current.task_id) continue
        if (!overlaps(path, String(writer.effective_cwd))) continue
        if (preparationFailed) return false
        throw new DomainError('工作树与活跃写任务目录重叠，拒绝移除。')
      }
      const blocked = this.writeBlockReason(path, preparationFailed ? current.task_id : undefined)
      if (blocked) throw new DomainError(blocked)
      if (preview) return true
      this.db
        .prepare("UPDATE worktrees SET status='removing',owner=?,updated_at=? WHERE worktree_id=?")
        .run(this.owner, Date.now(), current.summary.worktree_id)
      Object.assign(row, current)
      return true
    })
    if (preview || !claimed) return claimed
    row.owner = this.owner
    row.state = 'removing'
    return true
  }
  restoreClaim(row: TreeRecord, prior: TreeRecord) {
    const result = this.db
      .prepare(
        "UPDATE worktrees SET status=?,owner=?,updated_at=? WHERE worktree_id=? AND owner=? AND status='removing'"
      )
      .run(prior.state, prior.owner, Date.now(), row.summary.worktree_id, this.owner)
    if (!result.changes) throw new DomainError('工作树登记已变更，请刷新后重试。')
    Object.assign(row, prior)
  }
  // Called inside the task's terminal transaction. Always reload the registered identity
  // so a rolled back attempt can be retried without reusing a mutated in-memory record.
  finish(taskId: string, tree: WorktreeSummary, unsafe: boolean) {
    const row = this.get(tree.worktree_id)
    if (
      !row ||
      row.task_id !== taskId ||
      row.owner !== this.owner ||
      !['active', 'creating', 'removing'].includes(row.state)
    )
      throw new DomainError('工作树归属或状态已变更。')
    this.update(
      row,
      { ...tree, repo_root: row.summary.repo_root, worktree_path: row.summary.worktree_path },
      unsafe || row.unsafe
    )
  }
  recover(owners: string[]) {
    const rows = this.db
      .prepare(
        select +
          ` WHERE w.status IN ('creating','active','removing')
      AND w.owner IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(owners))
    for (const raw of rows) {
      const row = decode(raw)
      const task = this.db.prepare('SELECT snapshot FROM tasks WHERE id=?').get(row.task_id)
      const prior: WorktreeSummary | undefined = task && JSON.parse(String(task.snapshot)).worktree
      const saved =
        prior?.worktree_id === row.summary.worktree_id && prior.status !== 'active'
          ? prior
          : undefined
      const summary = {
        ...row.summary,
        ...saved,
        repo_root: row.summary.repo_root,
        worktree_path: row.summary.worktree_path
      }
      let exists = false
      try {
        exists = Boolean(lstatSync(summary.worktree_path, { throwIfNoEntry: false }))
      } catch {}
      summary.status = exists ? 'retained' : 'failed'
      if (!saved && !summary.changed_files_total) summary.diff_truncated = true
      summary.error = '原宿主异常退出，无法确认进程与目录状态，请人工核实。'
      this.update(row, summary, true, row.identity, true)
    }
  }
}
