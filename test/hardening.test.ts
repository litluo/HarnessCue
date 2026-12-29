import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { appVersion, type Task } from '../src/contracts/tools.ts'
import { Runner } from '../src/runner/index.ts'
import { git } from '../src/runner/worktree-git.ts'
import { Storage } from '../src/storage/index.ts'
import { setup } from './helpers.ts'
import { env, fixture } from './worktree-fixture.ts'

test('RC metadata and global Claude catalog use package and user settings only', async (t) => {
  assert.equal(appVersion, JSON.parse(readFileSync('package.json', 'utf8')).version)
  const { root, cwd } = setup(t)
  const model = 'mimo-v2.6-pro[1M]'
  writeFileSync(
    join(root, 'settings.json'),
    JSON.stringify({ model: 'sonnet', env: { ANTHROPIC_DEFAULT_SONNET_MODEL: model } })
  )
  mkdirSync(join(cwd, '.claude'))
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ model: 'project-only' }))
  const r = new Runner()
  try {
    const [claude] = await r.list({ harness: 'claude', refresh: true })
    assert.ok(claude.models.includes(model))
    assert.equal(claude.configuredModel, 'sonnet')
    assert.ok(!claude.models.includes('project-only'))
  } finally {
    await r.close()
  }
})

test('overlapping writes queue locally, reject remote writers and leave unrelated slots available', async (t) => {
  const { root, cwd } = setup(t)
  const child = join(cwd, 'child'),
    other = join(root, 'other')
  mkdirSync(child)
  mkdirSync(other)
  env(t, 'HARNESSCUE_MAX_CONCURRENCY', '4')
  const a = new Runner(),
    b = new Runner()
  const input = { mode: 'write' as const, harness: 'claude' as const, prompt: 'slow', cwd }
  try {
    const first = a.start(input),
      second = a.start({ ...input, cwd: child }),
      third = a.start(input)
    const peers = [
      a.start({ ...input, cwd: other }),
      a.start({ ...input, mode: 'read' }),
      a.start({ ...input, mode: 'text' })
    ]
    const status = (job: typeof first) => b.db.task(job.task_id)?.status
    assert.equal(status(first), 'running')
    assert.deepEqual(peers.map(status), ['running', 'running', 'running'])
    assert.deepEqual([status(second), status(third)], ['queued', 'queued'])
    for (const path of [root, cwd, child])
      assert.throws(() => b.start({ ...input, cwd: path }), /其他宿主.*worktree/)
    const results = await Promise.all([first, second, third, ...peers].map((job) => job.done))
    for (const result of results) assert.equal(result.status, 'succeeded', result.error)
    assert.ok(results[0].finished_at! <= results[1].started_at!)
    assert.ok(results[1].finished_at! <= results[2].started_at!)
    const same = b.start(input),
      next = b.start(input)
    assert.equal(status(next), 'queued')
    assert.ok((await same.done).finished_at! <= (await next.done).started_at!)
  } finally {
    await a.close()
    await b.close()
  }
})

