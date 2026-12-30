import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import {
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  watch,
  writeFileSync,
  readFileSync,
  readdirSync
} from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { harnessAdapter } from '../src/adapters/registry.ts'
import { Runner } from '../src/runner/index.ts'
import { Storage } from '../src/storage/index.ts'
import type { Task, WorktreeSummary } from '../src/contracts/tools.ts'
import { setup } from './helpers.ts'
import { env, fixture, manage, remove } from './worktree-fixture.ts'
import { createProtocol } from '../src/mcp/protocol.ts'

const openDb = () => new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
const write = (cwd: string) => ({
  mode: 'write' as const,
  harness: 'claude' as const,
  cwd,
  prompt: 'slow'
})
const task = (id: string, cwd: string): Task => ({
  task_id: id,
  cwd,
  mode: 'write',
  effective_mode: 'write',
  harness: 'claude',
  created_at: 1,
  status: 'running',
  duration_ms: 0
})
const tree = (id: string, root: string): WorktreeSummary => ({
  worktree_id: id,
  worktree_path: join(root, id),
  repo_root: root,
  base_commit: 'a'.repeat(40),
  status: 'active',
  changed_files: [],
  changed_files_total: 0,
  diff_stat: ''
})

test('writer reservations and remove claims exclude each other across hosts, including queued jobs', async (t) => {
  const { input, trees, repo } = await fixture(t)
  const a = new Runner(),
    b = new Runner(),
    sql = openDb()
  try {
    const made = await a.start(input).done
    const { worktree_path: path, worktree_id: id } = made.worktree!
    const sub = JSON.parse(made.reply!).cwd
    assert.equal(
      sql.prepare('SELECT effective_cwd FROM tasks WHERE id=?').get(made.task_id)?.effective_cwd,
      sub
    )
    const running = b.start(write(repo)),
      queued = b.start(write(sub))
    assert.equal(b.db.task(queued.task_id)?.status, 'queued')
    await assert.rejects(remove(a, id), /重叠/)
    assert.equal((await manage(a, { action: 'prune', all_repos: true, force: true })).removed, 0)
    await b.cancel(queued.task_id)
    await running.done
    for (const cwd of [trees, path, sub]) {
      const writer = b.start(write(cwd))
      await assert.rejects(remove(a, id), /重叠/)
      await writer.done
    }
    const deletion = remove(a, id)
    assert.equal(b.db.worktrees.get(id)?.state, 'removing')
    for (const cwd of [trees, path, sub]) {
      assert.throws(() => b.start(write(cwd)), /清理/)
      assert.throws(() => b.db.save(task('conflict', cwd)), /清理/)
    }
    await assert.rejects(remove(b, id), /使用|清理/)
    assert.equal((await manage(b, { action: 'prune', all_repos: true, force: true })).removed, 0)
    assert.equal((await deletion).removed, 1)
    assert.equal(b.db.worktrees.get(id)?.state, 'removed')
  } finally {
    sql.close()
    await a.close()
    await b.close()
  }
})

test('risks from another host block admission, queue and final launch and survive restart', async (t) => {
  const { root, cwd } = setup(t)
  const child = join(cwd, 'child'),
    other = join(root, 'other')
  mkdirSync(child)
  mkdirSync(other)
  const a = new Runner(),
    b = new Runner()
  try {
    const preparing = b.start(write(child)),
      queued = b.start(write(root))
    a.db.save({ ...task('risk', cwd), status: 'cancelled', cleanup_incomplete: true })
    for (const job of [preparing, queued]) assert.match((await job.done).error!, /残余进程/)
    for (const path of [child, cwd, root]) assert.throws(() => b.start(write(path)), /残余进程/)
    assert.ok(!existsSync(join(root, 'invocations')))
    assert.equal((await b.start({ ...write(other), prompt: 'ok' }).done).status, 'succeeded')
    assert.equal(
      (await b.start({ ...write(child), mode: 'text', prompt: 'ok' }).done).status,
      'succeeded'
    )
  } finally {
    await a.close()
    await b.close()
  }
  const c = new Runner()
  try {
    assert.throws(() => c.start(write(child)), /残余进程/)
  } finally {
    await c.close()
  }
})

