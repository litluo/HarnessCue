import { codex } from '../src/adapters/codex.ts'
import { execute } from '../src/runner/execute.ts'
import { CodexServer } from '../src/adapters/codex-appserver.ts'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { codexPlatformPolicy } from '../src/adapters/codex-platform-policy.ts'
import { CodexPool } from '../src/runner/codex-pool.ts'
import { Runner } from '../src/runner/index.ts'
import { executeTool } from '../src/mcp/tools.ts'
import { setup } from './helpers.ts'
import { env, fixture, remove, isolatedRef } from './worktree-fixture.ts'
import { deadProcess } from '../src/storage/owner.ts'

type Row = {
  serviceTier?: string
  event: string
  pid: number
  offline: boolean
  params: any
  flags: string[]
  proxy?: string
  depth: string
  cwd: string
}
function configure(t: TestContext, root: string) {
  const home = join(root, 'codex')
  mkdirSync(home)
  for (const [name, value] of Object.entries({
    HARNESSCUE_CODEX_TRANSPORT: 'app-server',
    HARNESSCUE_ENTRY_CODEX: process.env.HARNESSCUE_ENTRY_CLAUDE!,
    FIXTURE_VERSION: 'codex-cli 1.2.3',
    FIXTURE_CODEX: '1',
    CODEX_HOME: home
  }))
    env(t, name, value)
  t.mock.method(codexPlatformPolicy, 'read', async () => ({ systemDirectory: root }))
  const config = join(home, 'config.toml')
  writeFileSync(config, '[mcp_servers.local]\ncommand="fixture"\n')
  writeFileSync(
    join(home, 'models_cache.json'),
    JSON.stringify({
      models: ['alpha', 'beta'].map((slug) => ({
        slug,
        visibility: 'list',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }]
      }))
    })
  )
  const path = join(root, 'rpc.log')
  function events(): Row[] {
    return existsSync(path)
      ? readFileSync(path, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  }
  const servers = () => events().filter((row) => row.event === 'spawn' && !row.offline)
  return { home, config, events, servers }
}
const base = {
  harness: 'codex' as const,
  prompt: 'hello',
  mode: 'read' as const,
  model: 'alpha',
  effort: 'low',
  session_key: 'shared'
}
async function until(test: () => boolean) {
  const deadline = Date.now() + 6000
  while (!test() && Date.now() < deadline) await delay(20)
  assert.ok(test(), 'expected fixture event')
}

test('app-server repeats offline verification, reuses one ephemeral thread and fences reset and selection changes', async (t) => {
  const { root, cwd } = setup(t)
  env(t, 'HARNESSCUE_PERSIST_SESSIONS', 'always')
  const { events, servers, home } = configure(t, root)
  const r = new Runner(),
    peer = new Runner()
  const run = async (extra: Partial<typeof base> = {}) => {
    const task = await r.start({ ...base, cwd, ephemeral: false, ...extra }).done
    assert.equal(task.status, 'succeeded', task.error)
    assert.deepEqual(task.usage, {
      inputTokens: 12,
      cachedInputTokens: 5,
      outputTokens: 7,
      totalTokens: 19
    })
    return JSON.parse(task.reply!)
  }
  try {
    const first = await run()
    assert.deepEqual(await run(), first)
    assert.equal(servers().length, 1)
    assert.equal(events().filter((e) => e.event === 'thread/start').length, 1)
    assert.equal(events().filter((e) => e.event === 'config/read').length, 4)
    for (const probe of events().filter((e) => e.event === 'spawn' && e.offline))
      assert.equal(probe.proxy, 'http://127.0.0.1:0')
    const server = servers()[0]
    assert.equal(server.depth, '1')
    for (const flag of [
      'mcp_servers.local.enabled=false',
      'mcp_servers.discovered.enabled=false',
      'hooks',
      'plugins',
      'approval_policy=never',
      'sandbox_mode=read-only',
      'web_search=disabled'
    ])
      assert.ok(server.flags.includes(flag), flag)
    assert.deepEqual(
      events()
        .filter((e) => !e.offline)
        .slice(1, 5)
        .map((e) => e.event),
      ['initialize', 'initialized', 'thread/start', 'turn/start']
    )
    assert.equal(
      events().find((e) => e.event === 'turn/start')?.params.sandboxPolicy.type,
      'readOnly'
    )
    const changed = await run({ model: 'beta' })
    assert.notEqual(changed.thread, first.thread)
    const higher = await run({ model: 'beta', effort: 'high' })
    assert.notEqual(higher.thread, changed.thread)
    assert.equal(peer.resetSessions({ session_key: 'shared' }), 1)
    assert.notEqual((await run({ model: 'beta', effort: 'high' })).thread, higher.thread)
    assert.equal(servers().length, 1)
    for (const start of events().filter((e) => e.event === 'thread/start'))
      assert.equal(start.params.ephemeral, true)
    assert.ok(!existsSync(join(home, 'sessions')))
    assert.ok(!JSON.stringify(r.db.sessions()).includes('thread-'))
  } finally {
    await r.close()
    await peer.close()
  }
  for (const row of servers()) assert.ok(deadProcess(row.pid))
})

