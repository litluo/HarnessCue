import { env, fixture, manage, remove } from './worktree-fixture.ts'
import { monitorCleanup } from './worktree-host.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  readdirSync
} from 'node:fs'
import { join, parse } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { setup } from './helpers.ts'
import { Runner } from '../src/runner/index.ts'
import { git, revParse } from '../src/runner/worktree-git.ts'
import { committedDiff, changedPaths, numstat } from '../src/runner/worktree.ts'
import { Storage } from '../src/storage/index.ts'
import { executeTool } from '../src/mcp/tools.ts'
import type { Task } from '../src/contracts/tools.ts'
import { statusBudget } from '../src/storage/tasks.ts'

test('detached HEAD maps subdirectories, summarizes edits and preserves the primary checkout byte-for-byte', async (t) => {
  const { repo, source, sub, trees, input, head, run } = await fixture(t)
  const runner = new Runner()
  const index = join(repo, '.git', 'index')
  const before = readFileSync(index)
  const files = [
    source,
    join(sub, 'delete.txt'),
    join(repo, 'staged.txt'),
    join(repo, 'untracked.txt')
  ]
  const contents = files.map((path) => readFileSync(path))
  try {
    const task = await executeTool(runner, 'harness_run', input, runner.shutdownSignal)
    assert.ok('status' in task)
    assert.equal(task.status, 'succeeded', task.error)
    const tree = task.worktree!
    assert.equal(tree.status, 'retained', task.warning)
    assert.equal(tree.base_commit, head)
    assert.equal(tree.head_commit, head)
    assert.equal(tree.commits_ahead, 0)
    assert.equal(tree.base_diff_files_total, 0)
    assert.equal(tree.repo_root, repo)
    assert.equal(tree.worktree_path, join(trees, tree.worktree_id))
    assert.equal(revParse(tree.worktree_path, '--abbrev-ref', 'HEAD'), 'HEAD')
    const result = JSON.parse(task.reply!)
    assert.equal(result.cwd, join(tree.worktree_path, '子目录 with spaces'))
    assert.equal(result.original, 'original')
    assert.equal(tree.changed_files_total, 4)
    for (const file of ['tracked file.txt', 'delete.txt', '中文 空格 #.txt'])
      assert.ok(tree.changed_files.includes('子目录 with spaces/' + file), JSON.stringify(tree))
    assert.match(tree.diff_stat, /tracked file\.txt/)
    assert.doesNotMatch(JSON.stringify(tree), /MOCKSECRET/)
    assert.equal((await manage(runner, { action: 'list', repo_root: repo })).worktrees.length, 1)
    assert.equal((await remove(runner, tree.worktree_id)).removed, 1)
    assert.equal(runner.db.task(task.task_id)?.worktree?.status, 'removed')
    assert.equal(existsSync(tree.worktree_path), false)
    assert.equal(await run('symbolic-ref', 'HEAD'), 'refs/heads/main')
    assert.equal(await run('for-each-ref', '--format=%(refname)', 'refs/heads/'), 'refs/heads/main')
    assert.equal(revParse(repo, '--verify', 'HEAD'), head)
    assert.deepEqual(readFileSync(index), before)
    assert.deepEqual(
      files.map((path) => readFileSync(path)),
      contents
    )
    assert.deepEqual(readdirSync(sub).sort(), ['delete.txt', 'tracked file.txt'])
  } finally {
    await runner.close()
  }
})

test('oversized base diff retains HEAD and count without publishing a partial file total', () => {
  const head_commit = 'a'.repeat(40)
  assert.deepEqual(committedDiff(head_commit, 3, { text: 'one\0two', truncated: true }), {
    head_commit,
    commits_ahead: 3,
    diff_truncated: true,
    base_diff_files_total: undefined
  })
})
test('NUL records keep special characters and count rename destinations once', () => {
  const parsed = changedPaths('R  after name\0before name\0?? 中文\n#\t.txt\0 D deleted\0')
  assert.deepEqual(parsed, {
    changed_files: ['after name', '中文\n#\t.txt', 'deleted'],
    changed_files_total: 3
  })
  const stats = numstat('3\t2\t\0token=MOCKSECRET\0new name\0-\t-\tbin\0')
  assert.match(stats.diff_stat, /\+3 -2.*→ new name\nbinary\tbin/)
  assert.doesNotMatch(stats.diff_stat, /MOCKSECRET/)
  assert.equal(stats.diff_truncated, false)
  assert.equal(numstat('1\t0\t' + 'x'.repeat(17000) + '\0').diff_truncated, true)
})