test('abandoned creating, active and removing records quarantine writes and preserve saved summaries', async (t) => {
  const { root, cwd } = setup(t)
  const old = new Storage(),
    sql = openDb()
  for (const state of ['creating', 'active', 'removing']) {
    const item = tree(state, root)
    mkdirSync(item.worktree_path)
    old.save({ ...task(state, cwd), worktree: item, isolation: 'worktree' })
    old.worktrees.register(state, item)
    sql.prepare('UPDATE worktrees SET status=? WHERE task_id=?').run(state, state)
    if (state === 'active') {
      const prior = {
        ...item,
        status: 'retained',
        changed_files: ['kept.txt'],
        changed_files_total: 1,
        diff_stat: '+1 -0 kept.txt'
      }
      sql
        .prepare(
          "UPDATE tasks SET status='succeeded',snapshot=json_set(snapshot,'$.status','succeeded','$.worktree',json(?)) WHERE id=?"
        )
        .run(JSON.stringify(prior), state)
    }
  }
  old.close()
  const r = new Runner()
  try {
    for (const state of ['creating', 'active', 'removing']) {
      const row = r.db.worktrees.get(state)!
      assert.ok(row.unsafe)
      assert.equal(r.db.task(state)?.cleanup_incomplete, true)
      assert.throws(() => r.start(write(row.summary.worktree_path)), /残余进程/)
      await assert.rejects(remove(r, state), /残余写进程/)
      assert.ok(existsSync(row.summary.worktree_path))
    }
    assert.equal((await manage(r, { action: 'prune', all_repos: true, force: true })).removed, 0)
    assert.deepEqual(r.db.task('active')?.worktree?.changed_files, ['kept.txt'])
    assert.match(r.db.worktrees.get('active')!.summary.diff_stat, /kept/)
    sql.exec(
      "UPDATE worktrees SET summary_json=json_remove(summary_json,'$.cleanup_incomplete') WHERE task_id='active'"
    )
    assert.throws(() => r.db.worktrees.claim(r.db.worktrees.get('active')!), /身份/)
  } finally {
    sql.close()
    await r.close()
  }
})

test('SQLite abort rolls back both terminal snapshots and the retry commits them together', async (t) => {
  const { input } = await fixture(t)
  const r = new Runner(),
    peer = new Runner(),
    sql = openDb()
  try {
    sql.exec(`CREATE TRIGGER fail_summary BEFORE UPDATE OF status ON worktrees
      WHEN NEW.status='retained' BEGIN SELECT RAISE(ABORT,'fixture'); END`)
    const done = await r.start(input).done
    assert.match(done.warning!, /补写/)
    const id = done.worktree!.worktree_id
    assert.equal(peer.db.task(done.task_id)?.status, 'running')
    assert.equal(peer.db.worktrees.get(id)?.state, 'active')
    assert.equal((await r.waitForTasks({ task_id: done.task_id }))[0].status, 'succeeded')
    sql.exec('DROP TRIGGER fail_summary')
    const until = Date.now() + 4000
    while (peer.db.worktrees.get(id)?.state === 'active' && Date.now() < until) await delay(25)
    assert.equal(peer.db.task(done.task_id)?.status, 'succeeded')
    assert.equal(peer.db.worktrees.get(id)?.state, 'retained')
    assert.deepEqual(peer.db.worktrees.get(id)?.summary.changed_files, done.worktree?.changed_files)
    assert.equal((await remove(peer, id)).removed, 1)
  } finally {
    sql.close()
    await peer.close()
    await r.close()
  }
})

