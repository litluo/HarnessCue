import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { deadProcess } from '../src/storage/owner.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, watch, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setup } from './helpers.ts'
import { Storage } from '../src/storage/index.ts'
import { Runner } from '../src/runner/index.ts'
import { executeTool } from '../src/mcp/tools.ts'
import { delegation } from '../src/runner/environment.ts'

test('depth guard rejects malformed and exhausted budgets', () => {
  assert.throws(() => delegation({ HARNESSCUE_DEPTH: '1' }), /MAX_DEPTH/)
  assert.throws(() => delegation({ HARNESSCUE_DEPTH: '-1' }))
  assert.throws(() => delegation({ HARNESSCUE_MAX_DEPTH: '0' }))
  assert.equal(
    delegation({ HARNESSCUE_DEPTH: '2', HARNESSCUE_MAX_DEPTH: '3' }).HARNESSCUE_DEPTH,
    '3'
  )
})

test('SQLite restarts interrupt only pending tasks and retain session keys', (t) => {
  const { cwd } = setup(t)
  let db = new Storage()
  for (const status of ['queued', 'running', 'failed'] as const)
    db.save({
      task_id: status,
      mode: 'text',
      effective_mode: 'text',
      harness: 'claude',
      cwd,
      status,
      created_at: Date.now(),
      duration_ms: 0
    })
  db.bind({
    session_key: 'one',
    harness: 'claude',
    mode: 'text',
    cwd,
    nativeSessionId: 'abc',
    model: null,
    effort: null,
    requestedModel: null,
    requestedEffort: null,
    updated_at: 1
  })
  db.close()
  db = new Storage()
  assert.deepEqual(
    db.tasks().map((t) => t.status),
    ['failed', 'interrupted', 'interrupted']
  )
  assert.equal(db.sessions({ cwd })[0].nativeSessionId, 'abc')
  assert.equal(db.reset({ harness: 'dsh' }), 0)
  assert.equal(db.reset({ session_key: 'one' }), 1)
  db.close()
})

test('native session reuse, changed selection, stale handle retry, ephemeral and mode isolation', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner()
  try {
    const run = async (
      prompt: string,
      model = 'claude-sonnet-4-6',
      effort = 'low',
      ephemeral = false
    ) => {
      const task = await r.start({
        harness: 'claude',
        cwd,
        prompt,
        mode: 'read',
        session_key: 'x',
        model,
        effort,
        ephemeral
      }).done
      assert.equal(task.status, 'succeeded', task.error)
      assert.doesNotMatch(JSON.stringify(task), /hidden/)
      assert.equal(task.usage?.inputTokens, 4)
      return JSON.parse(task.reply!)
    }
    const first = await run('hello')
    assert.equal(first.cwd, cwd)
    assert.equal(first.depth, '1')
    assert.equal(first.git, undefined)
    assert.equal(first.db, undefined)
    assert.equal((await run('second')).resume, first.session_id)
    assert.equal((await run('temporary', 'claude-sonnet-4-6', 'low', true)).resume, null)
    assert.equal(r.db.sessions()[0].nativeSessionId, first.session_id)
    assert.equal((await run('changed', 'claude-opus-4-6')).resume, null)
    assert.equal((await run('effort', 'claude-opus-4-6', 'high')).resume, null)
    const stale = r.db.sessions()[0].nativeSessionId
    const fresh = await run('expired', 'claude-opus-4-6', 'high')
    assert.notEqual(fresh.session_id, stale)
    assert.equal(r.db.sessions()[0].nativeSessionId, fresh.session_id)
    const text = await r.start({
      harness: 'claude',
      cwd,
      mode: 'text',
      session_key: 'x',
      prompt: 'hi'
    }).done
    assert.equal(text.resumed, false)
    assert.notEqual(JSON.parse(text.reply!).cwd, cwd)
  } finally {
    await r.close()
  }
})