test('one-shot threads, host switches, process restart and ephemeral keyed reuse', async (t) => {
  const { root, cwd } = setup(t)
  const { servers } = configure(t, root)
  const a = new Runner(),
    b = new Runner()
  const input = { ...base, cwd, ephemeral: true }
  try {
    const first = await a.start(input).done
    assert.equal(first.resumed, false)
    assert.equal((await a.start(input).done).resumed, true)
    const other = await b.start(input).done
    assert.equal(other.resumed, false)
    assert.notEqual(other.reply, first.reply)
    assert.equal((await a.start(input).done).resumed, false)
    const noKey = { ...input, session_key: undefined }
    const one = await a.start(noKey).done,
      two = await a.start(noKey).done
    assert.notEqual(one.reply, two.reply)
    assert.equal(a.db.sessions().length, 1)
  } finally {
    await a.close()
    await b.close()
  }
  const c = new Runner()
  try {
    const fresh = await c.start(input).done
    assert.equal(fresh.resumed, false)
    assert.equal(fresh.status, 'succeeded', fresh.error)
  } finally {
    await c.close()
  }
  assert.ok(servers().every((e) => deadProcess(e.pid)))
})

test('config fingerprint, MCP changes, depth and sandbox prevent sharing; failing probe fails closed', async (t) => {
  const { root, cwd } = setup(t)
  const { servers, config, events } = configure(t, root)
  const r = new Runner()
  const input = { ...base, cwd }
  try {
    const first = await r.start(input).done
    assert.equal(first.status, 'succeeded', first.error)
    writeFileSync(config, '# changed fingerprint\n[mcp_servers.local]\ncommand="fixture"\n')
    assert.equal((await r.start(input).done).resumed, false)
    assert.ok(deadProcess(servers()[0].pid))
    writeFileSync(config, '[mcp_servers.extra]\ncommand="fixture"\n')
    assert.equal((await r.start(input).done).resumed, false)
    assert.ok(servers().at(-1)?.flags.includes('mcp_servers.extra.enabled=false'))
    env(t, 'HARNESSCUE_MAX_DEPTH', '3')
    assert.equal((await r.start(input).done).resumed, false)
    const text = await r.start({ ...input, mode: 'text' }).done
    assert.equal(text.status, 'succeeded', text.error)
    assert.equal((await r.start({ ...input, mode: 'text' }).done).resumed, true)
    const scratch = servers().at(-1)!
    assert.notEqual(scratch.cwd, cwd)
    assert.ok(scratch.flags.includes('shell_tool') && scratch.flags.includes('unified_exec'))
    assert.equal(servers().length, 5)
    writeFileSync(join(root, 'refuse'), '1')
    const blocked = await r.start(input).done
    assert.equal(blocked.status, 'failed')
    assert.match(blocked.error!, /MCP/)
    assert.equal(events().filter((e) => e.event === 'turn/start').length, 6)
  } finally {
    await r.close()
  }
})

