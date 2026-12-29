import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import { containsPath, DomainError } from '../adapters/utils.ts'
import { sanitizeActivityText } from '../adapters/redaction.ts'
import type { Task, WorktreeSummary } from '../contracts/tools.ts'
import type { TreeRecord, Worktrees } from '../storage/worktrees.ts'
import { git, GitStopped, revParse } from './worktree-git.ts'

const unsafe = () => new DomainError('工作树路径、目录身份或 Git 登记不匹配，已拒绝操作。')
const same = (a: string, b: string) => relative(a, b) === ''
const overlap = (a: string, b: string) => containsPath(a, b) || containsPath(b, a)
const plainDirectory = (path: string) => {
  for (let current = path; ; current = dirname(current)) {
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (
      info &&
      (!info.isDirectory() || info.isSymbolicLink() || !same(current, realpathSync.native(current)))
    )
      throw unsafe()
    if (current === dirname(current)) break
  }
}
function controlledRoot(repo: string) {
  const configured = process.env.HARNESSCUE_WORKTREE_ROOT
  if (
    configured !== undefined &&
    (!configured.trim() ||
      !isAbsolute(configured) ||
      (process.platform === 'win32' && parse(configured).root.length < 2))
  )
    throw new DomainError('HARNESSCUE_WORKTREE_ROOT 必须是非空绝对路径。')
  const root =
    configured === undefined
      ? join(realpathSync.native(tmpdir()), 'harnesscue-worktrees')
      : resolve(configured)
  if (root === parse(root).root || overlap(root, repo))
    throw new DomainError('工作树根目录不能是系统根目录，且必须与仓库互不包含。')
  plainDirectory(root)
  return root
}

function repository(repo: string, root: string, knownTop?: string) {
  plainDirectory(repo)
  const top = knownTop ?? realpathSync.native(revParse(repo, '--show-toplevel'))
  if (!same(top, repo) || overlap(top, root)) throw unsafe()
  const common = resolve(revParse(repo, '--path-format=absolute', '--git-common-dir'))
  plainDirectory(join(common, 'worktrees'))
  if (overlap(root, common) || (basename(common) === '.git' && overlap(root, dirname(common))))
    throw unsafe()
  return common
}

export type WorktreePlan = { summary: WorktreeSummary; subpath: string; common: string }
export function planWorktree(cwd: string): WorktreePlan {
  const repo = realpathSync.native(revParse(cwd, '--show-toplevel'))
  if (!containsPath(repo, cwd)) throw unsafe()
  const root = controlledRoot(repo)
  const common = repository(repo, root, repo)
  const base_commit = revParse(repo, '--verify', 'HEAD')
  if (
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base_commit) ||
    revParse(repo, '--verify', base_commit + '^{commit}') !== base_commit
  )
    throw new DomainError('仓库没有有效的 HEAD。')
  const worktree_id = 'wt-' + randomUUID()
  return {
    common,
    subpath: relative(repo, cwd),
    summary: {
      worktree_id,
      repo_root: repo,
      worktree_path: join(root, worktree_id),
      base_commit,
      status: 'active',
      changed_files: [],
      changed_files_total: 0,
      diff_stat: ''
    }
  }
}

function checkLocation(tree: WorktreeSummary) {
  const root = controlledRoot(tree.repo_root)
  if (
    !/^wt-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(tree.worktree_id) ||
    tree.worktree_path !== join(root, tree.worktree_id)
  )
    throw unsafe()
  plainDirectory(tree.worktree_path)
  return root
}
function identity(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!info) return
  if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe()
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}
function pointer(file: string, prefix = '') {
  const info = lstatSync(file)
  if (!info.isFile() || info.size > 65536) throw unsafe()
  const value = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
  if (!value.startsWith(prefix)) throw unsafe()
  return resolve(dirname(file), value.slice(prefix.length))
}

