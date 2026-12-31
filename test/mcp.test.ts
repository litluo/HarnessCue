import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'
import { host } from './host.ts'
import { availableTools, tools, valid } from '../src/mcp/schema.ts'
import { createProtocol } from '../src/mcp/protocol.ts'
import { Runner } from '../src/runner/index.ts'
import { Storage } from '../src/storage/index.ts'

const init = (protocolVersion: string) => ({
  protocolVersion,
  clientInfo: { name: 'test', version: '1' },
  capabilities: {}
})
test('protocol versions, invalid requests, strict tool schemas', async () => {
  const r = new Runner(new Storage(':memory:'))
  try {
    const req = { jsonrpc: '2.0', method: 'initialize', id: 0 }
    const handle = createProtocol(r)
    const ready = { jsonrpc: '2.0', method: 'notifications/initialized' }
    for (const v of ['2024-11-05', '2025-03-26']) {
      const handle = createProtocol(r)
      await handle(ready)
      assert.match(JSON.stringify(await handle({ ...req, method: 'ping' })), /result/)
      for (const method of ['tools/list', 'tools/call'])
        assert.match(JSON.stringify(await handle({ ...req, method })), /-32002/)
      assert.match(JSON.stringify(await handle({ ...req, params: init(v) })), new RegExp(v))
      assert.match(JSON.stringify(await handle({ ...req, params: init(v) })), /Already initialized/)
      assert.match(JSON.stringify(await handle({ ...req, method: 'tools/list' })), /-32002/)
      assert.equal(await handle(ready), undefined)
      assert.match(JSON.stringify(await handle({ ...req, method: 'tools/list' })), /harness_list/)
      assert.match(JSON.stringify(await handle({ ...req, params: init(v) })), /Already initialized/)
    }
    assert.match(JSON.stringify(await handle({ ...req, method: 'other' })), /-32601/)
    assert.match(JSON.stringify(await handle([])), /-32600/)
    const check = (name: string, args: unknown) =>
      valid(tools.find((t) => t.name === name)!.inputSchema, args)
    const input = { harness: 'claude', prompt: 'hello' }
    for (const name of ['harness_ask', 'harness_start', 'harness_run']) {
      const args = { ...input, harness: 'codex', cwd: '.' }
      for (const fast of [true, false]) assert.ok(check(name, { ...args, fast }))
      for (const fast of ['true', 1, null, {}]) assert.ok(!check(name, { ...args, fast }))
    }
    for (const readOnly of [true, false]) {
      for (const tool of availableTools(true, readOnly).filter((t) =>
        ['harness_ask', 'harness_start', 'harness_run'].includes(t.name)
      )) {
        for (const harness of ['claude', 'copilot', 'antigravity', 'tokenworks', 'dsh', 'codex']) {
          const params = { harness, cwd: '.', prompt: 'test' }
          assert.ok(valid(tool.inputSchema, params))
          for (const fast of [true, false])
            assert.equal(valid(tool.inputSchema, { ...params, fast }), harness === 'codex')
        }
      }
    }
    const forced = { action: 'remove', worktree_id: 'id', confirm_token: 'a'.repeat(64) }
    assert.ok(!check('harness_worktrees', forced))
    assert.ok(!check('harness_worktrees', { ...forced, force: false }))
    assert.ok(check('harness_worktrees', { ...forced, force: true }))
    assert.ok(check('harness_start', input))
    assert.ok(!check('harness_start', { ...input, mode: 'write' }))
    assert.ok(!check('harness_start', { ...input, cwd: '.', isolation: 'worktree' }))
    assert.ok(check('harness_start', { ...input, mode: 'read' }))
    assert.ok(!check('harness_ask', { ...input, mode: 'write' }))
    assert.ok(!check('harness_run', { ...input, cwd: ' ' }))
    for (const tool of ['harness_run', 'harness_start']) {
      const write = {
        ...input,
        ...(tool === 'harness_start' ? { mode: 'write' } : {}),
        cwd: '/repo',
        isolation: 'worktree'
      }
      assert.ok(check(tool, write))
      assert.ok(!check(tool, { ...write, session_key: 'invalid' }))
      assert.ok(!check(tool, { ...write, mode: 'read' }))
      assert.ok(!check(tool, { ...write, mode: 'text' }))
      assert.ok(check(tool, { ...write, isolation: 'inplace', session_key: 'ok' }))
    }
    assert.ok(check('harness_status', { wait_ms: 150000 }))
    assert.ok(!check('harness_status', { wait_ms: 150001 }))
    assert.ok(
      check('harness_worktrees', {
        action: 'remove',
        worktree_id: 'wt-id',
        dry_run: true,
        force: true
      })
    )
    assert.ok(check('harness_worktrees', { action: 'prune', all_repos: true, dry_run: true }))
    assert.ok(!check('harness_worktrees', { action: 'prune', all_repos: 'true' }))
    assert.ok(!check('harness_worktrees', { action: 'remove' }))
    assert.ok(!check('harness_worktrees', { action: 'prune', worktree_id: 'wt-id' }))
    assert.ok(!check('harness_ask', { ...input, model: '--config' }))
    assert.ok(!check('harness_status', { task_ids: [] }))
    assert.ok(!check('harness_sessions', { action: 'delete' }))
    assert.ok(!check('harness_list', JSON.parse('{"__proto__":{}}')))
  } finally {
    await r.close()
  }
})