test('prune scope, dry runs, tracked, untracked and detached HEAD safeguards', async (t) => {
  const { repo, root, input, run } = await fixture(t)
  const r = new Runner()
  try {
    await assert.rejects(r.worktrees({ action: 'prune' }), /repo_root.*all_repos/)
    const make = async () => (await r.start({ ...input, prompt: 'clean' }).done).worktree!
    const tracked = await make(),
      newFile = await make(),
      moved = await make(),
      clean = await make()
    const cleanPlan = await r.worktrees({
      action: 'remove',
      dry_run: true,
      worktree_id: clean.worktree_id
    })
    assert.deepEqual(cleanPlan.would_remove, [clean.worktree_id])
    assert.equal(cleanPlan.confirm_token, undefined)
    writeFileSync(join(tracked.worktree_path, 'staged.txt'), 'modified')
    writeFileSync(join(newFile.worktree_path, 'untracked'), 'new')
    const object = join(root, 'fixture-object')
    // Use an alternate synthetic object with the fixture's staged change.
    const tree = await run('write-tree')
    writeFileSync(
      object,
      readFileSync(object, 'utf8').replace(
        /^tree .+/,
        'tree ' + tree + '\nparent ' + moved.base_commit
      ) + 'alternate\n'
    )
    const alternate = await run('hash-object', '-t', 'commit', '-w', object)
    await git(moved.worktree_path, ['update-ref', 'HEAD', alternate])
    await git(moved.worktree_path, ['read-tree', '-u', '--reset', alternate])
    assert.equal((await git(moved.worktree_path, ['status', '--porcelain'])).text, '')
    const dirty = [tracked, newFile, moved].map((tree) => tree.worktree_id)
    const prune = { action: 'prune' as const, repo_root: repo }
    const preview = await r.worktrees({ ...prune, dry_run: true })
    assert.deepEqual(preview.would_remove, [clean.worktree_id])
    assert.deepEqual(preview.skipped_dirty?.sort(), dirty.sort())
    assert.ok(existsSync(clean.worktree_path))
    for (const worktree_id of dirty) {
      const args = { action: 'remove' as const, worktree_id }
      const preflight = await r.worktrees({ ...args, dry_run: true })
      assert.deepEqual(preflight.skipped_dirty, [worktree_id])
      const [current] = preflight.worktrees
      if (worktree_id === moved.worktree_id) {
        assert.equal(current.head_commit, alternate)
        assert.equal(current.commits_ahead, 1)
        assert.equal(current.base_diff_files_total, 1)
        assert.equal(current.changed_files_total, 0)
      } else assert.equal(current.changed_files_total, 1)
      await assert.rejects(r.worktrees(args), /未保存.*force/)
      assert.equal(r.db.worktrees.get(worktree_id)?.state, 'retained')
    }
    const missing = await make()
    await git(repo, ['worktree', 'remove', '--', missing.worktree_path])
    const result = await r.worktrees(prune)
    assert.equal(result.removed, 2)
    assert.equal(result.skipped_dirty_count, 3)
    assert.ok(!existsSync(clean.worktree_path))
    const args = { action: 'remove' as const, worktree_id: moved.worktree_id, force: true }
    assert.deepEqual((await r.worktrees({ ...args, dry_run: true })).would_remove, [
      moved.worktree_id
    ])
    assert.ok(existsSync(moved.worktree_path))
    assert.equal((await r.worktrees(args)).removed, 1)
    assert.equal((await r.worktrees({ action: 'prune', all_repos: true, force: true })).removed, 2)
  } finally {
    await r.close()
  }
})

test('local risk CLI previews without recovery and unlocks only inactive terminal owners', async (t) => {
  const { root, cwd } = setup(t)
  const db = new Storage(),
    sql = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  const cli = (...args: string[]) => {
    const file = join(root, 'cli.out'),
      fd = openSync(file, 'w')
    try {
      const result = spawnSync(process.execPath, ['src/cli.ts', ...args], {
        stdio: ['ignore', fd, 'inherit'],
        windowsHide: true,
        timeout: 8000
      })
      assert.equal(result.status, 0, result.error?.message)
    } finally {
      closeSync(fd)
    }
    return readFileSync(file, 'utf8')
  }
  try {
    const task: Task = {
      task_id: 'locked',
      harness: 'claude',
      created_at: 1,
      finished_at: 2,
      duration_ms: 1,
      status: 'cancelled',
      mode: 'write',
      effective_mode: 'write',
      cwd,
      cleanup_incomplete: true
    }
    db.save(task)
    db.save({ ...task, task_id: 'readonly', mode: 'read', effective_mode: 'read' })
    const tree = {
      worktree_id: 'wt-risk',
      repo_root: cwd,
      worktree_path: join(root, 'isolated'),
      base_commit: 'a'.repeat(40),
      status: 'retained' as const,
      changed_files: [],
      changed_files_total: 0,
      diff_stat: ''
    }
    db.save({ ...task, task_id: 'paired', cwd: tree.worktree_path })
    db.worktrees.register('paired', tree)
    db.worktrees.update(db.worktrees.get(tree.worktree_id)!, tree, true)
    const live = join(root, 'running')
    mkdirSync(live)
    db.save({ ...task, task_id: 'running', cwd: live, status: 'running' })
    const list = () => JSON.parse(cli('--risks', '--json')) as { id: string; kind: string }[]
    assert.equal(list().length, 4)
    assert.match(cli('--unlock-all', '--confirm'), /宿主仍活跃/)
    assert.equal(list().length, 4)
    const dead = '2147483646:fixture'
    sql.prepare('UPDATE tasks SET owner=?').run(dead)
    sql.prepare('UPDATE worktrees SET owner=?').run(dead)
    assert.match(cli('--unlock', 'locked'), /仅预览.*--confirm/)
    assert.match(cli('--unlock-all'), /仅预览/)
    assert.equal(list().length, 4)
    assert.equal(db.task('running')?.status, 'running')
    assert.throws(() => db.save({ ...task, task_id: 'next', status: 'queued' }), /残余/)
    assert.match(cli('--unlock', 'locked', '--confirm'), /已解除 1/)
    assert.equal(db.worktrees.writeBlockReason(cwd), undefined)
    assert.match(cli('--unlock', 'wt-risk', '--confirm'), /已解除 2/)
    assert.match(cli('--unlock-all', '--confirm'), /未结束/)
    assert.deepEqual(
      list().map((row) => row.id),
      ['running']
    )
    assert.match(cli('--unlock', 'readonly', '--confirm'), /已解除 0/)
    assert.equal(db.task('readonly')?.cleanup_incomplete, true)
    const r = new Runner()
    try {
      assert.equal(
        (await r.start({ mode: 'write' as const, harness: 'claude', cwd, prompt: 'ok' }).done)
          .status,
        'succeeded'
      )
    } finally {
      await r.close()
    }
  } finally {
    sql.close()
    db.close()
  }
})