test('single and bulk cleanup never prune unrelated missing registrations or force locked/moved ones', async (t) => {
  const { root, repo, input, run, head } = await fixture(t)
  const r = new Runner()
  try {
    const external = join(root, 'external-unmanaged')
    await run('worktree', 'add', '--detach', '--', external, head)
    renameSync(external, external + '-offline')
    const locked = (await r.start(input).done).worktree!
    const moved = (await r.start(input).done).worktree!
    const missing = (await r.start(input).done).worktree!
    const relocated = join(root, 'relocated')
    await run('worktree', 'move', moved.worktree_path, relocated)
    await run('worktree', 'lock', locked.worktree_path)
    renameSync(locked.worktree_path, locked.worktree_path + '-offline')
    renameSync(missing.worktree_path, missing.worktree_path + '-offline')
    await assert.rejects(remove(r, locked.worktree_id), /锁定/)
    await assert.rejects(remove(r, moved.worktree_id), /移动/)
    assert.equal(r.db.worktrees.get(locked.worktree_id)?.state, 'failed')
    assert.match(r.db.worktrees.get(locked.worktree_id)?.summary.error!, /锁定/)
    assert.equal((await remove(r, missing.worktree_id)).removed, 1)
    assert.match(await run('worktree', 'list', '--porcelain'), /external-unmanaged/)
    const normal = (await r.start(input).done).worktree!
    assert.equal((await manage(r, { action: 'prune', force: true, repo_root: repo })).removed, 1)
    assert.ok(!existsSync(normal.worktree_path))
    assert.ok(existsSync(relocated))
    const registered = await run('worktree', 'list', '--porcelain')
    assert.match(registered, /external-unmanaged/)
    assert.match(registered, /locked/)
    assert.match(registered, /relocated/)
  } finally {
    await r.close()
  }
})

test('MCP cancellation completes the first claimed removal but never claims the next', async (t) => {
  const { input } = await fixture(t)
  const r = new Runner()
  try {
    await r.start(input).done
    await r.start(input).done
    const rpc = createProtocol(r)
    await rpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 't', version: '1' }
      }
    })
    await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const pending = rpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'harness_worktrees',
        arguments: { action: 'prune', all_repos: true, force: true }
      }
    })
    assert.equal(r.db.worktrees.list().filter((row) => row.state === 'removing').length, 1)
    await rpc({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })
    assert.equal(await pending, undefined)
    const remaining = r.db.worktrees.list()
    assert.equal(remaining.length, 1)
    assert.ok(existsSync(remaining[0].summary.worktree_path))
  } finally {
    await r.close()
  }
})

test('indexed keyset batches visit each surviving registration once', (t) => {
  const { root } = setup(t)
  const store = new Storage(),
    sql = openDb()
  try {
    for (let i = 0; i < 70; i++) store.worktrees.register(String(i), tree(String(i), root))
    sql.exec('UPDATE worktrees SET created_at=1')
    const pages = []
    for (const page of store.worktrees.batches()) {
      pages.push(page.length)
      for (const row of page) store.worktrees.update(row, { ...row.summary, status: 'removed' })
    }
    assert.deepEqual(pages, [32, 32, 6])
    assert.equal(store.worktrees.list().length, 0)
    assert.deepEqual(
      sql
        .prepare('PRAGMA index_info(worktrees_status_created)')
        .all()
        .map((row) => row.name),
      ['status', 'created_at']
    )
    const plan = sql
      .prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM worktrees WHERE status!='removed' ORDER BY created_at DESC,rowid DESC LIMIT 32"
      )
      .all()
    assert.doesNotMatch(JSON.stringify(plan), /TEMP B-TREE/)
  } finally {
    sql.close()
    store.close()
  }
})

test('Git leaves no command output files in the primary repository even with redirected TEMP', async (t) => {
  const { input, repo } = await fixture(t)
  const r = new Runner()
  const temp = join(repo, 'temp')
  mkdirSync(temp)
  const beforeMtime = statSync(temp, { bigint: true }).mtimeNs
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) env(t, key, temp)
  const writes: string[] = []
  const watcher = watch(temp, (_type, name) => {
    const entry = String(name)
    // macOS FSEvents can asynchronously echo mkdirSync(temp) itself right after watch() starts.
    if (process.platform === 'darwin' && entry === basename(temp)) return
    writes.push(entry)
  })
  try {
    const task = await r.start(input).done
    assert.equal(task.status, 'succeeded', task.error)
    await remove(r, task.worktree!.worktree_id)
    await delay(50)
    assert.deepEqual(writes, [])
    assert.deepEqual(readdirSync(temp), [])
    assert.equal(statSync(temp, { bigint: true }).mtimeNs, beforeMtime)
  } finally {
    watcher.close()
    await r.close()
  }
})

