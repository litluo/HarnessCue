import { Worker } from 'node:worker_threads'
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { snapshot } from '../src/mcp/monitor.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { setup } from './helpers.ts'
import { Runner } from '../src/runner/index.ts'
import { Storage } from '../src/storage/index.ts'
import { stopTree } from '../src/adapters/shared.ts'
import type { Task } from '../src/contracts/tools.ts'

test('taskkill deadline kills stalled helper and waits for child exit', async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { stdio: 'ignore' })
  await once(child, 'spawn')
  const killer = new EventEmitter() as ChildProcess
  let killed = false
  killer.kill = () => {
    killed = true
    return true
  }
  try {
    const warning = await stopTree(child, 'win32', {}, 25, (() => killer) as typeof spawn)
    assert.match(warning!, /超时.*无法确认后代/)
    assert.ok(killed)
    assert.ok(child.exitCode !== null || child.signalCode !== null)
  } finally {
    if (!child.killed) child.kill()
  }
})

test('first cancellation wins even if the task deadline passes before cleanup', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const job = r.start({
      mode: 'write' as const,
      harness: 'claude',
      cwd,
      prompt: 'hang',
      timeout_sec: 1
    })
    const cancelling = r.cancel(job.task_id)
    t.mock.timers.tick(1200)
    assert.equal((await cancelling).status, 'cancelled')
    assert.equal(r.db.task(job.task_id)?.status, 'cancelled')
  } finally {
    t.mock.timers.reset()
    await r.close()
  }
})

for (const permanent of [true, false])
  test(
    'terminal SQLite save failure ' + (permanent ? 'remains observable' : 'retries'),
    async (t) => {
      const { cwd } = setup(t)
      const db = new Storage()
      const runner = new Runner(db)
      const save = db.save.bind(db)
      let attempts = 0
      const warnings = t.mock.method(console, 'error', () => {})
      db.save = (task: Task) => {
        if (task.status === 'succeeded' && (++attempts < 3 || permanent))
          throw new Error('write failure')
        save(task)
      }
      try {
        const task = await runner.start({ harness: 'claude', cwd, prompt: 'ok' }).done
        assert.equal(attempts, 3)
        assert.equal(task.status, 'succeeded')
        assert.equal((await runner.cancel(task.task_id)).status, 'succeeded')
        assert.equal((await runner.waitForTasks({ task_id: task.task_id }))[0].status, 'succeeded')
        if (permanent) {
          assert.match(task.warning!, /SQLite/)
          assert.equal(warnings.mock.callCount(), 1)
        } else assert.equal(db.task(task.task_id)?.status, 'succeeded')
      } finally {
        await runner.close()
      }
    }
  )

test('recovery cannot overwrite a terminal result committed during owner liveness check', (t) => {
  const { cwd } = setup(t)
  const store = new Storage()
  const peer = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    store.save({
      task_id: 'race',
      harness: 'claude',
      cwd,
      mode: 'write',
      effective_mode: 'write',
      status: 'running',
      created_at: 1,
      duration_ms: 0
    })
    peer.exec("UPDATE tasks SET owner='2147483647:stale'")
    const original = process.kill
    let changed = false
    t.mock.method(process, 'kill', (pid: number, signal: NodeJS.Signals | number) => {
      if (pid !== 2147483647 || signal !== 0) return original(pid, signal)
      changed = true
      peer.exec(
        "UPDATE tasks SET status='succeeded', snapshot=json_set(snapshot,'$.status','succeeded','$.reply','winner')"
      )
      throw Object.assign(new Error(), { code: 'ESRCH' })
    })
    store.recover()
    assert.ok(changed)
    assert.equal(store.task('race')?.reply, 'winner')
    assert.equal(store.task('race')?.status, 'succeeded')
  } finally {
    peer.close()
    store.close()
  }
})