test('queue, event wait, failure, timeout, cancellation and process-tree cleanup', {
  timeout: 15000
}, async (t) => {
  const { root, cwd } = setup(t)
  const r = new Runner()
  const start = (prompt: string, timeout_sec = 0) =>
    r.start({ mode: 'write' as const, harness: 'claude', cwd, prompt, timeout_sec })
  try {
    const slow = start('slow'),
      pending = start('pending')
    const [queued] = await r.waitForTasks({ task_id: pending.task_id })
    assert.equal(queued.status, 'queued')
    assert.equal((await r.cancel(pending.task_id)).status, 'cancelled')
    const [result] = await r.waitForTasks({
      task_id: slow.task_id,
      wait_ms: 30000,
      include_activity: true
    })
    assert.equal(result.status, 'succeeded', result.error)
    assert.ok(result.activity?.some((e) => e.kind === 'thinking'))
    assert.equal((await start('fail').done).status, 'failed')
    const pid = join(root, 'pid')
    const watcher = watch(root)
    const ready = new Promise<void>((resolve) =>
      watcher.on('change', () => {
        if (existsSync(pid) && readFileSync(pid, 'utf8')) resolve()
      })
    )
    const hanging = start('tree')
    try {
      await Promise.race([ready, hanging.done.then((task) => assert.fail(task.error))])
    } finally {
      watcher.close()
    }
    const { pids, parent }: { pids: number[]; parent: number } = JSON.parse(
      readFileSync(pid, 'utf8')
    )
    const direct = parent === process.pid ? pids[0] : parent
    assert.equal(pids.length, 2)
    try {
      assert.ok(
        pids.every((id) => !deadProcess(id)),
        'both fixture processes must be live before cancellation'
      )
      const waiting = start('same-directory')
      const cancelled = await r.cancel(hanging.task_id)
      assert.equal(cancelled.status, 'cancelled')
      if (cancelled.cleanup_incomplete) {
        const rejected = await waiting.done
        assert.equal(rejected.status, 'failed')
        assert.match(rejected.error!, new RegExp(hanging.task_id + '.*PID ' + direct))
        assert.throws(
          () =>
            r.start({
              mode: 'write' as const,
              harness: 'claude',
              cwd: join(cwd, '..', 'workspace'),
              prompt: 'again'
            }),
          /人工核实残余进程/
        )
        assert.doesNotMatch(readFileSync(join(root, 'invocations'), 'utf8'), /same-directory/)
        assert.match(cancelled.warning!, /后代.*工作区/)
        assert.match(cancelled.error!, /未确认/)
        assert.equal(r.db.task(hanging.task_id)?.cleanup_incomplete, true)
        // Job objects may reap descendants even if taskkill reported access denied.
        assert.ok(deadProcess(direct), 'fallback must stop the directly spawned process')
        t.diagnostic(
          deadProcess(pids[1])
            ? 'Worker already exited despite taskkill failure'
            : 'Worker survived fallback and needs test cleanup'
        )
      } else {
        assert.equal(cancelled.warning, undefined)
        assert.equal((await waiting.done).status, 'succeeded')
        assert.equal((await start('again').done).status, 'succeeded')
        const deadline = Date.now() + 1500
        while (pids.some((id) => !deadProcess(id)) && Date.now() < deadline) await delay(25)
        assert.ok(pids.every(deadProcess), 'native tree termination must kill the worker')
      }
    } finally {
      for (const id of pids)
        if (!deadProcess(id))
          try {
            process.kill(id, 'SIGKILL')
          } catch {}
      const deadline = Date.now() + 1500
      while (pids.some((id) => !deadProcess(id)) && Date.now() < deadline) await delay(25)
      assert.ok(pids.every(deadProcess), 'fixture cleanup')
    }
    for (const mode of ['read', 'text'] as const) {
      const result = await r.start({ harness: 'claude', cwd, prompt: 'safe', mode }).done
      assert.equal(result.status, 'succeeded', result.error)
    }
    const other = join(root, 'other')
    mkdirSync(other)
    const timeout = await r.start({
      mode: 'write' as const,
      harness: 'claude',
      cwd: other,
      prompt: 'hang',
      timeout_sec: 1
    }).done
    assert.match(timeout.error!, /超时/)
    if (timeout.cleanup_incomplete)
      assert.throws(
        () => r.start({ mode: 'write' as const, harness: 'claude', cwd: other, prompt: 'again' }),
        /残余进程/
      )
  } finally {
    await r.close()
  }
})

test('reset fences live session writes and shutdown interrupts queued and running tasks', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner()
  const input = {
    harness: 'claude' as const,
    cwd,
    prompt: 'slow',
    model: 'claude-sonnet-4-6',
    effort: 'low',
    session_key: 'shared'
  }
  const first = r.start(input)
  r.resetSessions({ session_key: 'shared' })
  assert.equal((await first.done).status, 'succeeded')
  assert.equal(r.db.sessions().length, 0)
  const running = r.start(input),
    queued = r.start(input)
  await r.close()
  assert.equal((await running.done).status, 'interrupted')
  assert.equal((await queued.done).status, 'interrupted')
  const db = new Storage()
  assert.equal(db.tasks().filter((task) => task.status === 'interrupted').length, 2)
  db.close()
})