for (const mode of ['default', 'flag', 'env', 'failure'])
  test('stdio real CLI: monitor, tools and cancellation ' + mode, { timeout: 25000 }, async (t) => {
    const exitCode = mode === 'failure' ? 1 : 0
    env(t, 'HARNESSCUE_READ_ONLY', mode === 'env' ? '1' : '0')
    const { root, cwd } = setup(t)
    // Keep the full monitor scan offline on developer machines.
    for (const name of ['CODEX', 'DSH', 'ANTIGRAVITY', 'COPILOT', 'TOKENWORKS', 'QODERCN']) {
      const key = 'HARNESSCUE_ENTRY_' + name,
        old = process.env[key]
      process.env[key] = root + '/missing-' + name
      t.after(() => {
        if (old === undefined) delete process.env[key]
        else process.env[key] = old
      })
    }
    let id = 0
    const pending = new Map<number | null, (reply: any) => void>()
    const server = host(
      root,
      (line) => {
        const message = JSON.parse(line)
        assert.equal(message.jsonrpc, '2.0')
        const resolve = pending.get(message.id)
        assert.ok(resolve, 'unexpected stdout: ' + line)
        pending.delete(message.id)
        resolve(message)
      },
      mode === 'flag'
    )
    const exit = once(server.child, 'close')
    t.signal.addEventListener(
      'abort',
      () => {
        if (server.child.exitCode === null) server.end()
      },
      { once: true }
    )
    function request(method: string, params: unknown = {}) {
      const current = ++id
      return new Promise<any>((resolve) => {
        pending.set(current, resolve)
        server.send(JSON.stringify({ jsonrpc: '2.0', id: current, method, params }))
      })
    }
    async function call(name: string, args: unknown, failed = false) {
      const { result, error } = await request('tools/call', {
        name: 'harness_' + name,
        arguments: args
      })
      assert.ok(result, JSON.stringify(error))
      assert.equal(Boolean(result.isError), failed, result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    try {
      const parseError = new Promise<any>((resolve) => pending.set(null, resolve))
      server.send('{bad')
      assert.equal((await parseError).error.code, -32700)
      assert.equal(
        (
          await request('initialize', {
            ...init('2025-03-26'),
            capabilities: {
              extensions: {
                'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] }
              }
            }
          })
        ).result.serverInfo.name,
        'HarnessCue'
      )
      server.send('{"jsonrpc":"2.0","method":"notifications/initialized"}')
      assert.deepEqual((await request('ping')).result, {})
      const overflow = new Promise<any>((resolve) => pending.set(null, resolve))
      server.send(
        JSON.stringify(
          Array.from({ length: 33 }, (_, id) => ({ jsonrpc: '2.0', method: 'ping', id }))
        )
      )
      assert.equal((await overflow).error.code, -32003)
      const [{ uri }] = (await request('resources/list')).result.resources
      assert.equal(uri, 'ui://harnesscue/monitor.html')
      assert.match(
        (await request('resources/read', { uri })).result.contents[0].text,
        /HarnessCue Monitor/
      )
      const listed = (await request('tools/list')).result.tools
      if (mode === 'failure') {
        const sql = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
        try {
          sql.exec(
            "CREATE TRIGGER fail BEFORE UPDATE OF status ON tasks WHEN NEW.status='succeeded' BEGIN SELECT RAISE(ABORT,'fixture'); END"
          )
        } finally {
          sql.close()
        }
        const { task_id } = await call('start', {
          harness: 'claude',
          prompt: 'token=MOCKSECRET',
          mode: 'text'
        })
        const [task] = (await call('status', { task_id, wait_ms: 5000 })).tasks
        assert.match(task.warning, /补写/)
        return
      }
      if (mode !== 'default') {
        assert.equal(listed.length, 8)
        const input = { harness: 'claude', prompt: 'slow', cwd }
        const reject = async (name: string, args: unknown) => {
          const response = await request('tools/call', { name: 'harness_' + name, arguments: args })
          assert.equal(response.error.code, -32602)
        }
        for (const name of ['run', 'worktrees']) {
          assert.ok(!listed.some((tool: any) => tool.name === 'harness_' + name))
          await reject(name, name === 'run' ? input : { action: 'list' })
        }
        for (const name of ['start', 'sessions']) {
          const tool = listed.find((item: any) => item.name === 'harness_' + name)
          assert.equal(tool.annotations.readOnlyHint, true)
          assert.equal(tool.annotations.destructiveHint, false)
        }
        await reject('start', { ...input, mode: 'write' })
        await reject('start', { ...input, isolation: 'worktree' })
        await reject('sessions', { action: 'reset' })
        assert.deepEqual((await call('sessions', { action: 'list' })).sessions, [])
        for (const cwdValue of [cwd, undefined]) {
          const { task_id } = await call('start', { ...input, cwd: cwdValue })
          const [task] = (await call('status', { task_id, wait_ms: 150000 })).tasks
          assert.equal(task.mode, cwdValue ? 'read' : 'text')
          assert.equal(task.status, 'succeeded', task.error)
        }
        const { task_id } = await call('start', { ...input, prompt: 'hang' })
        assert.equal((await call('cancel', { task_id })).status, 'cancelled')
        for (const name of ['harness_open_monitor', 'harness_app_snapshot']) {
          const { result } = await request('tools/call', { name, arguments: { task_id } })
          assert.equal(result.structuredContent.readOnly, true)
          assert.deepEqual(result.structuredContent.worktrees, [])
        }
        return
      }
      assert.equal(listed.length, 10)
      assert.ok(
        listed.every(
          (tool: any) => tool.annotations && tool.inputSchema.additionalProperties === false
        )
      )
      const invalid = await request('tools/call', {
        name: 'harness_status',
        arguments: { wait_ms: 150001 }
      })
      assert.equal(invalid.error.code, -32602)
      const harness = 'claude'
      assert.equal((await call('list', { harness, refresh: true })).harnesses[0].status, 'ready')
      const input = { harness, prompt: 'answer', cwd, model: 'claude-sonnet-4-6', effort: 'low' }
      const ask = await call('ask', { ...input, session_key: 'demo' })
      assert.ok(JSON.parse(ask.reply).args.includes('Read,Glob,Grep'))
      assert.equal((await call('run', input)).status, 'succeeded')
      const opened = (await request('tools/call', { name: 'harness_open_monitor', arguments: {} }))
        .result
      assert.equal(opened.structuredContent.tab, 'tasks')
      assert.equal(opened.structuredContent.harnesses.length, 7)
      assert.ok(
        opened.structuredContent.harnesses.some(
          (h: { id: string; status: string }) => h.id === 'tokenworks' && h.status === 'missing'
        )
      )
      const snapshot = await call('app_snapshot', { task_id: ask.task_id })
      assert.equal(snapshot.detail.task_id, ask.task_id)
      assert.equal(snapshot.sessions.length, 1)
      assert.equal((await call('sessions', { action: 'list' })).sessions.length, 1)
      assert.equal((await call('sessions', { action: 'reset', session_key: 'demo' })).reset, 1)
      const { task_id } = await call('start', { ...input, prompt: 'slow' })
      const status = await call('status', {
        task_ids: [task_id],
        wait_ms: 5000,
        include_activity: true
      })
      assert.equal(status.tasks[0].status, 'succeeded')
      const long = await call('start', { ...input, prompt: 'hang' })
      assert.deepEqual(long, {
        task_id: long.task_id,
        requested_mode: 'read',
        effective_mode: 'read'
      })
      assert.equal((await call('cancel', { task_id: long.task_id })).status, 'cancelled')
      server.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: ++id,
          method: 'tools/call',
          params: { name: 'harness_ask', arguments: { ...input, prompt: 'hang' } }
        })
      )
      server.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: id }
        })
      )
      const latest = await call('status', { limit: 1, wait_ms: 5000 })
      assert.equal(latest.tasks[0].status, 'cancelled')
      assert.deepEqual((await request('ping')).result, {})
    } finally {
      server.end()
      assert.equal((await exit)[0], exitCode)
      if (mode === 'failure')
        assert.doesNotMatch(
          readFileSync(join(root, 'db.unpersisted-recovery.jsonl'), 'utf8'),
          /MOCKSECRET/
        )
    }
  })