test('invalid combinations, non-repository, unborn HEAD and overlapping roots fail before queueing', async (t) => {
  const { repo, root, input, trees } = await fixture(t)
  const r = new Runner()
  try {
    for (const mode of ['read', 'text'] as const)
      assert.throws(() => r.start({ ...input, mode }), /write/)
    assert.throws(() => r.start({ ...input, session_key: 'x' }), /session_key/)
    assert.throws(() => r.start({ ...input, cwd: root }), /Git/)
    const unborn = join(root, 'empty')
    mkdirSync(unborn)
    await git(unborn, ['init', '-q'])
    assert.throws(() => r.start({ ...input, cwd: unborn }), /HEAD/)
    for (const path of [repo, root, join(repo, 'nested'), parse(repo).root]) {
      process.env.HARNESSCUE_WORKTREE_ROOT = path
      assert.throws(() => r.start(input), /根目录/)
    }
    for (const path of ['', '   ', 'relative', 'C:relative']) {
      process.env.HARNESSCUE_WORKTREE_ROOT = path
      assert.throws(() => r.start(input), /绝对路径/)
    }
    const link = join(root, 'link')
    symlinkSync(repo, link, process.platform === 'win32' ? 'junction' : 'dir')
    process.env.HARNESSCUE_WORKTREE_ROOT = join(link, 'outside')
    assert.throws(() => r.start(input), /路径/)
    assert.deepEqual(r.db.statuses(), [])
    assert.ok(!existsSync(trees))
    assert.ok(!existsSync(join(repo, 'nested')))
  } finally {
    await r.close()
  }
})

test('parallel jobs use distinct trees, active jobs are protected and another host can prune', async (t) => {
  const { repo, root, input } = await fixture(t)
  env(t, 'HARNESSCUE_MAX_CONCURRENCY', '2')
  const a = new Runner(),
    b = new Runner()
  try {
    const jobs = ['worktree-a', 'worktree-b'].map((prompt) => a.start({ ...input, prompt }))
    const rows = (await manage(b, { action: 'list' })).worktrees
    assert.equal(rows.length, 2)
    assert.notEqual(rows[0].worktree_path, rows[1].worktree_path)
    await assert.rejects(remove(b, rows[0].worktree_id), /使用/)
    assert.equal((await manage(b, { action: 'prune', all_repos: true, force: true })).removed, 0)
    const results = await Promise.all(jobs.map((job) => job.done))
    for (const [i, task] of results.entries()) {
      assert.equal(task.status, 'succeeded', task.error)
      assert.equal(
        readFileSync(join(JSON.parse(task.reply!).cwd, 'tracked file.txt'), 'utf8').trim(),
        ['worktree-a', 'worktree-b'][i]
      )
    }
    assert.equal((await manage(b, { action: 'list', repo_root: root })).worktrees.length, 0)
    assert.equal((await manage(b, { action: 'prune', force: true, repo_root: repo })).removed, 2)
    assert.equal((await manage(a, { action: 'list' })).worktrees.length, 0)
    for (const row of rows) assert.ok(!existsSync(row.worktree_path))
  } finally {
    await a.close()
    await b.close()
  }
})

test('queued cancellation creates nothing, preflight failure cleans up, launched failure retains changes', async (t) => {
  const { input, trees, repo } = await fixture(t)
  const r = new Runner()
  try {
    const first = r.start({ ...input, prompt: 'worktree-fail' })
    const queued = r.start(input)
    assert.equal((await r.cancel(queued.task_id)).status, 'cancelled')
    const failed = await first.done
    assert.equal(failed.status, 'failed')
    assert.equal(failed.worktree?.status, 'retained', failed.warning)
    assert.equal(failed.worktree?.changed_files_total, 4)
    const missing = join(repo, 'untracked-dir')
    mkdirSync(missing)
    const prep = await r.start({ ...input, cwd: missing }).done
    assert.equal(prep.status, 'failed')
    assert.equal(prep.worktree?.status, 'removed', prep.warning)
    assert.deepEqual(readdirSync(trees), [failed.worktree!.worktree_id])
    await remove(r, failed.worktree!.worktree_id)
  } finally {
    await r.close()
  }
})