for (const prompt of ['redact', 'late-commentary'])
  test(`live app events, final reply and raw SQLite snapshot do not leak split credentials: ${prompt}`, async (t) => {
    const { root, cwd } = setup(t)
    configure(t, root)
    const r = new Runner(),
      sql = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
    try {
      const job = r.start({ ...base, cwd, prompt, timeout_sec: 8 })
      const status = async () => {
        const result = await executeTool(
          r,
          'harness_status',
          { task_id: job.task_id, include_activity: true },
          t.signal
        )
        assert.ok('tasks' in result)
        return result.tasks[0]
      }
      let live = await status()
      const deadline = Date.now() + 5000
      while (!live.activity?.some((e) => e.tool === 'fileChange') && Date.now() < deadline) {
        assert.doesNotMatch(JSON.stringify(live), /MOCKSECRET/)
        await delay(25)
        live = await status()
      }
      assert.ok(live.activity?.some((e) => e.tool === 'fileChange'))
      assert.equal(live.status, 'running')
      assert.doesNotMatch(JSON.stringify(live), /MOCKSECRET/)
      const snapshot = () =>
        sql.prepare('SELECT snapshot FROM tasks WHERE id=?').get(job.task_id)!.snapshot as string
      assert.doesNotMatch(snapshot(), /MOCKSECRET/)
      writeFileSync(join(root, 'release'), 'ok')
      const task = await job.done
      assert.equal(task.status, 'succeeded', task.error)
      assert.match(task.reply!, /REDACTED/)
      assert.doesNotMatch(snapshot(), /MOCKSECRET/)
      assert.ok(!task.activity?.some((e) => e.kind === 'log'))
      if (prompt === 'late-commentary') {
        assert.equal(task.reply, 'token=[REDACTED] end')
        assert.ok(
          task.activity?.some((e) => e.label === '进度说明' && e.detail?.includes('progress'))
        )
      } else
        for (const kind of ['thinking', 'text', 'tool'])
          assert.ok(
            task.activity?.some((e) => e.kind === kind),
            kind
          )
      const row = sql.prepare('SELECT snapshot,preview FROM tasks WHERE id=?').get(job.task_id)
      assert.doesNotMatch(JSON.stringify([task, row]), /MOCKSECRET/)
    } finally {
      await r.close()
      sql.close()
    }
  })

test('approval requests, unsuccessful terminals, oversized output and crashes fail without replay', async (t) => {
  const { root, cwd } = setup(t)
  const { events, servers } = configure(t, root)
  const r = new Runner()
  try {
    for (const prompt of [
      'approval',
      'fail',
      'bad-status',
      'error',
      'frame',
      'stderr',
      'flood',
      'crash'
    ]) {
      const result = await r.start({ ...base, cwd, prompt, timeout_sec: 6 }).done
      assert.equal(result.status, 'failed', prompt)
      assert.doesNotMatch(result.error!, /MOCKSECRET|任务超时/)
      if (prompt === 'approval') {
        assert.match(result.error!, /审批/)
        assert.ok(events().some((e) => e.event === 'denied'))
      }
      if (['frame', 'stderr', 'flood'].includes(prompt)) assert.match(result.error!, /MiB/)
      assert.ok(deadProcess(servers().at(-1)!.pid))
    }
    const ok = await r.start({ ...base, cwd }).done
    assert.equal(ok.status, 'succeeded', ok.error)
    assert.equal(ok.resumed, false)
    assert.equal(events().filter((e) => e.event === 'turn/start').length, 9)
    assert.equal(servers().length, 9)
  } finally {
    await r.close()
  }
})

test('interrupt acknowledgement stops gracefully, ignored interruption kills the server and fences unsafe writes', async (t) => {
  const { root, cwd } = setup(t)
  const { events, servers } = configure(t, root)
  const r = new Runner()
  try {
    for (const prompt of ['hang', 'ignore-interrupt']) {
      const job = r.start({ ...base, cwd, prompt, mode: 'write' })
      await until(() =>
        events().some((e) => e.event === 'turn/start' && e.params.input[0].text === prompt)
      )
      const task = await r.cancel(job.task_id)
      assert.equal(task.status, 'cancelled')
      const pid = servers().at(-1)!.pid
      assert.ok(
        events().some(
          (e) =>
            e.event === 'turn/interrupt' && e.pid === pid && e.params.turnId && e.params.threadId
        )
      )
      assert.ok(deadProcess(pid))
      if (prompt === 'hang') {
        assert.ok(!task.cleanup_incomplete)
        assert.ok(events().some((e) => e.event === 'end' && e.pid === pid))
      } else if (task.cleanup_incomplete) {
        assert.match(task.warning!, /工作区/)
        assert.throws(() => r.start({ ...base, cwd, mode: 'write' }), /残余/)
      }
    }
  } finally {
    await r.close()
  }
})

test('only active turn traffic refreshes idle timeout, total timeout still wins on busy turns', async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  const r = new Runner()
  try {
    const run = (prompt: string, timeout_sec = 0) =>
      r.start({ ...base, cwd, prompt, idle_timeout_sec: 1, timeout_sec }).done
    const idle = await run('foreign')
    assert.equal(idle.status, 'failed')
    assert.match(idle.error!, /空闲超时/)
    assert.doesNotMatch(JSON.stringify(idle), /wrong/)
    const busy = await run('busy')
    assert.equal(busy.status, 'succeeded', busy.error)
    assert.match(busy.reply!, /tick/)
    const total = await run('busy', 2)
    assert.match(total.error!, /任务超时/)
    assert.ok(events().filter((e) => e.event === 'turn/interrupt').length >= 2)
  } finally {
    await r.close()
  }
})