// Verify both directions. A directory with a matching basename alone is never ours to delete.
function verify(row: TreeRecord, common: string) {
  const tree = row.summary
  checkLocation(tree)
  const actual = identity(tree.worktree_path)
  if (!actual || (row.identity && actual !== row.identity)) throw unsafe()
  const admin = join(common, 'worktrees', tree.worktree_id)
  const gitFile = join(tree.worktree_path, '.git')
  plainDirectory(admin)
  if (
    !same(pointer(gitFile, 'gitdir: '), admin) ||
    !same(pointer(join(admin, 'gitdir')), gitFile) ||
    !same(pointer(join(admin, 'commondir')), common)
  )
    throw unsafe()
  return actual
}

export async function createWorktree(
  store: Worktrees,
  row: TreeRecord,
  plan: WorktreePlan,
  signal?: AbortSignal
) {
  const tree = row.summary
  const root = checkLocation(tree)
  if (!same(repository(tree.repo_root, root), plan.common) || identity(tree.worktree_path))
    throw unsafe()
  mkdirSync(root, { recursive: true, mode: 0o700 })
  checkLocation(tree)
  await git(
    tree.repo_root,
    ['worktree', 'add', '--detach', '--', tree.worktree_path, tree.base_commit],
    0,
    { signal }
  )
  store.recordIdentity(row, verify(row, plan.common))
  return executionDirectory(row, plan)
}

export function executionDirectory(row: TreeRecord, plan: WorktreePlan) {
  const tree = row.summary
  verify(row, plan.common)
  const cwd = join(tree.worktree_path, plan.subpath)
  plainDirectory(cwd)
  if (!containsPath(tree.worktree_path, cwd) || !identity(cwd))
    throw new DomainError('调用目录在基线 HEAD 中不存在。')
  return cwd
}

export function changedPaths(output: string) {
  const fields = output.split('\0'),
    files: string[] = []
  let total = 0,
    bytes = 0
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]
    if (!field) continue
    const name = sanitizeActivityText(field.slice(3))
    if (/[RC]/.test(field.slice(0, 2))) i++ // -z lists the destination first.
    total++
    bytes += Buffer.byteLength(name)
    if (files.length < 200 && bytes <= 32768) files.push(name)
  }
  return { changed_files: files, changed_files_total: total }
}

// --numstat -z emits two full paths after an empty name for renames and copies.
// Never publish a partial path: Git's abbreviated --stat can hide the credential prefix.
export function numstat(output: string, truncated = false) {
  const fields = output.split('\0')
  if (fields.pop()) truncated = true
  let diff_stat = '',
    bytes = 0
  for (let i = 0; i < fields.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i])
    if (!match || (!match[3] && i + 2 >= fields.length)) {
      truncated = true
      break
    }
    const name = match[3]
      ? sanitizeActivityText(match[3])
      : sanitizeActivityText(fields[++i]) + ' → ' + sanitizeActivityText(fields[++i])
    const line =
      (match[1] === '-' ? 'binary' : '+' + match[1] + ' -' + match[2]) + '\t' + name + '\n'
    bytes += Buffer.byteLength(line)
    if (bytes > 16384) {
      truncated = true
      break
    }
    diff_stat += line
  }
  return { diff_stat, diff_truncated: truncated }
}

export function committedDiff(
  head_commit: string,
  commits_ahead: number,
  files: { text: string; truncated: boolean }
) {
  const progress = { head_commit, commits_ahead }
  if (files.truncated)
    return { ...progress, base_diff_files_total: undefined, diff_truncated: true }
  let base_diff_files_total = 0
  for (const char of files.text) if (char === '\0') base_diff_files_total++
  return { ...progress, base_diff_files_total }
}
async function summarize(row: TreeRecord, common: string, signal?: AbortSignal) {
  verify(row, common)
  const path = row.summary.worktree_path
  const status = await git(
    path,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    16 * 1024 * 1024,
    { signal }
  )
  if (status.truncated) throw new DomainError('工作树状态超过 16 MiB，无法完整统计。')
  const changes = changedPaths(status.text)
  verify(row, common)
  const diff = await git(
    path,
    ['diff', '--numstat', '-z', '--no-ext-diff', '--no-textconv', 'HEAD', '--'],
    16 * 1024 * 1024,
    { signal }
  )
  const stats = numstat(diff.text, diff.truncated)
  const base = row.summary.base_commit
  const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
  verify(row, common)
  const head = await git(path, ['rev-parse', '--verify', 'HEAD'], 128, { signal })
  const head_commit = head.text.trim()
  if (head.truncated || !sha.test(head_commit) || !sha.test(base)) throw unsafe()
  const summary = {
    ...changes,
    ...stats,
    diff_truncated:
      stats.diff_truncated || changes.changed_files_total > changes.changed_files.length
  }
  if (head_commit === base)
    return { ...summary, head_commit, commits_ahead: 0, base_diff_files_total: 0 }

  const range = base + '..' + head_commit
  verify(row, common)
  const count = await git(path, ['rev-list', '--count', range, '--'], 64, { signal })
  const commits_ahead = Number(count.text.trim())
  if (count.truncated || !Number.isSafeInteger(commits_ahead)) throw unsafe()
  verify(row, common)
  const files = await git(
    path,
    ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', range, '--'],
    16 * 1024 * 1024,
    { signal }
  )
  return { ...summary, ...committedDiff(head_commit, commits_ahead, files) }
}