test('upgrade preserves existing two-table database and supports versioned sessions', (t) => {
  const { cwd } = setup(t)
  const old = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  old.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY,owner INTEGER NOT NULL,status TEXT NOT NULL,snapshot TEXT NOT NULL);
    CREATE TABLE sessions(session_key TEXT,harness TEXT,cwd TEXT,snapshot TEXT NOT NULL,PRIMARY KEY(session_key,harness,cwd));`)
  const key = { harness: 'claude' as const, cwd, session_key: 'legacy' }
  old
    .prepare('INSERT INTO sessions VALUES(?,?,?,?)')
    .run('legacy', 'claude', cwd, JSON.stringify({ ...key, nativeSessionId: 'old' }))
  old.close()
  const db = new Storage()
  try {
    const lease = db.acquire(key)
    assert.equal(lease.previous?.nativeSessionId, 'old')
    db.reset(key)
    assert.equal(db.release(lease, lease.previous), false)
    db.save({
      task_id: 'upgraded',
      harness: 'claude',
      cwd,
      mode: 'read',
      effective_mode: 'read',
      status: 'succeeded',
      created_at: 1,
      duration_ms: 0
    })
    assert.equal(db.task('upgraded', true)?.status, 'succeeded')
  } finally {
    db.close()
  }
})

for (const success of [true, false])
  test(
    'Windows taskkill ' + (success ? 'success' : 'denial') + ' reports cleanup accurately',
    async () => {
      const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { stdio: 'ignore' })
      await once(child, 'spawn')
      try {
        const helper = new EventEmitter()
        let args: string[] = []
        const launch = (_command: string, flags: string[]) => {
          args = flags
          setImmediate(() => {
            if (success) process.kill(child.pid!, 'SIGKILL')
            helper.emit('close', success ? 0 : 1)
          })
          return helper
        }
        const warning = await stopTree(child, 'win32', {}, 1000, launch as typeof spawn)
        assert.deepEqual(args, ['/PID', String(child.pid), '/T', '/F'])
        assert.equal(child.killed, !success)
        assert.ok(child.exitCode !== null || child.signalCode !== null)
        if (success) assert.equal(warning, undefined)
        else assert.match(warning!, /无法确认后代/)
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill()
      }
    }
  )

for (const close of [false, true])
  test(
    'persist terminal after three failures by ' + (close ? 'close flush' : 'background retry'),
    async (t) => {
      const { cwd } = setup(t)
      const runner = new Runner(),
        peer = new Storage()
      const save = runner.db.save.bind(runner.db)
      let failures = 3
      runner.db.save = (task) => {
        if (task.status === 'succeeded' && failures-- > 0) throw new Error('temporary')
        save(task)
      }
      let closed = false
      try {
        const task = await runner.start({ harness: 'claude', cwd, prompt: 'ok' }).done
        assert.match(task.warning!, /补写/)
        assert.equal(peer.task(task.task_id)?.status, 'running')
        if (close) {
          await runner.close()
          closed = true
        } else {
          const until = Date.now() + 2500
          while (peer.task(task.task_id)?.status === 'running' && Date.now() < until)
            await new Promise((resolve) => setTimeout(resolve, 25))
        }
        assert.equal(peer.task(task.task_id)?.status, 'succeeded')
        assert.equal(peer.task(task.task_id)?.reply, task.reply)
        assert.equal(failures, -1)
      } finally {
        if (!closed) await runner.close()
        peer.close()
      }
    }
  )

test('a live observer detects foreign process death while waiting and preserves committed results', async (t) => {
  const { root, cwd } = setup(t)
  const observer = new Runner()
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import {Storage} from './src/storage/index.ts'
    import {existsSync,writeFileSync} from 'node:fs'
    import {join} from 'node:path'
    const root=process.env.FIXTURE_ROOT,db=new Storage()
    for(const id of ['read','write','queued','winner']){
      const mode=id==='read'?'read':'write'
      db.save({task_id:id,harness:'claude',mode,effective_mode:mode,cwd:join(root,id),
        status:id==='queued'?'queued':'running',created_at:1,duration_ms:0})
    }
    db.worktrees.register('write',{worktree_id:'tree',repo_root:root,worktree_path:join(root,'write'),
      base_commit:'a'.repeat(40),status:'active',changed_files:[],changed_files_total:0,diff_stat:''})
    writeFileSync(join(root,'ready'),'')
    setInterval(()=>{
      if(!existsSync(join(root,'finish'))) return
      db.save({...db.task('winner'),status:'succeeded',reply:'committed'})
      process.exit(7)
    },20)
  `
    ],
    { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true }
  )
  const exit = once(child, 'close')
  try {
    const deadline = Date.now() + 5000
    while (!existsSync(join(root, 'ready')) && Date.now() < deadline) await delay(25)
    assert.ok(existsSync(join(root, 'ready')))
    assert.equal(observer.db.monitorCounts().running, 3)
    assert.equal((await observer.worktrees({ action: 'list' })).worktrees[0].status, 'active')
    const pending = observer.waitForTasks({ task_ids: ['write', 'read', 'queued'], wait_ms: 6000 })
    writeFileSync(join(root, 'finish'), '')
    assert.equal((await exit)[0], 7)
    const tasks = await pending
    assert.deepEqual(
      tasks.map((task) => task.status),
      ['interrupted', 'interrupted', 'interrupted']
    )
    assert.deepEqual(
      tasks.map((task) => task.cleanup_incomplete),
      [true, undefined, undefined]
    )
    assert.equal(observer.db.monitorCounts().running, 0)
    assert.equal(observer.db.task('winner')?.reply, 'committed')
    assert.equal((await observer.cancel('read')).status, 'interrupted')
    assert.ok(observer.db.worktrees.get('tree')?.unsafe)
    assert.throws(
      () =>
        observer.start({ mode: 'write' as const, harness: 'claude', cwd: root, prompt: 'test' }),
      /残余进程/
    )
    assert.equal(
      (await observer.start({ mode: 'write' as const, harness: 'claude', cwd, prompt: 'ok' }).done)
        .status,
      'succeeded'
    )
  } finally {
    if (child.exitCode === null) child.kill()
    await exit
    await observer.close()
  }
})

