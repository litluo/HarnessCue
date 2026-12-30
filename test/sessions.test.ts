import { writeFile, rm } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'
import { persistSessions, resolveEphemeral } from '../src/runner/environment.ts'
import { Runner } from '../src/runner/index.ts'
import { scratch } from '../src/runner/scratch.ts'
import { harnessAdapter } from '../src/adapters/registry.ts'

const model = 'claude-sonnet-4-6'
const base = { harness: 'claude' as const, session_key: 'shared', model, effort: 'low' }

test('never replay writes on ambiguous missing-session diagnostics, including success and tools', async (t) => {
  const { root, cwd } = setup(t)
  const r = new Runner()
  const run = (prompt: string) => r.start({ ...base, cwd, prompt, mode: 'write' }).done
  try {
    assert.equal((await run('start')).status, 'succeeded')
    assert.ok(r.db.sessions().length)
    assert.equal((await run('misleading')).status, 'succeeded')
    assert.equal((await run('side-effect')).status, 'failed')
    assert.match((await run('expired')).error!, /未自动重试/)
    assert.deepEqual(r.db.sessions(), [])
    assert.equal(
      readFileSync(join(root, 'invocations'), 'utf8'),
      'start\nmisleading\nside-effect\nexpired\n'
    )
  } finally {
    await r.close()
  }
})

test('missing read retries repeat the preflight and reject changed isolation', async (t) => {
  const { root, cwd } = setup(t)
  const r = new Runner()
  const run = (prompt: string) => r.start({ ...base, cwd, mode: 'read', prompt }).done
  try {
    await run('start')
    assert.equal((await run('ambiguous')).status, 'failed')
    const adapter = harnessAdapter('claude')
    const check = adapter.preflightRead!
    const probe = t.mock.fn((workspace: string, actual: string) => {
      if (readFileSync(join(root, 'invocations'), 'utf8').includes('expired'))
        process.env.CLAUDE_CONFIG_DIR = cwd
      check(workspace, actual)
    })
    adapter.preflightRead = probe
    t.after(() => {
      adapter.preflightRead = check
    })
    assert.match((await run('expired')).error!, /CLAUDE_CONFIG_DIR/)
    assert.ok(probe.mock.callCount() >= 2)
    assert.equal(readFileSync(join(root, 'invocations'), 'utf8'), 'start\nambiguous\nexpired\n')
  } finally {
    await r.close()
  }
})

test('unknown effective model never resumes or persists the input alias', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner()
  const input = { ...base, cwd, prompt: 'test', model: 'sonnet' }
  try {
    r.db.bind({
      ...base,
      cwd,
      mode: 'write',
      nativeSessionId: 'old',
      model: 'sonnet',
      requestedModel: 'sonnet',
      requestedEffort: 'low',
      updated_at: 1
    })
    const adapter = harnessAdapter('claude'),
      original = adapter.resolveSessionIdentity
    adapter.resolveSessionIdentity = async () => ({ model: null, effort: null })
    t.after(() => {
      adapter.resolveSessionIdentity = original
    })
    const task = await r.start(input).done
    assert.equal(task.resumed, false)
    assert.equal(JSON.parse(task.reply!).resume, null)
    assert.deepEqual(r.db.sessions(), [])
  } finally {
    await r.close()
  }
})