test('app-server releases Worktree handles before task completion', async (t) => {
  const { root, input } = await fixture(t)
  const { servers } = configure(t, root)
  const r = new Runner()
  try {
    const task = await r.start({ ...input, harness: 'codex', prompt: 'ok' }).done
    assert.equal(task.status, 'succeeded', task.error)
    const [server] = servers()
    assert.ok(server.cwd.startsWith(task.worktree!.worktree_path))
    assert.ok(deadProcess(server.pid))
    assert.equal((await remove(r, task.worktree!.worktree_id)).removed, 1)
    assert.ok(!existsSync(server.cwd))
  } finally {
    await r.close()
  }
})

test('pool LRU evicts the least recently used idle instance and close leaves no live processes', async (t) => {
  const { root } = setup(t)
  const { servers } = configure(t, root)
  const r = new Runner()
  try {
    for (const name of ['a', 'b', 'c', 'd', 'a', 'e']) {
      const cwd = join(root, name)
      mkdirSync(cwd, { recursive: true })
      const task = await r.start({ ...base, cwd }).done
      assert.equal(task.status, 'succeeded', task.error)
    }
    const list = servers()
    assert.equal(list.length, 5)
    assert.ok(deadProcess(list[1].pid))
    assert.ok(!deadProcess(list[0].pid))
  } finally {
    await r.close()
  }
  assert.ok(servers().every((row) => deadProcess(row.pid)))
})

test('configuration drift between preflight and turn closes the process before prompt submission', async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  writeFileSync(join(root, 'mutate'), '1')
  const r = new Runner()
  try {
    const task = await r.start({ ...base, cwd }).done
    assert.equal(task.status, 'failed')
    assert.ok(events().some((e) => e.event === 'thread/start'))
    assert.ok(!events().some((e) => e.event === 'turn/start'))
  } finally {
    await r.close()
  }
})

test('foreign reset during thread initialization prevents turn submission and binding resurrection', async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  writeFileSync(join(root, 'delay-start'), '1')
  const a = new Runner(),
    b = new Runner()
  try {
    const job = a.start({ ...base, cwd })
    await until(() => events().some((e) => e.event === 'thread/start'))
    assert.equal(b.resetSessions({ session_key: 'shared' }), 1)
    const task = await job.done
    assert.equal(task.status, 'failed')
    assert.match(task.error!, /重置/)
    assert.ok(!events().some((e) => e.event === 'turn/start'))
    assert.deepEqual(b.db.sessions(), [])
  } finally {
    await a.close()
    await b.close()
  }
})

test('idle eviction invalidates an in-memory handle; exec never resumes an app marker', async (t) => {
  const { root, cwd } = setup(t)
  const { servers } = configure(t, root)
  const r = new Runner()
  r['codexPool'] = new CodexPool(80)
  try {
    const first = await r.start({ ...base, cwd }).done
    assert.equal(first.status, 'succeeded', first.error)
    await until(() => deadProcess(servers()[0].pid))
    const next = await r.start({ ...base, cwd }).done
    assert.equal(next.resumed, false)
    assert.notEqual(next.reply, first.reply)
    delete process.env.HARNESSCUE_CODEX_TRANSPORT
    const legacy = await r.start({ ...base, cwd }).done
    assert.equal(legacy.status, 'succeeded', legacy.error)
    assert.equal(legacy.resumed, false)
    assert.equal(JSON.parse(legacy.reply!)[0], 'exec')
    assert.ok(!JSON.parse(legacy.reply!).includes('resume'))
  } finally {
    await r.close()
  }
})

test('concurrent same-scope sessions have exclusive servers and shutdown interrupts a live turn', async (t) => {
  const { root, cwd } = setup(t)
  const { events, servers } = configure(t, root)
  env(t, 'HARNESSCUE_MAX_CONCURRENCY', '2')
  const r = new Runner()
  const first = r.start({ ...base, cwd, prompt: 'hang' })
  try {
    await until(() => events().some((e) => e.event === 'turn/start'))
    const other = await r.start({ ...base, cwd, session_key: 'different' }).done
    assert.equal(other.status, 'succeeded', other.error)
    assert.equal(servers().length, 2)
  } finally {
    await r.close()
  }
  assert.equal((await first.done).status, 'interrupted')
  assert.ok(events().some((e) => e.event === 'turn/interrupt'))
  assert.ok(servers().every((row) => deadProcess(row.pid)))
})