async function registration(tree: WorktreeSummary, signal?: AbortSignal) {
  const result = await git(
    tree.repo_root,
    ['worktree', 'list', '--porcelain', '-z'],
    4 * 1024 * 1024,
    { signal }
  )
  if (result.truncated) throw unsafe()
  const entries = result.text
    .split('\0\0')
    .map((entry) => entry.split('\0'))
    .filter(([line]) => line.startsWith('worktree ') && same(line.slice(9), tree.worktree_path))
  if (entries.length > 1) throw unsafe()
  return entries[0]
}

// The per-worktree index can outlive its checkout. Never inspect the main index instead.
async function needsConfirmation(
  tree: WorktreeSummary,
  admin: string,
  entry: string[],
  present: boolean,
  signal?: AbortSignal,
  hidden?: string[]
) {
  const moved = !entry.includes('HEAD ' + tree.base_commit)
  if (moved && (!present || !hidden)) return true
  try {
    if (!lstatSync(join(admin, 'index'), { throwIfNoEntry: false })?.isFile()) return true
    if (!present) {
      const staged = await git(
        tree.repo_root,
        [
          '--git-dir=' + admin,
          'diff-index',
          '--cached',
          '--name-only',
          '-z',
          '--ignore-submodules=none',
          tree.base_commit,
          '--'
        ],
        1,
        { signal }
      )
      return !!staged.text || staged.truncated
    }
    // Stream flags without retaining clean paths, including on Windows file fallback.
    const decoder = new TextDecoder()
    let carry = '',
      flagged = false
    const files = await git(tree.worktree_path, ['ls-files', '-v', '-z'], 128 * 1024 * 1024, {
      signal,
      onChunk(chunk) {
        const records = (carry + decoder.decode(chunk, { stream: true })).split('\0')
        carry = records.pop()!
        for (const line of records)
          if (/^[a-zS] /.test(line)) {
            flagged = true
            hidden?.push(line.slice(2))
          }
      }
    })
    if (files.truncated || carry) throw new DomainError('无法完整核实隐藏索引标志，请人工检查。')
    if (moved || flagged) return true
    const status = await git(
      tree.worktree_path,
      ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching'],
      1,
      { signal }
    )
    return (
      !!status.text ||
      status.truncated ||
      revParse(tree.worktree_path, '--verify', 'HEAD') !== tree.base_commit
    )
  } catch (error) {
    if (error instanceof GitStopped || signal?.aborted || hidden) throw error
    return true
  }
}

class ChangedSincePreview extends DomainError {
  constructor() {
    super('工作树状态已变化，已拒绝清理，请重新预检并确认。')
  }
}
function metadata(path: string) {
  const s = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return s ? [s.dev, s.ino, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':') : 'missing'
}
function checkpoint(tree: WorktreeSummary, admin: string) {
  return [
    metadata(join(admin, 'index')),
    metadata(join(admin, 'HEAD')),
    metadata(tree.worktree_path)
  ].join('|')
}