test('two hosts share leases, reset generations, ownership errors and bounded remote waits', async (t) => {
  const { cwd } = setup(t)
  const a = new Runner()
  const input = { ...base, cwd, mode: 'read' as const, prompt: 'slow' }
  const first = a.start(input)
  const b = new Runner()
  try {
    assert.equal(b.db.task(first.task_id)?.status, 'running')
    await assert.rejects(b.cancel(first.task_id), /其他服务实例/)
    assert.match((await b.start(input).done).error!, /占用/)
    assert.equal(b.resetSessions({ session_key: 'shared' }), 1)
    const [remote] = await b.waitForTasks({ task_id: first.task_id, wait_ms: 5000 })
    assert.equal(remote.status, 'succeeded')
    assert.deepEqual(b.db.sessions(), [])
    const current = await b.start(input).done
    assert.equal(current.status, 'succeeded', current.error)
    assert.equal(a.db.sessions()[0].nativeSessionId, JSON.parse(current.reply!).session_id)
    const key = { session_key: 'shared', harness: base.harness, cwd }
    const old = a.db.acquire(key)
    b.resetSessions(key)
    const latest = b.db.acquire(key)
    assert.equal(a.db.release(old, old.previous), false)
    assert.equal(b.db.release(latest, null), true)
    assert.deepEqual(a.db.sessions(), [])
  } finally {
    await a.close()
    await b.close()
  }
})

test('stable scratch recovers a dead owner, refuses live or missing metadata', async (t) => {
  const { cwd } = setup(t)
  const key = 'test-' + cwd
  const first = await scratch(cwd, key)
  const marker = join(first.dir, '.harnesscue-owner.json')
  const original = readFileSync(marker, 'utf8')
  await assert.rejects(scratch(cwd, key))
  unlinkSync(marker)
  const file = join(first.dir, 'retain')
  writeFileSync(file, 'original')
  await assert.rejects(scratch(cwd, key))
  assert.ok(existsSync(file))
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await once(dead, 'close')
  writeFileSync(marker, JSON.stringify({ ...JSON.parse(original), pid: dead.pid }))
  const second = await scratch(cwd, key)
  try {
    assert.equal(second.dir, first.dir)
    assert.ok(!existsSync(file))
    await assert.rejects(first.dispose())
  } finally {
    await second.dispose()
  }
})

for (const failures of [1, 3])
  test('lease release self-heals after ' + failures + ' failed attempts', async (t) => {
    const { cwd } = setup(t)
    const r = new Runner()
    const release = r.db.release.bind(r.db)
    let attempts = 0
    r.db.release = (lease, next) => {
      if (++attempts <= failures) throw new Error('busy')
      return release(lease, next)
    }
    const input = { ...base, cwd, prompt: 'ok' }
    try {
      const first = await r.start(input).done
      assert.equal(attempts, Math.min(3, failures + 1))
      const second = await r.start(input).done
      assert.ok(second.resumed, second.error)
      assert.equal(JSON.parse(second.reply!).resume, JSON.parse(first.reply!).session_id)
    } finally {
      await r.close()
    }
  })

test('late release never overwrites a replacement lease after foreign reset', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner(),
    peer = new Runner()
  const key = { harness: base.harness, session_key: base.session_key, cwd }
  const release = r.db.release.bind(r.db)
  try {
    r.db.release = () => {
      throw new Error('busy')
    }
    await r.start({ ...base, cwd, prompt: 'ok' }).done
    peer.resetSessions(key)
    const replacement = peer.db.acquire(key)
    r.db.release = release
    r.db.flushLeases()
    assert.throws(() => r.db.acquire(key), /占用/)
    assert.ok(peer.db.release(replacement, null))
    assert.deepEqual(r.db.sessions(), [])
  } finally {
    await r.close()
    await peer.close()
  }
})