test('workspace preflight reserves the entire creating tree for its own task', async (t) => {
  const { input, trees } = await fixture(t)
  const a = new Runner(),
    b = new Runner()
  const adapter = harnessAdapter('claude'),
    probe = adapter.probeCatalog
  let resume!: () => void, entered!: (cwd: string) => void
  const gate = new Promise<void>((resolve) => {
    resume = resolve
  })
  const ready = new Promise<string>((resolve) => {
    entered = resolve
  })
  t.mock.method(adapter, 'probeCatalog', async (...args: Parameters<typeof probe>) => {
    if (args[1]) {
      entered(args[1])
      await gate
      throw new Error('preflight failure')
    }
    return probe(...args)
  })
  try {
    const job = a.start(input)
    const sub = await Promise.race([ready, job.done.then((task) => assert.fail(task.error))])
    const [row] = b.db.worktrees.list()
    assert.equal(row.state, 'creating')
    assert.ok(row.identity)
    for (const cwd of [trees, row.summary.worktree_path, sub]) {
      assert.throws(() => b.start(write(cwd)), /预检/)
      assert.throws(() => b.db.save(task('overlap', cwd)), /预检/)
    }
    resume()
    const failed = await job.done
    assert.equal(failed.worktree?.status, 'removed', failed.warning)
    assert.ok(!existsSync(row.summary.worktree_path))
  } finally {
    resume()
    await a.close()
    await b.close()
  }
})

test('preflight failure retains a tree previously used by a completed writer', async (t) => {
  const { input, trees } = await fixture(t)
  mkdirSync(trees)
  const a = new Runner(),
    b = new Runner()
  try {
    const previous = await b.start({ ...write(trees), prompt: 'prior' }).done
    assert.equal(previous.status, 'succeeded', previous.error)
    const adapter = harnessAdapter('claude'),
      probe = adapter.probeCatalog
    let artifact = ''
    t.mock.method(adapter, 'probeCatalog', async (...args: Parameters<typeof probe>) => {
      if (!args[1]) return probe(...args)
      artifact = join(args[1], 'prior-output')
      writeFileSync(artifact, 'must survive')
      throw new Error('failed after checkout')
    })
    const failed = await a.start(input).done
    assert.equal(failed.status, 'failed')
    assert.equal(failed.worktree?.status, 'retained')
    assert.match(failed.warning!, /其他写任务/)
    assert.equal(readFileSync(artifact, 'utf8'), 'must survive')
    assert.equal(b.db.worktrees.get(failed.worktree!.worktree_id)?.state, 'retained')
    assert.equal((await remove(b, failed.worktree!.worktree_id)).removed, 1)
  } finally {
    await a.close()
    await b.close()
  }
})

test('Codex, DSH and TokenWorks reject scratch inside the original repository before creating files', async (t) => {
  const { root, input, repo, trees } = await fixture(t)
  const temp = join(repo, 'private-temp')
  mkdirSync(temp)
  const beforeMtime = statSync(temp, { bigint: true }).mtimeNs
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) env(t, key, temp)
  for (const id of ['CODEX', 'DSH', 'TOKENWORKS']) {
    env(t, 'HARNESSCUE_ENTRY_' + id, process.env.HARNESSCUE_ENTRY_CLAUDE!)
    env(t, id + '_HOME', root)
  }
  writeFileSync(
    join(root, 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'test', visibility: 'list' }] })
  )
  env(t, 'FIXTURE_VERSION', 'codex-cli 1.2.3')
  const writes: string[] = []
  const watcher = watch(temp, (_, name) => {
    const entry = String(name)
    if (process.platform === 'darwin' && entry === basename(temp)) return
    writes.push(entry)
  })
  const r = new Runner()
  try {
    for (const harness of ['codex', 'dsh', 'tokenworks'] as const) {
      if (harness === 'dsh') process.env.FIXTURE_VERSION = 'dsh 1.2.3'
      const result = await r.start({ ...input, harness }).done
      assert.equal(result.status, 'failed')
      assert.match(result.error!, /临时目录.*主仓/)
      assert.equal(result.worktree?.status, 'removed', result.warning)
    }
    await delay(50)
    assert.deepEqual(writes, [])
    assert.deepEqual(readdirSync(temp), [])
    assert.equal(statSync(temp, { bigint: true }).mtimeNs, beforeMtime)
    assert.deepEqual(readdirSync(trees), [])
    assert.ok(!existsSync(join(root, 'invocations')))
  } finally {
    watcher.close()
    await r.close()
  }
})