test('process stderr never crosses keyed turns, including delayed idle output', async (t) => {
  const { root, cwd } = setup(t)
  const { events, servers } = configure(t, root)
  const r = new Runner(),
    sql = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    const a = await r.start({ ...base, cwd, prompt: 'stderr-a', session_key: 'first' }).done
    await until(() => events().some((e) => e.event === 'late-stderr'))
    const b = await r.start({ ...base, cwd, prompt: 'stderr-b', session_key: 'second' }).done
    assert.equal(servers().length, 1)
    assert.equal(events().filter((e) => e.event === 'thread/start').length, 2)
    for (const task of [a, b]) {
      assert.equal(task.status, 'succeeded', task.error)
      assert.ok(!task.activity?.some((e) => e.kind === 'log'))
    }
    const raw = sql.prepare('SELECT snapshot,preview FROM tasks').all()
    assert.doesNotMatch(JSON.stringify([a, b, raw]), /MOCKSECRET|Authorization/)
  } finally {
    sql.close()
    await r.close()
  }
})

test('ordered answer phases, cross-item redaction, reasoning deduplication and declined tools', async (t) => {
  const { root, cwd } = setup(t)
  configure(t, root)
  const r = new Runner(),
    sql = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    const task = await r.start({ ...base, cwd, prompt: 'messages' }).done
    assert.equal(task.reply, 'part one part two token=[REDACTED] end')
    const thoughts = task
      .activity!.filter((e) => e.kind === 'thinking')
      .map((e) => e.detail)
      .join('')
    assert.equal(thoughts.trim(), 'unique thought')
    assert.deepEqual(
      task.activity!.filter((e) => e.kind === 'tool').map((e) => e.status),
      ['failed', 'failed']
    )
    const raw = sql.prepare('SELECT snapshot,preview FROM tasks').all()
    assert.doesNotMatch(JSON.stringify([task, raw]), /MOCKSECRET/)
  } finally {
    sql.close()
    await r.close()
  }
})

test('plan and diff progress renew idle timeout without exposing output, malformed progress does not', async (t) => {
  const { root, cwd } = setup(t)
  configure(t, root)
  const r = new Runner()
  try {
    for (const prompt of ['plan', 'diff', 'bad-progress']) {
      const task = await r.start({ ...base, cwd, prompt, idle_timeout_sec: 1, timeout_sec: 8 }).done
      if (prompt === 'bad-progress') assert.match(task.error!, /空闲超时/)
      else assert.equal(task.reply, 'done', task.error)
      assert.doesNotMatch(JSON.stringify(task.activity), /sensitive diff|next|noise|foreign/)
    }
  } finally {
    await r.close()
  }
})

test('thread/start must explicitly confirm boolean true before sending any prompt', async (t) => {
  const { root, cwd } = setup(t)
  const { events, servers } = configure(t, root)
  const r = new Runner()
  try {
    for (const flags of [
      { omit: true },
      { ephemeral: null },
      { ephemeral: 'false' },
      { ephemeral: false }
    ]) {
      writeFileSync(join(root, 'thread.json'), JSON.stringify(flags))
      const task = await r.start({ ...base, cwd }).done
      assert.equal(task.status, 'failed')
      assert.match(task.error!, /无痕/)
      assert.ok(deadProcess(servers().at(-1)!.pid))
    }
    assert.ok(!events().some((e) => e.event === 'turn/start'))
    assert.deepEqual(r.db.sessions(), [])
  } finally {
    await r.close()
  }
})

test('strict completion correlation and refusal of late foreign approvals without interruption', async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  const r = new Runner()
  try {
    for (const prompt of ['missing-thread', 'missing-turn', 'missing-status']) {
      const task = await r.start({ ...base, cwd, prompt, timeout_sec: 5 }).done
      assert.equal(task.status, 'failed')
      assert.match(task.error!, /协议帧|终态/)
    }
    const ok = await r.start({ ...base, cwd, prompt: 'old-approval' }).done
    assert.equal(ok.status, 'succeeded', ok.error)
    await until(() => events().filter((e) => e.event === 'denied').length === 2)
    assert.ok(!events().some((e) => e.event === 'turn/interrupt'))
  } finally {
    await r.close()
  }
})