test('global Claude discovery ignores project-relative configuration roots', async (t) => {
  const { cwd } = setup(t)
  mkdirSync(join(cwd, '.claude'))
  writeFileSync(join(cwd, '.claude', 'settings.json'), JSON.stringify({ model: 'project-only' }))
  const original = process.cwd()
  const r = new Runner()
  try {
    process.chdir(cwd)
    for (const path of [
      '.claude',
      ...(process.platform === 'win32' ? [cwd.slice(0, 2) + '.claude'] : [])
    ]) {
      env(t, 'CLAUDE_CONFIG_DIR', path)
      const [claude] = await r.list({ harness: 'claude', refresh: true })
      assert.equal(claude.status, 'ready')
      assert.ok(!claude.models.includes('project-only'))
      assert.notEqual(claude.configuredModel, 'project-only')
    }
  } finally {
    process.chdir(original)
    await r.close()
  }
})

test('older waiting parent fences later siblings but not unrelated writes or reads', async (t) => {
  const { root, cwd } = setup(t)
  const src = join(cwd, 'src'),
    docs = join(cwd, 'docs'),
    other = join(root, 'other')
  for (const path of [src, docs, other]) mkdirSync(path)
  env(t, 'HARNESSCUE_MAX_CONCURRENCY', '2')
  const r = new Runner()
  const start = (path: string, mode: 'write' | 'read' = 'write') =>
    r.start({ harness: 'claude', cwd: path, prompt: 'slow', mode })
  const state = (job: ReturnType<typeof start>) => r.db.task(job.task_id)?.status
  try {
    const first = start(src),
      parent = start(cwd),
      later = [start(docs), start(src), start(docs)]
    assert.equal(state(parent), 'queued')
    assert.ok(later.every((job) => state(job) === 'queued'))
    const independent = start(other)
    assert.equal(state(independent), 'running')
    const before = await first.done,
      after = await parent.done
    assert.equal(after.status, 'succeeded', after.error)
    assert.ok(before.finished_at! <= after.started_at!)
    for (const job of later) assert.ok(after.finished_at! <= (await job.done).started_at!)
    await independent.done
    const active = start(src),
      waiting = start(cwd),
      sibling = start(docs)
    const read = start(cwd, 'read')
    assert.equal(state(read), 'running')
    assert.equal(state(sibling), 'queued')
    await Promise.all([active.done, waiting.done, sibling.done, read.done])
    const running = start(src),
      cancel = start(cwd),
      next = start(docs)
    assert.equal(state(next), 'queued')
    await r.cancel(cancel.task_id)
    assert.equal(state(next), 'running')
    await Promise.all([running.done, next.done])
  } finally {
    await r.close()
  }
})