for (const action of ['start', 'counts', 'cancel', 'trees', 'conflict'])
  test('on-demand owner recovery: ' + action, async (t) => {
    const { cwd } = setup(t)
    const observer = new Runner(),
      owner = new Storage()
    const task: Task = {
      task_id: 'abandoned',
      status: 'running',
      mode: 'write',
      effective_mode: 'write',
      cwd,
      harness: 'claude',
      created_at: 1,
      duration_ms: 0
    }
    owner.save(task)
    if (action === 'trees') {
      owner.save({ ...task, status: 'succeeded' })
      owner.worktrees.register(task.task_id, {
        worktree_id: 'tree',
        repo_root: cwd,
        worktree_path: cwd,
        status: 'active',
        base_commit: 'a'.repeat(40),
        changed_files: [],
        changed_files_total: 0,
        diff_stat: ''
      })
    }
    owner.close()
    try {
      if (action === 'start')
        assert.throws(
          () => observer.start({ cwd, mode: 'write' as const, harness: 'claude', prompt: 'write' }),
          /残余进程/
        )
      if (action === 'counts' || action === 'trees') await delay(320) // passive queries share a 300 ms scan
      if (action === 'counts') assert.equal(observer.db.monitorCounts().running, 0)
      if (action === 'cancel')
        assert.equal((await observer.cancel(task.task_id)).status, 'interrupted')
      if (action === 'conflict')
        assert.throws(() => observer.db.worktrees.writerConflict(cwd), /残余进程/)
      if (action === 'trees') {
        const [tree] = (await observer.worktrees({ action: 'list' })).worktrees
        assert.equal(tree.status, 'retained')
        assert.ok(tree.cleanup_incomplete)
      } else assert.equal(observer.db.task(task.task_id)?.cleanup_incomplete, true)
    } finally {
      await observer.close()
    }
  })

for (const outcome of ['retry', 'journal', 'unwritable', 'memory'])
  test('unpersisted terminal warnings and close: ' + outcome, async (t) => {
    const { root, cwd } = setup(t)
    const db = outcome === 'memory' ? new Storage(':memory:') : new Storage()
    const r = new Runner(db)
    const save = db.save.bind(db)
    let fail = true
    db.save = (task, path) => {
      if (task.status === 'succeeded' && fail) {
        task.warning = 'original diagnostic'
        throw new Error('token=MOCKSECRET')
      }
      save(task, path)
    }
    r.list = async () => []
    const file = join(root, 'db.unpersisted-recovery.jsonl')
    if (outcome === 'unwritable') mkdirSync(file)
    let closed = false
    try {
      const task = await r.start({ harness: 'claude', cwd, prompt: 'token=MOCKSECRET' }).done
      const task_id = task.task_id
      assert.match(task.warning!, /original diagnostic.*补写/)
      for (let i = 0; i < 2; i++) {
        assert.match((await r.waitForTasks({ task_id }))[0].warning!, /original diagnostic.*补写/)
        assert.match((await r.cancel(task_id)).warning!, /original diagnostic.*补写/)
      }
      const view = await snapshot(r, { task_id }, new AbortController().signal)
      assert.match(view.tasks[0].warning!, /补写/)
      assert.match(view.detail!.warning!, /补写/)
      if (outcome === 'retry') {
        fail = false
        const until = Date.now() + 3000
        while (db.task(task_id)?.status === 'running' && Date.now() < until) await delay(30)
        assert.equal((await r.cancel(task_id)).warning, 'original diagnostic')
        assert.equal((await r.waitForTasks({ task_id }))[0].warning, 'original diagnostic')
      }
      const result = await r.close()
      closed = true
      assert.equal(result.unpersisted, outcome === 'retry' ? 0 : 1)
      assert.throws(() => db.task(task_id))
      if (outcome === 'journal') {
        assert.equal(result.fallbackPath, file)
        const raw = readFileSync(file, 'utf8')
        assert.equal(JSON.parse(raw).task_id, task_id)
        assert.doesNotMatch(raw, /MOCKSECRET/)
      } else assert.equal(result.fallbackPath, undefined)
    } finally {
      if (!closed) await r.close()
    }
  })