test('cleanup rejects replaced directories and junctions, supports manually deleted trees', async (t) => {
  const { input, root } = await fixture(t)
  const r = new Runner()
  try {
    const task = await r.start(input).done
    const { worktree_id: id, worktree_path: path } = task.worktree!
    const moved = join(root, 'moved'),
      other = join(root, 'other')
    mkdirSync(other)
    const keep = join(other, 'keep')
    writeFileSync(keep, 'untouched')
    await assert.rejects(remove(r, '../other'), /找不到/)
    renameSync(path, moved)
    symlinkSync(other, path, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(remove(r, id), /路径/)
    assert.equal(readFileSync(keep, 'utf8'), 'untouched')
    unlinkSync(path)
    mkdirSync(path)
    writeFileSync(join(path, 'keep'), 'replacement')
    await assert.rejects(remove(r, id), /登记/)
    assert.equal(readFileSync(join(path, 'keep'), 'utf8'), 'replacement')
    rmSync(join(path, 'keep'))
    rmSync(path, { recursive: true })
    assert.equal((await remove(r, id)).removed, 1)
    assert.equal(r.db.task(task.task_id)?.worktree?.status, 'removed')
    assert.equal(readFileSync(keep, 'utf8'), 'untouched')
  } finally {
    await r.close()
  }
})

test('recovery distinguishes live owners and interrupted existing or missing trees', (t) => {
  const { root, cwd } = setup(t)
  const store = new Storage()
  for (const id of ['exists', 'gone']) {
    const task: Task = {
      task_id: id,
      cwd,
      harness: 'claude',
      mode: 'write',
      effective_mode: 'write',
      created_at: 1,
      duration_ms: 0,
      isolation: 'worktree',
      status: 'running',
      worktree: {
        worktree_id: id,
        repo_root: cwd,
        worktree_path: join(root, id),
        base_commit: 'a'.repeat(40),
        status: 'active',
        changed_files: [],
        changed_files_total: 0,
        diff_stat: ''
      }
    }
    store.save(task)
    store.worktrees.register(id, task.worktree!)
    if (id === 'exists') mkdirSync(task.worktree!.worktree_path)
  }
  const peer = new Storage()
  assert.equal(peer.worktrees.get('exists')!.state, 'creating')
  peer.close()
  store.close()
  const recovered = new Storage()
  try {
    assert.equal(recovered.task('exists')?.worktree?.status, 'retained')
    assert.equal(recovered.task('exists')?.status, 'interrupted')
    assert.equal(recovered.task('gone')?.worktree?.status, 'failed')
    for (const id of ['gone', 'exists']) {
      assert.equal(recovered.task(id)?.cleanup_incomplete, true)
      assert.throws(() => recovered.worktrees.claim(recovered.worktrees.get(id)!))
    }
  } finally {
    recovered.close()
  }
})

test('monitor and management expose bounded redacted trees and refresh after removal', async (t) => {
  const { input } = await fixture(t, true)
  const r = new Runner()
  r.list = async () => []
  try {
    const task = await r.start({ ...input, prompt: 'worktree-large' }).done
    assert.equal(task.worktree?.changed_files_total, 584)
    assert.ok(Buffer.byteLength(task.worktree.diff_stat) <= 16384)
    assert.ok(Buffer.byteLength(task.worktree.diff_stat) > 16000)
    assert.equal(task.worktree.changed_files.length, 200)
    assert.ok(task.worktree.diff_truncated)
    const signal = r.shutdownSignal
    const snapshot = () => executeTool(r, 'harness_app_snapshot', { task_id: task.task_id }, signal)
    const view = await snapshot()
    assert.ok('detail' in view && view.detail?.worktree)
    assert.equal(view.detail.worktree.worktree_id, task.worktree.worktree_id)
    assert.ok('worktrees' in view && view.worktrees.length)
    const listed = await executeTool(r, 'harness_worktrees', { action: 'list' }, signal)
    for (const result of [listed, view]) {
      const text = JSON.stringify(result)
      assert.doesNotMatch(text, /MOCKSECRET/)
      assert.ok(Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(text)) < statusBudget)
    }
    await monitorCleanup(r, task.task_id, task.worktree.worktree_id)
    const clean = await r.start({ ...input, prompt: 'clean' }).done
    await monitorCleanup(r, clean.task_id, clean.worktree!.worktree_id, false)
    const after = await snapshot()
    assert.ok('detail' in after && after.detail?.worktree?.status === 'removed')
  } finally {
    await r.close()
  }
})