test('read-only runtime and non-Apps protocol reject writes', async (t) => {
  const { cwd } = setup(t)
  env(t, 'HARNESSCUE_READ_ONLY', 'true')
  const r = new Runner()
  try {
    const input = { harness: 'claude' as const, cwd, prompt: 'hi' }
    assert.throws(() => r.start({ ...input, mode: 'write' }), /只读/)
    assert.throws(() => r.start({ ...input, isolation: 'worktree' }), /只读/)
    assert.throws(() => r.resetSessions({}), /只读/)
    for (const action of ['remove', 'prune'] as const)
      assert.throws(() => r.worktrees({ action }), /只读/)
    const handle = createProtocol(r)
    await handle({ jsonrpc: '2.0', method: 'initialize', id: 1, params: init('2025-03-26') })
    await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const listed = await handle({ jsonrpc: '2.0', method: 'tools/list', id: 2 })
    assert.equal(JSON.parse(JSON.stringify(listed)).result.tools.length, 7)
    assert.doesNotMatch(
      JSON.stringify(listed),
      /harness_run|harness_worktrees|harness_app_snapshot/
    )
  } finally {
    await r.close()
  }
})

test('status selects one shape and never silently drops requested IDs', async () => {
  const r = new Runner(new Storage(':memory:'))
  const ids = Array.from({ length: 100 }, (_, i) => String(i))
  const schema = tools.find((t) => t.name === 'harness_status')!.inputSchema
  try {
    for (const task_id of ids)
      r.db.save({
        task_id,
        mode: 'read',
        effective_mode: 'read',
        cwd: '.',
        harness: 'claude',
        status: 'succeeded',
        created_at: 1,
        duration_ms: 1
      })
    for (const args of [{ task_id: '0' }, { task_ids: ids }, { limit: 100 }, {}])
      assert.ok(valid(schema, { ...args, include_activity: true, wait_ms: 150000 }))
    for (const args of [
      { task_id: '0', task_ids: ids },
      { task_id: '1', limit: 2 },
      { task_ids: ids, limit: 100 },
      { task_ids: [...ids, 'extra'] }
    ])
      assert.ok(!valid(schema, args))
    assert.deepEqual(
      (await r.waitForTasks({ task_ids: ids })).map((t) => t.task_id),
      ids
    )
    assert.deepEqual(
      (await r.waitForTasks({ task_id: '2', task_ids: ['1', '2', 'missing'] })).map(
        (t) => t.task_id
      ),
      ['2', '1']
    )
    assert.deepEqual(await r.waitForTasks({ task_id: 'missing' }), [])
    assert.equal((await r.waitForTasks({ task_id: '1', task_ids: ids })).length, 100)
    await assert.rejects(r.waitForTasks({ task_ids: [...ids, 'extra'] }), /100/)
    await assert.rejects(r.waitForTasks({ task_id: 'extra', task_ids: ids }), /100/)
    await assert.rejects(r.waitForTasks({ task_ids: ['1', 'missing'], limit: 1 }), /limit/)
  } finally {
    await r.close()
  }
})