test('missing checkouts preserve moved HEAD, staged changes and unverifiable indexes', async (t) => {
  const { repo, root, input, run } = await fixture(t)
  const r = new Runner()
  try {
    const make = async () => (await r.start({ ...input, prompt: 'clean' }).done).worktree!
    const moved = await make(),
      staged = await make(),
      unknown = await make(),
      clean = await make()
    const object = join(root, 'fixture-object')
    writeFileSync(object, readFileSync(object, 'utf8') + 'alternate\n')
    await git(moved.worktree_path, [
      'update-ref',
      'HEAD',
      await run('hash-object', '-t', 'commit', '-w', object)
    ])
    writeFileSync(join(staged.worktree_path, 'staged.txt'), 'keep this')
    await git(staged.worktree_path, ['add', 'staged.txt'])
    for (const tree of [moved, staged, unknown, clean])
      renameSync(tree.worktree_path, tree.worktree_path + '-offline')
    const index = join(repo, '.git', 'worktrees', unknown.worktree_id, 'index')
    renameSync(index, index + '.backup')
    const ids = [moved, staged, unknown].map((tree) => tree.worktree_id).sort()
    const prune = { action: 'prune' as const, repo_root: repo }
    for (const worktree_id of ids) {
      const args = { action: 'remove' as const, worktree_id }
      const preflight = await r.worktrees({ ...args, dry_run: true })
      assert.deepEqual(preflight.skipped_dirty, [worktree_id])
      assert.match(preflight.worktrees[0].state_unverified!, /目录缺失/)
      if (worktree_id === moved.worktree_id)
        assert.notEqual(preflight.worktrees[0].head_commit, moved.base_commit)
      await assert.rejects(r.worktrees(args), /force/)
    }
    const preview = await r.worktrees({ ...prune, dry_run: true })
    assert.deepEqual(preview.would_remove, [clean.worktree_id])
    assert.deepEqual(preview.skipped_dirty?.sort(), ids)
    const result = await r.worktrees(prune)
    assert.deepEqual(result.skipped_dirty?.sort(), ids)
    assert.equal(result.removed, 1, JSON.stringify(r.db.worktrees.get(clean.worktree_id)))
    for (const id of ids) assert.ok(existsSync(join(repo, '.git', 'worktrees', id)))
    assert.equal((await r.worktrees({ ...prune, force: true })).removed, 3)
  } finally {
    await r.close()
  }
})

test('ignored files and hidden index flags need explicit force', async (t) => {
  const { repo, input } = await fixture(t)
  const r = new Runner()
  try {
    const ids = []
    for (const flag of ['--assume-unchanged', '--skip-worktree', 'ignored']) {
      const tree = (await r.start({ ...input, prompt: 'clean' }).done).worktree!
      const path = tree.worktree_path
      if (flag === 'ignored') {
        writeFileSync(join(path, '.gitignore'), '.env\n.gitignore\n')
        writeFileSync(join(path, '.env'), 'keep this')
      } else {
        await git(path, ['update-index', flag, 'staged.txt'])
        writeFileSync(join(path, 'staged.txt'), 'keep this')
      }
      assert.equal((await git(path, ['status', '--porcelain'])).text, '')
      if (flag !== 'ignored') {
        const result = await r.worktrees({
          action: 'remove',
          worktree_id: tree.worktree_id,
          dry_run: true
        })
        assert.match(result.worktrees[0].state_unverified!, /隐藏索引/)
      }
      ids.push(tree.worktree_id)
      await assert.rejects(
        r.worktrees({ action: 'remove', worktree_id: tree.worktree_id }),
        /force/
      )
    }
    const prune = { action: 'prune' as const, repo_root: repo }
    assert.deepEqual((await r.worktrees(prune)).skipped_dirty?.sort(), ids.sort())
    assert.equal((await r.worktrees({ ...prune, force: true })).removed, 3)
  } finally {
    await r.close()
  }
})

test('force confirmation binds file edits and index state and releases stale claims', async (t) => {
  const { input } = await fixture(t)
  const r = new Runner()
  try {
    const tree = (await r.start(input).done).worktree!
    const args = { action: 'remove' as const, worktree_id: tree.worktree_id }
    const preview = async () => (await r.worktrees({ ...args, dry_run: true })).confirm_token!
    const token = await preview()
    assert.match(token, /^[a-f0-9]{64}$/)
    assert.equal(await preview(), token)
    const path = join(tree.worktree_path, 'staged.txt')
    writeFileSync(path, 'new work')
    const reject = async (confirm_token: string) => {
      await assert.rejects(r.worktrees({ ...args, force: true, confirm_token }), /重新预检/)
      assert.equal(r.db.worktrees.get(tree.worktree_id)?.state, 'retained')
      assert.ok(existsSync(path))
    }
    await reject(token)
    const changed = await preview()
    writeFileSync(path, 'new edit')
    await reject(changed)
    const edited = await preview()
    await git(tree.worktree_path, ['add', 'staged.txt'])
    await reject(edited)
    assert.equal(readFileSync(path, 'utf8'), 'new edit')
    assert.equal(
      (await r.worktrees({ ...args, force: true, confirm_token: await preview() })).removed,
      1
    )
  } finally {
    await r.close()
  }
})