test('cancellation summarizes edits and unconfirmed cleanup blocks only that tree across hosts', async (t) => {
  const { root, input, repo } = await fixture(t)
  const a = new Runner(),
    b = new Runner()
  try {
    const job = a.start({ ...input, prompt: 'worktree-hang' })
    const until = Date.now() + 6000
    while (!existsSync(join(root, 'pid')) && Date.now() < until) await delay(15)
    assert.ok(existsSync(join(root, 'pid')))
    const cancelled = await a.cancel(job.task_id)
    assert.equal(cancelled.status, 'cancelled')
    const tree = cancelled.worktree!
    assert.equal(tree.changed_files_total, 4)
    assert.equal(tree.status, 'retained', cancelled.warning)
    // Simulate a persistent risk on platforms where the native tree kill succeeded.
    if (!cancelled.cleanup_incomplete) {
      const row = a.db.worktrees.get(tree.worktree_id)!
      a.db.worktrees.update(row, row.summary, true)
    } else {
      assert.throws(
        () =>
          a.start({
            mode: 'write' as const,
            harness: 'claude',
            cwd: tree.worktree_path,
            prompt: 'blocked'
          }),
        /残余进程/
      )
    }
    await assert.rejects(remove(b, tree.worktree_id), /残余/)
    assert.equal((await manage(b, { action: 'prune', all_repos: true, force: true })).removed, 0)
    assert.ok(existsSync(tree.worktree_path))
    const main = await a.start({
      cwd: repo,
      mode: 'write' as const,
      harness: 'claude',
      prompt: 'safe'
    }).done
    assert.equal(main.status, 'succeeded', main.error)
    const independent = await a.start(input).done
    assert.equal(independent.status, 'succeeded', independent.error)
    assert.equal((await manage(b, { action: 'prune', all_repos: true, force: true })).removed, 1)
    assert.ok(existsSync(tree.worktree_path))
  } finally {
    await a.close()
    await b.close()
  }
})

test('shutdown retains started worktree and publishes interrupted changes', async (t) => {
  const { root, input } = await fixture(t)
  const r = new Runner()
  const job = r.start({ ...input, prompt: 'worktree-hang' })
  try {
    const until = Date.now() + 6000
    while (!existsSync(join(root, 'pid')) && Date.now() < until) await delay(15)
    assert.ok(existsSync(join(root, 'pid')))
  } finally {
    await r.close()
  }
  const task = await job.done
  assert.equal(task.status, 'interrupted')
  assert.equal(task.worktree?.status, 'retained')
  assert.equal(task.worktree?.changed_files_total, 4)
})

test('inplace defaults never require Git or an external root', async (t) => {
  const { cwd } = setup(t)
  env(t, 'HARNESSCUE_WORKTREE_ROOT', parse(cwd).root)
  const r = new Runner()
  try {
    for (const isolation of [undefined, 'inplace'] as const) {
      const task = await r.start({
        mode: 'write' as const,
        harness: 'claude',
        prompt: 'plain',
        cwd,
        isolation
      }).done
      assert.equal(task.status, 'succeeded', task.error)
      assert.equal(JSON.parse(task.reply!).cwd, cwd)
      assert.equal(task.worktree, undefined)
    }
    assert.deepEqual(r.db.worktrees.list(), [])
  } finally {
    await r.close()
  }
})