test('read-only owner check needs no SQLite write lock when all external owners are alive', (t) => {
  const { cwd } = setup(t)
  const owner = new Storage(),
    peer = new Storage(),
    lock = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    owner.save({
      task_id: 'alive',
      harness: 'claude',
      cwd,
      mode: 'read',
      effective_mode: 'read',
      status: 'running',
      created_at: 1,
      duration_ms: 0
    })
    lock.exec('BEGIN IMMEDIATE')
    assert.equal(peer.monitorCounts().running, 1)
  } finally {
    lock.close()
    owner.close()
    peer.close()
  }
})

test('emergency journal includes pending risk and verified removal even without unsaved tasks', async (t) => {
  const { root, cwd } = setup(t)
  const r = new Runner()
  const store = r.db.worktrees
  const summary = {
    worktree_id: 'tree',
    repo_root: root,
    worktree_path: cwd,
    base_commit: 'a'.repeat(40),
    status: 'active' as const,
    changed_files: [],
    changed_files_total: 0,
    diff_stat: ''
  }
  store.register('task', summary)
  const sql = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    sql.exec("UPDATE worktrees SET status='removing'")
    sql.exec(
      "CREATE TRIGGER fail BEFORE UPDATE ON worktrees BEGIN SELECT RAISE(ABORT,'fixture'); END"
    )
    assert.equal(
      store.confirmRemoval(store.get('tree')!, { ...summary, status: 'removed', cleaned_at: 1 }),
      false
    )
    t.mock.method(r.db, 'markWriteRisk', () => {
      throw new Error('database unavailable')
    })
    r['writeRisk']('risk', cwd)('token=MOCKSECRET', undefined)
    const result = await r.close()
    assert.equal(result.unpersisted, 2)
    const text = readFileSync(result.fallbackPath!, 'utf8')
    assert.doesNotMatch(text, /MOCKSECRET/)
    assert.deepEqual(
      text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).kind),
      ['risk', 'removal']
    )
  } finally {
    sql.close()
  }
})

test('foreign recovery failure never gates local reads, unsaved results or cancellation', async (t) => {
  const { root, cwd } = setup(t)
  const r = new Runner(),
    other = new Storage(),
    sql = new DatabaseSync(r.db.path)
  const input = { mode: 'write' as const, harness: 'claude' as const, cwd, prompt: 'hang' }
  try {
    const job = r.start(input)
    const deadline = Date.now() + 5000
    while (!existsSync(join(root, 'pid')) && Date.now() < deadline) await delay(20)
    assert.ok(existsSync(join(root, 'pid')))
    const task: Task = {
      task_id: 'foreign',
      harness: 'claude',
      cwd,
      mode: 'read',
      effective_mode: 'read',
      status: 'running',
      created_at: 1,
      duration_ms: 0
    }
    other.save(task)
    other.save({ ...task, task_id: 'committed', status: 'succeeded' })
    other.close()
    sql.exec(`CREATE TRIGGER fail_recovery BEFORE UPDATE ON tasks WHEN NEW.status IN ('interrupted','cancelled')
      BEGIN SELECT RAISE(ABORT,'recovery failure'); END`)
    assert.throws(() => r.db.recover(), /recovery failure/)
    const scans = t.mock.method(r.db, 'reconcileDeadOwners')
    const local = { task_id: job.task_id }
    assert.equal((await r.waitForTasks(local))[0].status, 'running')
    const cancelled = await r.cancel(job.task_id)
    assert.equal(cancelled.status, 'cancelled')
    assert.match(cancelled.warning!, /补写/)
    assert.match((await r.cancel(job.task_id)).warning!, /补写/)
    assert.match((await r.waitForTasks(local))[0].warning!, /补写/)
    assert.equal(scans.mock.callCount(), 0)
    assert.equal((await r.cancel('committed')).status, 'succeeded')
    await delay(320)
    const rows = await r.waitForTasks({})
    assert.equal(rows.find((row) => row.task_id === job.task_id)?.status, 'cancelled')
    assert.throws(() => r.start(input), /恢复失败|recovery failure/)
    assert.throws(() => r.worktrees({ action: 'prune', all_repos: true }), /recovery failure/)
    assert.equal(r.db.task('foreign')?.status, 'running')
  } finally {
    sql.exec('DROP TRIGGER IF EXISTS fail_recovery')
    sql.close()
    await r.close()
  }
})