for (const [flag, effort, accepted] of [
  ['--effort', 'medium', true],
  ['--reasoning-effort', 'high', true],
  ['--effort', 'max', false],
  [null, 'low', false]
] as const)
  test(
    'Copilot ' +
      (flag ?? 'without effort flag') +
      ' ' +
      (accepted ? 'accepts ' : 'rejects ') +
      effort,
    async (t) => {
      const { root, cwd } = setup(t)
      const help = flag ? '  ' + flag + ' <level>  (choices: low, medium, high)' : '  --silent'
      for (const [key, value] of [
        ['HARNESSCUE_ENTRY_COPILOT', process.env.HARNESSCUE_ENTRY_CLAUDE!],
        ['FIXTURE_COPILOT', help]
      ]) {
        const old = process.env[key]
        process.env[key] = value
        t.after(() => {
          if (old === undefined) delete process.env[key]
          else process.env[key] = old
        })
      }
      const r = new Runner()
      try {
        const task = await r.start({
          harness: 'copilot',
          mode: 'text',
          prompt: 'review',
          cwd,
          effort
        }).done
        const [entry] = await r.list({ harness: 'copilot' })
        assert.equal(entry.capabilities.supportsEffort, Boolean(flag))
        assert.equal(entry.capabilities.supportsWrite, false)
        assert.equal(entry.copilotEffortFlag, flag ?? undefined)
        assert.deepEqual(entry.cliEfforts, flag ? ['low', 'medium', 'high'] : [])
        if (accepted) {
          assert.equal(task.status, 'succeeded', task.error)
          const { args } = JSON.parse(task.reply!)
          assert.deepEqual(args.slice(-2), [flag, effort])
          assert.ok(args.includes('--disable-builtin-mcps') && args.includes('--deny-tool=*'))
        } else {
          assert.equal(task.status, 'failed')
          assert.match(task.error!, /effort/)
          assert.ok(!existsSync(join(root, 'invocations')))
        }
      } finally {
        await r.close()
      }
    }
  )

test('unsupported workspace reads use isolated text, depth exhaustion creates no task', async (t) => {
  const { cwd } = setup(t)
  const previous = process.env.HARNESSCUE_ENTRY_COPILOT
  process.env.HARNESSCUE_ENTRY_COPILOT = process.env.HARNESSCUE_ENTRY_CLAUDE
  const allow = process.env.COPILOT_ALLOW_ALL
  process.env.COPILOT_ALLOW_ALL = 'true'
  process.env.FIXTURE_COPILOT = '1'
  const r = new Runner()
  try {
    const input = {
      harness: 'copilot' as const,
      cwd,
      prompt: 'review',
      allow_fallback: true,
      mode: 'read' as const
    }
    process.env.HARNESSCUE_DEPTH = '1'
    assert.throws(() => r.start(input), /MAX_DEPTH/)
    assert.deepEqual(r.db.tasks(), [])
    process.env.HARNESSCUE_DEPTH = '0'
    const implicit = { harness: input.harness, prompt: input.prompt, cwd }
    assert.throws(() => r.start({ ...implicit, mode: 'read' }), /工作区只读.*allow_fallback/)
    assert.throws(() => r.start({ ...implicit, allow_fallback: false }), /工作区只读/)
    assert.deepEqual(r.db.tasks(), [])
    await assert.rejects(
      executeTool(r, 'harness_ask', { ...implicit, mode: 'read' }, r.shutdownSignal),
      /工作区只读/
    )
    const ask = await executeTool(r, 'harness_ask', implicit, r.shutdownSignal)
    assert.ok('degraded' in ask && ask.degraded && ask.effective_mode === 'text')
    const fallback = r.start(implicit)
    assert.equal(fallback.degraded, true)
    assert.match(fallback.warning!, /无法直接读取目标目录/)
    assert.equal((await fallback.done).degraded, true)
    const job = r.start(input)
    assert.equal(job.requested_mode, 'read')
    assert.equal(job.effective_mode, 'text')
    assert.equal(job.degraded, true)
    const result = await job.done
    assert.equal(r.db.task(job.task_id)?.degraded, true)
    assert.equal(result.status, 'succeeded', result.error)
    assert.equal(result.effective_mode, 'text')
    const reply = JSON.parse(result.reply!)
    assert.equal(reply.allow, undefined)
    assert.notEqual(reply.cwd, cwd)
    assert.ok(reply.args.includes('--deny-tool=*'))
    assert.ok(!existsSync(reply.cwd))
  } finally {
    if (allow === undefined) delete process.env.COPILOT_ALLOW_ALL
    else process.env.COPILOT_ALLOW_ALL = allow
    delete process.env.FIXTURE_COPILOT
    if (previous) process.env.HARNESSCUE_ENTRY_COPILOT = previous
    else delete process.env.HARNESSCUE_ENTRY_COPILOT
    await r.close()
  }
})

