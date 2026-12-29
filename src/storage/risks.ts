import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { sanitizeActivityText } from '../adapters/redaction.ts'
import { databasePath } from './index.ts'
import { inactive } from './owner.ts'
import { immediate } from './worktrees.ts'

// Maintenance never constructs Storage: even opening a preview must not run migrations or recovery.
function inspect(db: DatabaseSync, id: string | undefined, confirm: boolean) {
  const rows = db
    .prepare(`SELECT t.id,t.owner,t.status,coalesce(w.worktree_path,t.effective_cwd) AS path,
    json_extract(t.snapshot,'$.cleanup_incomplete') AS task_risk,
    coalesce(json_extract(t.snapshot,'$.finished_at'),json_extract(t.snapshot,'$.started_at'),
      json_extract(t.snapshot,'$.created_at')) AS updated,
    w.worktree_id,w.status AS tree_status,w.owner AS tree_owner,w.updated_at AS tree_updated,
    json_extract(w.summary_json,'$.cleanup_incomplete') AS tree_risk
    FROM tasks t FULL OUTER JOIN worktrees w ON w.task_id=t.id
    WHERE (t.effective_cwd IS NOT NULL OR w.worktree_id IS NOT NULL)
      AND (json_extract(t.snapshot,'$.cleanup_incomplete')=1 OR json_extract(w.summary_json,'$.cleanup_incomplete')=1)
      AND (? IS NULL OR t.id=? OR w.worktree_id=?)`)
    .all(id ?? null, id ?? null, id ?? null)
  const records = []
  let unlocked = 0
  for (const row of rows) {
    // A task and its worktree protect the same directory. Check both owners before clearing either flag.
    const terminal =
      ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(String(row.status)) &&
      (!row.worktree_id || ['failed', 'retained', 'removed'].includes(String(row.tree_status)))
    const active =
      !inactive(String(row.owner)) || (row.tree_owner && !inactive(String(row.tree_owner)))
    const refused = !terminal
      ? '任务或工作树未结束'
      : active
        ? '宿主仍活跃或无法确认已退出'
        : undefined
    for (const tree of [false, true]) {
      if (!(tree ? row.tree_risk : row.task_risk)) continue
      const owner = String(tree ? row.tree_owner : row.owner)
      records.push({
        kind: tree ? 'worktree' : 'task',
        id: tree ? row.worktree_id : row.id,
        directory: sanitizeActivityText(String(row.path)),
        owner,
        pid: Number(owner.split(':')[0]),
        status: tree ? row.tree_status : row.status,
        updated_at: tree ? row.tree_updated : row.updated,
        refused
      })
      if (!confirm || refused) continue
      const result = tree
        ? db
            .prepare(`UPDATE worktrees SET summary_json=json_remove(summary_json,'$.cleanup_incomplete'),
        updated_at=? WHERE worktree_id=?`)
            .run(Date.now(), row.worktree_id)
        : db
            .prepare(`UPDATE tasks SET snapshot=json_remove(snapshot,'$.cleanup_incomplete'),
          preview=json_remove(preview,'$.cleanup_incomplete') WHERE id=?`)
            .run(row.id)
      unlocked += Number(result.changes)
    }
  }
  return { records, unlocked }
}

export function maintainRisks(args: string[]) {
  const [command, ...params] = args
  const list = command === '--risks',
    single = command === '--unlock'
  const id = single ? params.shift() : undefined
  const flag = list ? '--json' : '--confirm'
  if (
    (single && (!id || id.startsWith('--'))) ||
    params.length > 1 ||
    (params.length && params[0] !== flag)
  )
    throw new Error('维护参数无效，请查看 --help。')
  const confirm = !list && params[0] === '--confirm'
  const path = databasePath()
  const db = existsSync(path) ? new DatabaseSync(path, { readOnly: !confirm }) : undefined
  try {
    db?.exec('PRAGMA busy_timeout=5000')
    const { records, unlocked } = !db
      ? { records: [], unlocked: 0 }
      : confirm
        ? immediate(db, () => inspect(db, id, true))
        : inspect(db, id, false)
    if (list && params.length) return JSON.stringify(records)
    const lines = records.map((row) => JSON.stringify(row))
    if (!records.length) lines.push('未找到匹配的风险记录。')
    if (!list)
      lines.push(
        confirm
          ? '已解除 ' + unlocked + ' 条风险记录。'
          : '仅预览。请人工确认残余进程已退出，再追加 --confirm 解除风险锁。'
      )
    return lines.join('\n')
  } finally {
    db?.close()
  }
}