test('atomic scratch publication survives metadata failure and busy quarantined directory', async (t) => {
  const { cwd } = setup(t)
  const key = 'busy-' + cwd
  await assert.rejects(
    scratch(cwd, key, {
      rm,
      writeFile: async () => {
        throw new Error('metadata')
      }
    }),
    /metadata/
  )
  const first = await scratch(cwd, key)
  const marker = join(first.dir, '.harnesscue-owner.json')
  const old = JSON.parse(readFileSync(marker, 'utf8'))
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await once(child, 'close')
  writeFileSync(marker, JSON.stringify({ ...old, pid: child.pid }))
  writeFileSync(join(first.dir, '.reclaim-' + old.owner), 'stale')
  let isolated = ''
  const second = await scratch(cwd, key, {
    writeFile,
    rm: async (path) => {
      isolated = String(path)
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
  })
  try {
    assert.ok(isolated.startsWith(first.dir + '.reclaim-'))
    assert.equal(second.dir, first.dir)
    assert.ok(existsSync(isolated))
    await second.dispose()
    const third = await scratch(cwd, key)
    await third.dispose()
  } finally {
    if (
      isolated.startsWith(first.dir + '.reclaim-') &&
      JSON.parse(readFileSync(join(isolated, '.harnesscue-owner.json'), 'utf8')).owner === old.owner
    )
      await rm(isolated, { recursive: true, force: true })
  }
})

test('idle owner retries a failed release so a second host can resume the session', async (t) => {
  const { cwd } = setup(t)
  const a = new Runner(),
    b = new Runner()
  const release = a.db.release.bind(a.db)
  let attempts = 0
  a.db.release = (lease, next) => {
    if (++attempts <= 3) throw new Error('busy')
    return release(lease, next)
  }
  try {
    const first = await a.start({ ...base, cwd, prompt: 'first' }).done
    assert.equal(attempts, 3)
    assert.match(first.warning!, /租约/)
    // Only the timer can touch A after the first turn.
    const deadline = Date.now() + 2500
    while (attempts === 3 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(attempts, 4)
    const second = await b.start({ ...base, cwd, prompt: 'second' }).done
    assert.equal(second.resumed, true, second.error)
    assert.equal(JSON.parse(second.reply!).resume, JSON.parse(first.reply!).session_id)
  } finally {
    await a.close()
    await b.close()
  }
})

test('native persistence defaults, overrides, keyed locks and read safeguards', async (t) => {
  assert.equal(persistSessions({}), 'auto')
  for (const value of ['', 'sometimes', 'true'])
    assert.throws(
      () => persistSessions({ HARNESSCUE_PERSIST_SESSIONS: value }),
      /HARNESSCUE_PERSIST_SESSIONS/
    )
  const { cwd, root } = setup(t)
  env(t, 'HARNESSCUE_PERSIST_SESSIONS', 'invalid')
  const r = new Runner({ readOnly: true })
  const input = { harness: 'claude' as const, cwd, prompt: 'ok', model }
  try {
    assert.throws(() => r.start(input), /HARNESSCUE_PERSIST_SESSIONS/)
    assert.equal(resolveEphemeral({ ephemeral: false }, true), true)
    assert.equal(resolveEphemeral({ ephemeral: false }, false), false)
    for (const policy of ['auto', 'always', 'never']) {
      process.env.HARNESSCUE_PERSIST_SESSIONS = policy
      for (const session_key of [undefined, 'review']) {
        const expected = policy === 'never' || (policy === 'auto' && !session_key)
        assert.equal(resolveEphemeral({ session_key }, false), expected)
        for (const ephemeral of [true, false])
          assert.equal(resolveEphemeral({ session_key, ephemeral }, false), ephemeral)
      }
    }
    const run = async (session_key?: string, ephemeral?: boolean) => {
      const result = await r.start({ ...input, session_key, ephemeral }).done
      assert.equal(result.status, 'succeeded', result.error)
      return JSON.parse(result.reply!).args.includes('--no-session-persistence')
    }
    const lease = t.mock.method(r.db, 'acquire')
    assert.equal(await run('review'), true)
    assert.equal(lease.mock.callCount(), 0)
    assert.equal(await run('review', false), false)
    assert.equal(lease.mock.callCount(), 1)
    process.env.HARNESSCUE_PERSIST_SESSIONS = 'always'
    assert.equal(await run(), false)
    assert.equal(await run(undefined, true), true)
    assert.equal(lease.mock.callCount(), 1)
    const unsafe = await r.start({ ...input, cwd: root }).done
    assert.match(unsafe.error!, /工作区/)
  } finally {
    await r.close()
  }
})