test('single status pages the full sanitized snapshot by code point within the escaped budget', async () => {
  const r = new Runner(new Storage(':memory:'))
  const schema = tools.find((t) => t.name === 'harness_status')!.inputSchema
  const task_id = 'big'
  try {
    for (const input of [
      { task_ids: [task_id], reply_offset: 0 },
      { limit: 2, reply_length: 1 },
      { reply_offset: 1 },
      { task_id, reply_length: 0 },
      { task_id, reply_length: 131073 },
      { task_id, reply_offset: -1 },
      { task_id, reply_offset: 100000001 },
      { task_id, reply_length: 1.5 }
    ])
      assert.ok(!valid(schema, input))
    assert.ok(valid(schema, { task_id, reply_offset: 100000000, reply_length: 131072 }))
    const reply = '中'.repeat(200000) + '😀末 token=MOCKSECRET'
    const task = {
      task_id,
      mode: 'text',
      effective_mode: 'text',
      cwd: '.',
      harness: 'claude',
      status: 'succeeded',
      created_at: 1,
      duration_ms: 1
    } as const
    r.db.save({ ...task, reply })
    assert.ok(r.db.task(task_id, true)?.truncated)
    const [first] = await r.waitForTasks({ task_id, reply_offset: 0 })
    assert.equal(first.reply?.length, 16384)
    assert.equal(first.reply_has_more, true)
    const [end] = await r.waitForTasks({ task_id, reply_offset: 200000, reply_length: 100 })
    assert.equal(end.reply, '😀末 token=[REDACTED]')
    assert.equal(end.reply_total_chars, 200000 + Array.from(end.reply).length)
    assert.equal(end.reply_offset, 200000)
    assert.equal(end.reply_has_more, false)
    const prefix = 'a'.repeat(16383) + '😀'
    r.db.save({ ...task, task_id: 'boundary', reply: prefix + reply })
    assert.equal(r.db.task('boundary', true)?.reply, prefix)
    r.db.save({ ...task, task_id: 'escaped', reply: '😀'.repeat(131072) })
    const [page] = await r.waitForTasks({ task_id: 'escaped', reply_length: 131072 })
    assert.ok(page.reply_has_more && page.reply?.isWellFormed() && page.reply.length > 0)
    assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify({ tasks: [page] }))) < 512 * 1024)
    const rpc = createProtocol(r)
    await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: init('2025-03-26') })
    await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    r.db.save({
      ...task,
      task_id: 'crowded',
      reply: '😀'.repeat(131072),
      activity: Array.from({ length: 600 }, (_, seq) => ({
        kind: 'phase',
        seq,
        at: 'now',
        label: 'event',
        detail: '中'.repeat(1000)
      }))
    })
    const response = await rpc({
      jsonrpc: '2.0',
      id: '長'.repeat(50000),
      method: 'tools/call',
      params: {
        name: 'harness_status',
        arguments: { task_id: 'crowded', reply_length: 131072, include_activity: true }
      }
    })
    assert.ok(Buffer.byteLength(JSON.stringify(response)) <= 524288)
    const [chunk] = JSON.parse(
      (response as { result: { content: { text: string }[] } }).result.content[0].text
    ).tasks
    assert.ok(chunk.reply_has_more && chunk.reply.length > 0 && chunk.reply.isWellFormed())
    r.db.save({ ...task, task_id: 'empty' })
    const [empty] = await r.waitForTasks({ task_id: 'empty', reply_length: 1 })
    assert.equal(empty.reply_total_chars, 0)
    assert.equal(empty.reply_has_more, false)
  } finally {
    await r.close()
  }
})

test('dispatch tools document unlimited timeout for both service modes', () => {
  for (const ro of [true, false]) {
    for (const name of ro
      ? ['harness_ask', 'harness_start']
      : ['harness_ask', 'harness_run', 'harness_start']) {
      const tool = availableTools(false, ro).find((t) => t.name === name)!
      assert.match(
        tool.description,
        /timeout_sec 默认不限时（省略或传 0 表示不限时，可由主代理按需指定）/
      )
      const input = { harness: 'codex', prompt: 'ok', cwd: '.' }
      assert.ok(valid(tool.inputSchema, input))
      assert.ok(valid(tool.inputSchema, { ...input, timeout_sec: 0 }))
      assert.ok(!valid(tool.inputSchema, { ...input, timeout_sec: -1 }))
    }
  }
})