for (const strategy of ['retry', 'background', 'close'] as const)
  test('verified Git deletion retries only SQLite via ' + strategy, async (t) => {
    const { input, trees } = await fixture(t)
    const a = new Runner(),
      b = new Runner()
    let closed = false
    try {
      const { worktree_id: id, worktree_path: path } = (await a.start(input).done).worktree!
      const store = a.db.worktrees,
        update = store.update.bind(store)
      let attempts = 0
      t.mock.method(store, 'update', (...args: Parameters<typeof update>) => {
        if (args[1].status === 'failed') assert.fail('must not downgrade a verified removal')
        if (args[1].status === 'removed' && ++attempts <= (strategy === 'retry' ? 1 : 3))
          throw new Error('SQLite busy')
        update(...args)
      })
      const result =
        strategy === 'close'
          ? await manage(a, { action: 'prune', all_repos: true, force: true })
          : await remove(a, id)
      assert.equal(result.removed, 1)
      assert.ok(!existsSync(path))
      assert.equal(attempts, strategy === 'retry' ? 2 : 3)
      if (strategy !== 'retry') {
        assert.equal(result.pending_updates, 1)
        assert.equal(b.db.worktrees.get(id)?.state, 'removing')
        assert.throws(() => b.start(write(trees)), /清理/)
        mkdirSync(path)
        writeFileSync(join(path, 'new-owner'), 'keep')
        if (strategy === 'close') {
          await a.close()
          closed = true
        } else {
          const until = Date.now() + 3000
          while (b.db.worktrees.get(id)?.state === 'removing' && Date.now() < until) await delay(20)
        }
        assert.equal(attempts, 4)
        assert.equal(readFileSync(join(path, 'new-owner'), 'utf8'), 'keep')
      }
      assert.equal(b.db.worktrees.get(id)?.state, 'removed')
      const next = await b.start({ ...write(trees), prompt: 'allowed' }).done
      assert.equal(next.status, 'succeeded', next.error)
    } finally {
      if (!closed) await a.close()
      await b.close()
    }
  })

test('automatic removal checks completed writers in either containment direction regardless of outcome', (t) => {
  const { cwd } = setup(t)
  const db = new Storage()
  try {
    for (const status of ['succeeded', 'failed', 'cancelled', 'interrupted'] as const) {
      const parent = join(cwd, status)
      const summary = tree('own-' + status, parent)
      const target =
        status === 'succeeded'
          ? parent
          : status === 'failed'
            ? summary.worktree_path
            : join(summary.worktree_path, 'sub')
      const id = 'a-' + status
      db.save({ ...task(id, summary.worktree_path), worktree: summary })
      db.worktrees.register(id, summary)
      const row = db.worktrees.get(summary.worktree_id)!
      db.worktrees.recordIdentity(row, 'fixture')
      db.save({ ...task('b-' + status, target), status })
      assert.equal(db.worktrees.claim(row, true), false)
      assert.equal(db.worktrees.get(summary.worktree_id)?.state, 'creating')
    }
  } finally {
    db.close()
  }
})

test('already unregistered tree is reconciled without attempting another Git deletion', async (t) => {
  const { input, run } = await fixture(t)
  const r = new Runner()
  try {
    const item = (await r.start(input).done).worktree!
    await run('worktree', 'remove', '--force', '--', item.worktree_path)
    assert.ok(!existsSync(item.worktree_path))
    await remove(r, item.worktree_id)
    assert.equal(r.db.worktrees.get(item.worktree_id)?.state, 'removed')
  } finally {
    await r.close()
  }
})