// Hash only porcelain records and metadata for affected paths, including ignored files.
async function confirmationState(
  tree: WorktreeSummary,
  admin: string,
  entry: string[],
  present: boolean,
  hidden: string[],
  signal?: AbortSignal
) {
  const stamp = checkpoint(tree, admin)
  const head_commit = entry.find((s) => /^HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s))?.slice(5)
  const hash = createHash('sha256').update(JSON.stringify([tree.worktree_id, head_commit, stamp]))
  let state_unverified: string | undefined
  if (!present) state_unverified = '工作树目录缺失，文件状态未核实'
  else {
    if (!lstatSync(join(admin, 'index'), { throwIfNoEntry: false })?.isFile())
      state_unverified = '索引状态未核实'
    else if (hidden.length) state_unverified = '存在隐藏索引标志，文件状态未核实'
    const status = await git(
      tree.worktree_path,
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=traditional'],
      16 * 1024 * 1024,
      { signal }
    )
    if (status.truncated) throw new DomainError('工作树状态超过 16 MiB，无法安全生成确认令牌。')
    hash.update(status.text)
    const fields = status.text.split('\0')
    const paths = new Set(hidden)
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]
      if (!field) continue
      paths.add(field.slice(3))
      if (/[RC]/.test(field.slice(0, 2))) i++
    }
    const checked = new Set([tree.worktree_path])
    for (const name of paths) {
      signal?.throwIfAborted()
      const path = join(tree.worktree_path, name)
      if (!containsPath(tree.worktree_path, path)) throw unsafe()
      const parent = dirname(path)
      if (!checked.has(parent)) {
        plainDirectory(parent)
        checked.add(parent)
      }
      hash.update(JSON.stringify([name, metadata(path)]))
    }
  }
  return { stamp, token: hash.digest('hex'), head_commit, state_unverified }
}

type Cleanup = {
  confirm_token?: string
  refreshSummary?: boolean
  dry_run?: boolean
  force?: boolean
}
async function discard(
  row: TreeRecord,
  signal?: AbortSignal,
  { dry_run, force, refreshSummary, confirm_token }: Cleanup = {}
): Promise<'dirty' | void> {
  const tree = row.summary
  if (!row.identity) throw new DomainError('缺少原目录身份，无法安全清理。')
  const root = checkLocation(tree)
  const common = repository(tree.repo_root, root)
  const entry = await registration(tree, signal)
  checkLocation(tree)
  const admin = join(common, 'worktrees', tree.worktree_id)
  plainDirectory(admin)
  if (!entry) {
    if (confirm_token) throw new ChangedSincePreview()
    if (!identity(tree.worktree_path) && !lstatSync(admin, { throwIfNoEntry: false })) return
    throw new DomainError('工作树登记已移动或缺失，无法确认清理。')
  }
  if (entry.some((field) => /^locked(?: |$)/.test(field)))
    throw new DomainError('Git 工作树已锁定，拒绝移除。')
  if (
    !same(pointer(join(admin, 'gitdir')), join(tree.worktree_path, '.git')) ||
    !same(pointer(join(admin, 'commondir')), common)
  )
    throw unsafe()
  const actual = identity(tree.worktree_path)
  if (actual) verify(row, common)
  else if (!entry.some((field) => /^prunable(?: |$)/.test(field))) throw unsafe()
  const preview = dry_run && refreshSummary
  const hidden: string[] | undefined = preview || confirm_token ? [] : undefined
  const dirty =
    (!force || !!confirm_token) &&
    ((refreshSummary && !actual) ||
      (await needsConfirmation(tree, admin, entry, !!actual, signal, hidden)))
  if (confirm_token && !dirty) throw new ChangedSincePreview()
  if (dirty && hidden) {
    const state = await confirmationState(tree, admin, entry, !!actual, hidden, signal)
    if (confirm_token && state.token !== confirm_token) throw new ChangedSincePreview()
    if (dry_run) {
      row.confirmToken = state.token
      if (state.state_unverified) {
        Object.assign(tree, {
          state_unverified: state.state_unverified,
          head_commit: state.head_commit,
          commits_ahead: undefined,
          base_diff_files_total: undefined,
          changed_files: [],
          diff_stat: '',
          diff_truncated: true
        })
      } else {
        Object.assign(tree, await summarize(row, common, signal))
        if (tree.head_commit !== state.head_commit) throw new ChangedSincePreview()
      }
    }
    const latest = await registration(tree, signal)
    if (JSON.stringify(latest) !== JSON.stringify(entry) || checkpoint(tree, admin) !== state.stamp)
      throw new ChangedSincePreview()
  }
  if (!force && dirty) return 'dirty'
  if (dry_run) return
  checkLocation(tree)
  if (actual) verify(row, common)
  if (identity(tree.worktree_path) !== actual) throw unsafe()
  // A missing but registered worktree can be removed by its exact path. Never prune the repository.
  await git(
    tree.repo_root,
    ['worktree', 'remove', ...(force === true ? ['--force'] : []), '--', tree.worktree_path],
    0,
    { signal }
  )
  checkLocation(tree)
  if (lstatSync(admin, { throwIfNoEntry: false }) || (await registration(tree, signal)))
    throw new DomainError('Git 仍保留目标工作树登记，未确认移除。')
  checkLocation(tree)
  const remaining = identity(tree.worktree_path)
  if (!remaining) return
  if (!actual || remaining !== actual || dirname(tree.worktree_path) !== root) throw unsafe()
  rmSync(tree.worktree_path, { recursive: true, maxRetries: 3 })
}