test('blocked writes cover ancestors and descendants at admission, dispatch and launch', async (t) => {
  const { root, cwd } = setup(t)
  const child = join(cwd, 'child'),
    sibling = cwd + '-other'
  mkdirSync(child)
  mkdirSync(sibling)
  const r = new Runner()
  const write = (cwd: string) =>
    r.start({ mode: 'write' as const, harness: 'claude', cwd, prompt: 'write' })
  try {
    const preparing = write(child)
    const queued = [write(root), write(child)]
    // Simulate incomplete cleanup during discovery, independently of OS kill permissions.
    r['blockedWrites'].set(cwd, 'cleanup incomplete')
    for (const path of [root, child]) assert.throws(() => write(path), /cleanup incomplete/)
    for (const job of [preparing, ...queued]) {
      const task = await job.done
      assert.equal(task.status, 'failed')
      assert.equal(task.error, 'cleanup incomplete')
    }
    assert.ok(!existsSync(join(root, 'invocations')))
    assert.equal((await write(sibling).done).status, 'succeeded')
    for (const mode of ['read', 'text'] as const) {
      const task = await r.start({ harness: 'claude', cwd: child, mode, prompt: 'safe' }).done
      assert.equal(task.status, 'succeeded', task.error)
    }
  } finally {
    await r.close()
  }
})

test('confirmed cancellation leaves the directory writable', async (t) => {
  const { root, cwd } = setup(t)
  const r = new Runner()
  const input = { mode: 'write' as const, harness: 'claude' as const, cwd, prompt: 'hang' }
  const file = join(root, 'pid')
  let worker = 0
  try {
    const job = r.start(input)
    const deadline = Date.now() + 4000
    while (!worker && Date.now() < deadline) {
      if (existsSync(file)) worker = Number(readFileSync(file, 'utf8'))
      if (!worker) await delay(20)
    }
    assert.ok(worker > 0)
    if (process.platform === 'win32') {
      // Simulate a successful taskkill in restricted hosts, terminating the actual fixture and wrapper.
      const spawn = cp.spawn
      const mock = t.mock.method(
        cp,
        'spawn',
        (command: string, args: string[], options: cp.SpawnOptions) => {
          if (!command.endsWith('taskkill.exe')) return spawn(command, args, options)
          const direct = Number(args[1])
          for (const pid of new Set([direct, worker]))
            if (!deadProcess(pid)) process.kill(pid, 'SIGKILL')
          return spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
        }
      )
      syncBuiltinESMExports()
      t.after(() => {
        mock.mock.restore()
        syncBuiltinESMExports()
      })
    }
    const cancelled = await r.cancel(job.task_id)
    assert.equal(cancelled.status, 'cancelled')
    assert.ok(!cancelled.cleanup_incomplete)
    assert.equal((await r.start({ ...input, prompt: 'next' }).done).status, 'succeeded')
  } finally {
    if (worker && !deadProcess(worker)) process.kill(worker, 'SIGKILL')
    await r.close()
  }
})

test('only explicit positive total timeouts schedule a deadline and stored prompts are bounded', async (t) => {
  setup(t)
  const r = new Runner()
  try {
    const prompt = 'password=SECRET\n' + '😀'.repeat(17000)
    for (const options of [{}, { timeout_sec: 0 }, { timeout_sec: 123 }]) {
      const { task_id, done } = r.start({ harness: 'claude', prompt, ...options })
      const job = r['jobs'].get(task_id)!
      assert.equal(!!job.timer, !!options.timeout_sec)
      assert.equal(job.input.prompt, prompt)
      const saved = r.db.task(task_id)!.prompt!
      assert.equal([...saved].length, 16384)
      assert.ok(saved.endsWith('😀…'))
      assert.doesNotMatch(saved, /SECRET/)
      assert.ok(!('prompt' in (await r.waitForTasks({ task_id }))[0]))
      assert.ok(!('prompt' in (await r.cancel(task_id))))
      await done
    }
    const response = await executeTool(
      r,
      'harness_ask',
      { harness: 'claude', prompt: 'hello' },
      r.shutdownSignal
    )
    assert.ok(!('prompt' in response))
  } finally {
    await r.close()
  }
})