test('unknown model stays unbound; confirmed model and reasoning effort support reuse', async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  const r = new Runner(),
    input = { ...base, cwd, model: undefined, effort: undefined }
  try {
    const file = join(root, 'thread.json')
    writeFileSync(file, JSON.stringify({ noConfig: true }))
    for (let i = 0; i < 2; i++) {
      const task = await r.start(input).done
      assert.equal(task.status, 'succeeded', task.error)
      assert.equal(task.resumed, false)
      assert.equal(task.model, null)
      assert.deepEqual(r.db.sessions(), [])
    }
    writeFileSync(file, JSON.stringify({ noConfig: true, model: 'beta', reasoningEffort: 'high' }))
    const first = await r.start(input).done
    const second = await r.start(input).done
    assert.equal(first.model, 'beta')
    assert.equal(second.effort, 'high')
    assert.equal(second.resumed, true)
    assert.equal(first.reply, second.reply)
    assert.equal(r.db.sessions()[0].model, 'beta')
    assert.equal(r.db.sessions()[0].effort, 'high')
    assert.equal(events().filter((e) => e.event === 'thread/start').length, 3)
  } finally {
    await r.close()
  }
})

test('direct close settles a pending run even without turn/completed', {
  timeout: 8000
}, async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  const server = new CodexServer(
    process.env.HARNESSCUE_ENTRY_CODEX!,
    ['app-server'],
    cwd,
    'read',
    process.env
  )
  const pending = assert.rejects(
    server.run({
      ...base,
      prompt: 'hang',
      signal: new AbortController().signal,
      emit() {},
      pulse() {},
      launched() {},
      async beforeTurn() {}
    }),
    /断开/
  )
  try {
    await until(() => events().some((e) => e.event === 'turn/start'))
  } finally {
    await Promise.all([server.close(), pending])
  }
  assert.ok(deadProcess(server.pid!))
})

function injectCleanupFailure(t: TestContext, pool: CodexPool, failDir: boolean) {
  const [slot] = [...pool['slots']]
  const server = slot.server!,
    dir = slot.dir!
  const close = server.close.bind(server),
    dispose = dir.dispose.bind(dir)
  const closing = t.mock.method(server, 'close', async () => {
    await close()
    return 'fixture: 无法确认后代退出。'
  })
  if (failDir)
    t.mock.method(dir, 'dispose', async () => {
      await dispose()
      throw new Error('fixture scratch failure')
    })
  return closing
}

for (const path of ['idle', 'lru', 'close', 'thread-limit'])
  test('persistent write risk on ' + path + ' eviction', async (t) => {
    const { root, cwd } = setup(t)
    configure(t, root)
    const r = new Runner(),
      peer = new Runner()
    if (path === 'idle') r['codexPool'] = new CodexPool(150)
    let closed = false
    try {
      const first = await r.start({ ...base, cwd, mode: 'write' }).done
      assert.equal(first.status, 'succeeded', first.error)
      const closing = injectCleanupFailure(t, r['codexPool'], path === 'close')
      let owner = first
      if (path === 'close') {
        await r.close()
        closed = true
      } else if (path === 'idle')
        await until(() => Boolean(peer.db.task(first.task_id)?.cleanup_incomplete))
      else if (path === 'thread-limit') {
        const [slot] = [...r['codexPool']['slots']]
        slot.server!['opened'] = 63
        owner = await r.start({ ...base, cwd, mode: 'write', session_key: 'last' }).done
        assert.equal(owner.cleanup_incomplete, true)
      } else {
        for (let i = 0; i < 4; i++) {
          const other = join(root, 'other-' + i)
          mkdirSync(other)
          const task = await r.start({ ...base, cwd: other }).done
          assert.equal(task.status, 'succeeded', task.error)
        }
      }
      assert.equal(closing.mock.callCount(), 1)
      const saved = peer.db.task(owner.task_id)!
      assert.equal(saved.status, 'succeeded')
      assert.equal(saved.cleanup_incomplete, true)
      assert.match(saved.warning!, /fixture:.*工作区/)
      assert.throws(() => peer.start({ ...base, cwd, mode: 'write' }), /残余/)
      if (!closed) assert.throws(() => r.start({ ...base, cwd, mode: 'write' }), /残余/)
    } finally {
      if (!closed) await r.close()
      await peer.close()
    }
  })