const removed = (tree: WorktreeSummary) => ({
  ...tree,
  status: 'removed' as const,
  cleaned_at: Date.now(),
  error: undefined
})

export async function finishWorktree(
  store: Worktrees,
  row: TreeRecord,
  plan: WorktreePlan,
  task: Task,
  launched: boolean,
  signal?: AbortSignal
) {
  let summary = { ...row.summary }
  try {
    if (!launched) {
      if (task.cleanup_incomplete)
        throw new DomainError('未确认 Git 进程树退出，保留工作树供人工检查。')
      if (row.identity) {
        if (!store.claim(row, true)) {
          task.worktree = { ...summary, status: 'retained', diff_truncated: true }
          task.warning = '其他写任务使用过重叠目录，已保留工作树，未自动删除。'
          return
        }
        if ((await discard(row, signal)) === 'dirty') {
          task.worktree = { ...summary, status: 'retained', diff_truncated: true }
          task.warning = '工作树含未保存改动，已保留。'
          return
        }
      } else if (identity(summary.worktree_path)) throw unsafe()
      summary = removed(summary)
    } else {
      summary.status = 'retained'
      Object.assign(summary, await summarize(row, plan.common, signal))
    }
  } catch (error) {
    if ((error instanceof GitStopped && error.incomplete) || (!launched && !row.identity))
      task.cleanup_incomplete = true
    summary.status = 'failed'
    summary.diff_truncated = true
    summary.error =
      error instanceof DomainError ? error.message : '工作树汇总或清理失败，请核对登记与目录。'
    task.warning = [task.warning, summary.error].filter(Boolean).join(' ')
  }
  task.worktree = summary
}

export async function removeWorktree(
  store: Worktrees,
  row: TreeRecord,
  blocked: (path: string) => string | undefined,
  signal: AbortSignal,
  options: Cleanup
) {
  if (row.busy || row.summary.status === 'active')
    throw new DomainError('任务或工作树仍在使用，拒绝移除。')
  if (row.unsafe || blocked(row.summary.worktree_path))
    throw new DomainError('工作树存在未确认的残余写进程，拒绝移除。')
  if (row.state === 'removed' && options.confirm_token) throw new ChangedSincePreview()
  if (row.state === 'removed') return true
  signal?.throwIfAborted()
  const prior = { ...row }
  store.claim(row, false, options.dry_run)
  try {
    const result = await discard(row, signal, options)
    if (result === 'dirty') {
      if (!options.dry_run) store.restoreClaim(row, prior)
      return 'dirty' as const
    }
    if (options.dry_run) return true
  } catch (error) {
    if (error instanceof ChangedSincePreview) {
      if (!options.dry_run) store.restoreClaim(row, prior)
      throw error
    }
    const failure = error instanceof DomainError ? error : unsafe()
    if (!options.dry_run)
      store.update(
        row,
        { ...row.summary, status: 'failed', error: failure.message },
        error instanceof GitStopped && error.incomplete
      )
    throw failure
  }
  return store.confirmRemoval(row, removed(row.summary))
}
