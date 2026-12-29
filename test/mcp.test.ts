import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'
import { host } from './host.ts'
import { tools, valid } from '../src/mcp/schema.ts'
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
    assert.ok(!check('harness_start', input))
    assert.ok(check('harness_start', { ...input, mode: 'read' }))
    assert.ok(!check('harness_ask', { ...input, mode: 'write' }))
    assert.ok(!check('harness_run', { ...input, cwd: ' ' }))
    for (const tool of ['harness_run', 'harness_start']) {
      const write = { ...input, cwd: '/repo', isolation: 'worktree' }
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
    for (const name of ['CODEX', 'DSH', 'ANTIGRAVITY', 'COPILOT']) {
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
      assert.equal(opened.structuredContent.harnesses.length, 5)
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
      assert.equal((await call('cancel', long)).status, 'cancelled')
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
