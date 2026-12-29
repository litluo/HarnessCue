import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync, mkdirSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { fixture, remove } from './worktree-fixture.ts'
import { Runner } from '../src/runner/index.ts'
import { git, GitStopped } from '../src/runner/worktree-git.ts'

// Replace only the selected Git subprocess. A real sleeper makes the stop/exit ordering observable.
function stall(t: TestContext, command: string) {
  const spawn = cp.spawn,
    kill = process.kill
  let child: cp.ChildProcess | undefined,
    attempts = 0
  const mock = t.mock.method(
    cp,
    'spawn',
    (binary: string, args: string[], options: cp.SpawnOptions) => {
      if (binary === 'git' && args.includes(command)) {
        if (command === '--detach') mkdirSync(args.at(-2)!)
        child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], {
          stdio: 'ignore',
          windowsHide: true,
          detached: process.platform !== 'win32'
        })
        return child
      }
      if (binary.endsWith('taskkill.exe') && args[1] === String(child?.pid)) {
        attempts++
        throw new Error('fixture denies tree kill')
      }
      return spawn(binary, args, options)
    }
  )
  if (process.platform !== 'win32')
    t.mock.method(process, 'kill', (pid: number, signal: NodeJS.Signals | number) => {
      if (child?.pid && pid === -child.pid) {
        attempts++
        throw new Error('fixture denies group kill')
      }
      return kill(pid, signal)
    })
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  return {
    async ready() {
      const until = Date.now() + 5000
      while (!child && Date.now() < until) await delay(10)
      assert.ok(child?.pid)
    },
    stopped() {
      assert.equal(attempts, 1)
      assert.ok(child && (child.exitCode !== null || child.signalCode !== null))
    }
  }
}

test('hung Git times out via tree termination and reports incomplete cleanup', async (t) => {
  const stalled = stall(t, 'fixture-hang')
  await assert.rejects(
    git(process.cwd(), ['fixture-hang'], 100, { timeoutMs: 50 }),
    (error) => error instanceof GitStopped && error.incomplete && /超时/.test(error.message)
  )
  stalled.stopped()
})

for (const stage of ['--detach', '--numstat'])
  test('abort during Git ' + stage + ' retains and quarantines the worktree', async (t) => {
    const { input, root } = await fixture(t)
    const stalled = stall(t, stage)
    const r = new Runner(),
      peer = new Runner()
    try {
      const job = r.start(input)
      await stalled.ready()
      const task = await r.cancel(job.task_id)
      stalled.stopped()
      assert.equal(task.status, 'cancelled')
      assert.equal(task.cleanup_incomplete, true)
      const tree = task.worktree!
      assert.equal(tree.status, 'failed')
      assert.ok(existsSync(tree.worktree_path))
      if (stage === '--detach') assert.ok(!existsSync(join(root, 'invocations')))
      assert.equal(peer.db.worktrees.get(tree.worktree_id)?.unsafe, true)
      await assert.rejects(remove(peer, tree.worktree_id), /残余/)
      assert.throws(
        () => peer.start({ cwd: tree.worktree_path, harness: 'claude', prompt: 'unsafe' }),
        /残余/
      )
    } finally {
      await r.close()
      await peer.close()
    }
  })

test('abort during Git remove preserves an unsafe registration and prevents another claim', async (t) => {
  const { input } = await fixture(t)
  const r = new Runner(),
    peer = new Runner()
  try {
    const tree = (await r.start(input).done).worktree!
    const stalled = stall(t, 'remove')
    const abort = new AbortController()
    const pending = r.worktrees(
      { action: 'remove', force: true, worktree_id: tree.worktree_id },
      abort.signal
    )
    await stalled.ready()
    abort.abort()
    await assert.rejects(pending, /取消/)
    stalled.stopped()
    assert.ok(existsSync(tree.worktree_path))
    assert.ok(peer.db.worktrees.get(tree.worktree_id)?.unsafe)
    await assert.rejects(remove(peer, tree.worktree_id), /残余/)
  } finally {
    await r.close()
    await peer.close()
  }
})