test('one-shot Worktree persists process warning despite scratch disposal failure', async (t) => {
  const { root, input } = await fixture(t)
  const { events } = configure(t, root)
  const r = new Runner(),
    peer = new Runner()
  try {
    const job = r.start({ ...input, harness: 'codex', prompt: 'redact', timeout_sec: 8 })
    await until(() => events().some((e) => e.event === 'turn/start'))
    const closing = injectCleanupFailure(t, r['codexPool'], true)
    writeFileSync(join(root, 'release'), 'ok')
    const task = await job.done
    assert.equal(closing.mock.callCount(), 1)
    assert.equal(task.status, 'succeeded', task.error)
    assert.equal(task.cleanup_incomplete, true)
    assert.match(task.warning!, /fixture:.*工作区/)
    const tree = task.worktree!
    assert.ok(peer.db.worktrees.get(tree.worktree_id)?.unsafe)
    await assert.rejects(remove(peer, tree.worktree_id), /残余/)
    assert.throws(() => peer.start({ ...base, cwd: tree.worktree_path, mode: 'write' }), /残余/)
    assert.ok(existsSync(tree.worktree_path))
  } finally {
    await r.close()
    await peer.close()
  }
})

test('late warning persists to a completed task and Worktree under the original owner', async (t) => {
  const { input } = await fixture(t)
  const r = new Runner(),
    peer = new Runner()
  try {
    const task = await r.start(input).done
    const tree = task.worktree!
    assert.equal(tree.status, 'retained')
    r.db.markWriteRisk(task.task_id, 'late warning')
    assert.equal(peer.db.task(task.task_id)?.warning, 'late warning')
    assert.ok(peer.db.worktrees.get(tree.worktree_id)?.unsafe)
    await assert.rejects(remove(peer, tree.worktree_id), /残余/)
    assert.throws(() => peer.start({ ...base, cwd: tree.worktree_path, mode: 'write' }), /残余/)
  } finally {
    await r.close()
    await peer.close()
  }
})

function assertFastFlags(flags: string[], fast?: boolean) {
  const overrides = flags.filter((arg) => /^(features\.fast_mode|service_tier)=/.test(arg))
  assert.deepEqual(
    overrides,
    fast === undefined
      ? []
      : fast
        ? ['features.fast_mode=true', 'service_tier=fast']
        : ['features.fast_mode=false', 'service_tier=default']
  )
  for (const flag of overrides) assert.equal(flags[flags.indexOf(flag) - 1], '-c')
}
test('Codex fast overrides apply to text, read and write calls', () => {
  for (const build of [codex.buildTextCall, codex.buildWorkspaceReadCall, codex.buildWriteCall])
    for (const fast of [undefined, false, true])
      assertFastFlags(build({ model: null, effort: null, ephemeral: true, fast }).flags, fast)
})
for (const transport of ['exec', 'app-server']) {
  test(
    'Codex fast tri-state isolates native sessions and startup flags: ' + transport,
    async (t) => {
      const { root, cwd } = setup(t)
      const { servers, events, config } = configure(t, root)
      process.env.HARNESSCUE_CODEX_TRANSPORT = transport
      writeFileSync(config, 'service_tier="priority"\n[features]\nfast_mode=true\n')
      const r = new Runner()
      try {
        for (const fast of [undefined, true, false, undefined]) {
          for (const resumed of [false, true]) {
            const before = events().length
            const task = await r.start({ ...base, cwd, fast }).done
            assert.equal(task.status, 'succeeded', task.error)
            assert.equal(task.resumed, resumed)
            assert.equal(r.db.task(task.task_id)?.fast, fast)
            assert.equal(r.db.sessions()[0].fast, fast)
            const configs = events()
              .slice(before)
              .filter((row) => row.event === 'config/read')
            assert.ok(configs.length > 0)
            for (const row of configs)
              assert.equal(
                row.serviceTier,
                fast === undefined ? 'priority' : fast ? 'fast' : 'default'
              )
            const spawned = events()
              .slice(before)
              .filter((row) => row.event === 'spawn')
            assert.ok(spawned.some((row) => row.offline))
            for (const row of spawned) assertFastFlags(row.flags, fast)
            if (transport === 'exec') {
              const flags = JSON.parse(task.reply!)
              assertFastFlags(flags, fast)
              assert.equal(flags.includes('resume'), resumed)
            }
          }
        }
        if (transport === 'app-server') {
          const live = servers()
          assert.equal(live.length, 3)
          assert.equal(new Set(live.map((row) => row.pid)).size, 3)
          assert.equal(events().filter((row) => row.event === 'thread/start').length, 4)
        }
      } finally {
        await r.close()
      }
    }
  )
}
test('unsupported fast selections fail before admission', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner()
  try {
    for (const harness of ['claude', 'dsh', 'antigravity', 'copilot', 'tokenworks'] as const)
      for (const fast of [true, false])
        assert.throws(() => r.start({ harness, fast, cwd, prompt: 'check' }), /不支持显式 fast/)
    assert.deepEqual(r.db.tasks(), [])
  } finally {
    await r.close()
  }
})