test('another live Worker on the same PID owns its writer until it submits the terminal state', async (t) => {
  const { cwd } = setup(t)
  const code = `
    import {parentPort,workerData} from 'node:worker_threads'
    const {Storage}=await import(workerData.module)
    const db=new Storage()
    const task={task_id:'worker',harness:'claude',cwd:workerData.cwd,mode:'write',effective_mode:'write',
      status:'running',created_at:1,duration_ms:0}
    db.save(task)
    parentPort.postMessage(db.owner)
    parentPort.once('message',()=>{
      db.save({...task,status:'succeeded',reply:'worker finished'})
      db.close()
    })
  `
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
    workerData: { cwd, module: new URL('../src/storage/index.ts', import.meta.url).href }
  })
  try {
    const [owner] = await once(worker, 'message')
    assert.equal(owner.split(':')[0], String(process.pid))
    const r = new Runner()
    try {
      r.db.recover()
      const task = r.db.task('worker')!
      assert.equal(task.status, 'running')
      assert.ok(!task.cleanup_incomplete)
      assert.throws(
        () => r.start({ mode: 'write' as const, harness: 'claude', cwd, prompt: 'conflict' }),
        /其他宿主/
      )
      const exit = once(worker, 'exit')
      worker.postMessage('finish')
      assert.equal((await exit)[0], 0)
      assert.equal(r.db.task('worker')?.reply, 'worker finished')
      assert.ok(!r.db.task('worker')?.cleanup_incomplete)
    } finally {
      await r.close()
    }
  } finally {
    await worker.terminate()
  }
})

for (const suffix of [null, '', '-wal', '-shm'])
  test(
    'emergency path isolates custom SQLite filename and rejects aliases ' + suffix,
    async (t) => {
      const { root } = setup(t)
      const path = join(root, 'unpersisted-recovery.jsonl')
      const db = new Storage(path),
        r = new Runner(db)
      const journal = path + '.unpersisted-recovery.jsonl'
      const warnings = t.mock.method(console, 'error', () => {})
      let closed = false
      try {
        const key = { harness: 'claude' as const, session_key: 'token=MOCKSECRET', cwd: root }
        const lease = db.acquire(key)
        db.release = () => {
          throw new Error('release unavailable')
        }
        assert.equal(db.finishLease(lease), false)
        if (suffix !== null) linkSync(path + suffix, journal)
        const result = await r.close()
        closed = true
        assert.equal(result.unpersisted, 1)
        assert.throws(() => db.monitorCounts())
        if (suffix === null) {
          assert.equal(result.fallbackPath, journal)
          const data = readFileSync(journal, 'utf8')
          assert.doesNotMatch(data, /MOCKSECRET/)
          assert.equal(JSON.parse(data).count, 1)
        } else {
          assert.equal(result.fallbackPath, undefined)
          assert.ok(warnings.mock.calls.some((call) => String(call.arguments[0]).includes('冲突')))
          assert.ok(!readFileSync(journal).includes('lease-release'))
        }
        const check = new DatabaseSync(path)
        try {
          assert.equal(check.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
        } finally {
          check.close()
        }
      } finally {
        if (!closed) await r.close()
      }
    }
  )
