import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync } from 'node:fs'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'
import { Runner } from '../src/runner/index.ts'
import { codexTransport, idleTimeout } from '../src/runner/environment.ts'
import { tools, valid } from '../src/mcp/schema.ts'

test('idle limits and transport settings are strict, explicit 0 disables the default', async (t) => {
  const { cwd } = setup(t)
  assert.equal(idleTimeout(undefined, {}), 0)
  assert.equal(idleTimeout(0, { HARNESSCUE_IDLE_TIMEOUT_SEC: '5' }), 0)
  assert.equal(codexTransport({}), 'exec')
  for (const value of ['-1', '1.5', '2147484', 'bad', ''])
    assert.throws(
      () => idleTimeout(undefined, { HARNESSCUE_IDLE_TIMEOUT_SEC: value }),
      /IDLE_TIMEOUT/
    )
  for (const tool of tools.filter((t) =>
    ['harness_ask', 'harness_run', 'harness_start'].includes(t.name)
  )) {
    for (const idle_timeout_sec of [0, 1, 2147483, -1, 1.5, 2147484]) {
      const args = { harness: 'codex', prompt: 'ok', cwd, idle_timeout_sec }
      assert.equal(valid(tool.inputSchema, args), [0, 1, 2147483].includes(idle_timeout_sec))
    }
  }
  env(t, 'HARNESSCUE_CODEX_TRANSPORT', 'unsupported')
  const r = new Runner()
  try {
    assert.throws(() => r.start({ harness: 'codex', cwd, prompt: 'test' }), /CODEX_TRANSPORT/)
    assert.equal((await r.start({ harness: 'claude', cwd, prompt: 'ok' }).done).status, 'succeeded')
    env(t, 'HARNESSCUE_IDLE_TIMEOUT_SEC', '-1')
    assert.throws(() => r.start({ harness: 'claude', cwd, prompt: 'ok' }), /IDLE_TIMEOUT/)
  } finally {
    await r.close()
  }
})

test('exec idle resets on raw chunks, distinguishes total timeout and preserves first cancellation', async (t) => {
  const { cwd } = setup(t)
  env(t, 'HARNESSCUE_IDLE_TIMEOUT_SEC', '1')
  env(t, 'FIXTURE_STREAM', '1')
  const r = new Runner()
  const input = { harness: 'claude' as const, cwd, mode: 'read' as const }
  try {
    const silent = await r.start({ ...input, prompt: 'hang' }).done
    assert.equal(silent.status, 'failed')
    assert.match(silent.error!, /空闲超时/)
    for (const args of [{ prompt: 'busy' }, { prompt: 'silent', idle_timeout_sec: 0 }]) {
      const task = await r.start({ ...input, ...args }).done
      assert.equal(task.status, 'succeeded', task.error)
    }
    const total = await r.start({ ...input, prompt: 'busy', timeout_sec: 1 }).done
    assert.match(total.error!, /任务超时/)
    assert.doesNotMatch(total.error!, /空闲/)
    const job = r.start({ ...input, prompt: 'hang', timeout_sec: 3 })
    await delay(300)
    assert.ok(existsSync(process.env.FIXTURE_PID!))
    assert.equal((await r.cancel(job.task_id)).status, 'cancelled')
  } finally {
    await r.close()
  }
})