test('explicit standard tier rejects config and thread conflicts before sending prompts', async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  const r = new Runner()
  try {
    for (const [key, tier] of [
      ['configTier', 'priority'],
      ['configTier', 'fast'],
      ['resultTier', 'priority'],
      ['threadTier', 'fast']
    ]) {
      writeFileSync(join(root, 'thread.json'), JSON.stringify({ [key]: tier }))
      const before = events().length
      const task = await r.start({ ...base, cwd, fast: false }).done
      assert.equal(task.status, 'failed')
      assert.match(task.error!, /fast: false.*阻止提交提示词/)
      const calls = events().slice(before)
      assert.equal(
        calls.some((e) => e.event === 'thread/start'),
        key !== 'configTier'
      )
      assert.ok(!calls.some((e) => e.event === 'turn/start'))
    }
    process.env.HARNESSCUE_CODEX_TRANSPORT = 'exec'
    writeFileSync(join(root, 'thread.json'), JSON.stringify({ configTier: 'priority' }))
    const task = await r.start({ ...base, cwd, fast: false }).done
    assert.match(task.error!, /service_tier=priority/)
    assert.ok(!existsSync(join(root, 'invocations')))
    assert.deepEqual(r.db.sessions(), [])
  } finally {
    await r.close()
  }
})
test('invalid fast values cannot bypass admission or direct execution', async (t) => {
  const { root, cwd } = setup(t)
  configure(t, root)
  const runner = new Runner()
  try {
    const [catalog] = await runner.list({ harness: 'codex' })
    for (const value of ['false', 0, null, {}]) {
      const input = { ...base, cwd, fast: value as boolean }
      assert.throws(() => runner.start(input), /fast 必须为布尔值/)
      await assert.rejects(
        execute(
          {
            ...base,
            cwd,
            task_id: 'test',
            effective_mode: 'read',
            status: 'running',
            created_at: 1,
            duration_ms: 0
          },
          input,
          catalog,
          {},
          runner.shutdownSignal,
          () => {}
        ),
        /fast 必须为布尔值/
      )
    }
    assert.deepEqual(runner.db.tasks(), [])
    assert.deepEqual(runner.db.sessions(), [])
  } finally {
    await runner.close()
  }
})

test('split sandbox deltas across interleaved items only warn when their command fails', async (t) => {
  const { root, cwd } = setup(t)
  configure(t, root)
  const r = new Runner()
  try {
    for (const prompt of ['sandbox-clean', 'sandbox-failed']) {
      const task = await r.start({ ...base, cwd, prompt }).done
      assert.equal(task.status, 'succeeded', task.error)
      if (prompt === 'sandbox-clean') assert.doesNotMatch(task.warning ?? '', /沙箱初始化失败/)
      else assert.match(task.warning!, /沙箱初始化失败/)
    }
  } finally {
    await r.close()
  }
})

test('reference directories reach Codex only in prompt, never sandbox write roots', async (t) => {
  const { root, cwd } = setup(t)
  const { events, servers } = configure(t, root)
  const dir = isolatedRef(t, root)
  const r = new Runner()
  try {
    for (const mode of ['read', 'write'] as const) {
      const task = await r.start({ ...base, cwd, mode, read_only_dirs: [dir] }).done
      assert.equal(task.status, 'succeeded', task.error)
      assert.equal(task.prompt, base.prompt)
      const params = events()
        .filter((e) => e.event === 'turn/start')
        .at(-1)!.params
      assert.ok(params.input[0].text.includes(dir))
      assert.deepEqual(params.sandboxPolicy.writableRoots, mode === 'write' ? [cwd] : undefined)
      assert.ok(!servers().at(-1)!.flags.includes('--add-dir'))
    }
  } finally {
    await r.close()
  }
})

test('Codex refuses merged writable roots from config/read before turn submission', async (t) => {
  const { root, cwd } = setup(t)
  const { events } = configure(t, root)
  const ref = isolatedRef(t, root)
  writeFileSync(join(root, 'thread.json'), JSON.stringify({ sandbox: { writable_roots: [ref] } }))
  const r = new Runner()
  try {
    const task = await r.start({ ...base, cwd, mode: 'write', read_only_dirs: [ref] }).done
    assert.match(task.error!, /writable_roots/)
    assert.ok(!events().some((row) => row.event === 'turn/start'))
  } finally {
    await r.close()
  }
})
