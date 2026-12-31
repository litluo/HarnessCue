import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { codexPlatformPolicy } from '../src/adapters/codex-platform-policy.ts'
import { queryThreads } from '../src/adapters/codex-threads.ts'
import { snippets } from '../src/config/snippets.ts'
import { createProtocol } from '../src/mcp/protocol.ts'
import { availableTools, valid } from '../src/mcp/schema.ts'
import { nativeThreadsPolicy } from '../src/runner/environment.ts'
import { Runner } from '../src/runner/index.ts'
import { deadProcess } from '../src/storage/owner.ts'
import { statusBudget } from '../src/storage/tasks.ts'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'

const list = { action: 'list', harness: 'codex' } as const
const read = { action: 'read', harness: 'codex', thread_id: 'abc' } as const
const name = 'harness_threads'
function fixture(t: TestContext) {
  const { root, cwd } = setup(t)
  t.mock.method(codexPlatformPolicy, 'read', async () => ({
    systemDirectory: cwd,
    macPreferencesUnforced: true
  }))
  writeFileSync(
    join(root, 'config.toml'),
    '[mcp_servers.harnesscue]\ncommand="node"\n[mcp_servers.plugin_service]\nurl="https://example.org"\n[features]\nplugins=true\napps=true\n'
  )
  const path = process.env.HARNESSCUE_ENTRY_CLAUDE!
  for (const [k, v] of Object.entries({
    HARNESSCUE_NATIVE_THREADS: 'read',
    HARNESSCUE_ENTRY_CODEX: path,
    CODEX_HOME: root,
    FIXTURE_CODEX: '1',
    FIXTURE_THREADS: '1',
    FIXTURE_VERSION: 'codex-cli 0.180.0-alpha.5.1'
  }))
    env(t, k, v)
  writeFileSync(
    join(root, 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'alpha', visibility: 'list' }] })
  )
  const log = () =>
    readFileSync(join(root, 'log'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { path, cwd, log, pid: join(root, 'pid') }
}
async function connect(readOnly: boolean) {
  const r = new Runner({ readOnly })
  const rpc = createProtocol(r)
  const request = async (method: string, params: object, id: number | string = 1) =>
    JSON.parse(JSON.stringify(await rpc({ jsonrpc: '2.0', method, params, id })))
  await request('initialize', {
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
    protocolVersion: '2025-03-26'
  })
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
  const call = (args: object, id?: string) => request('tools/call', { name, arguments: args }, id)
  return { r, rpc, call }
}
test('native history is opt-in for both servers and config allowlists', async (t) => {
  setup(t)
  assert.equal(nativeThreadsPolicy({}), 'off')
  for (const value of ['', 'READ', 'write'])
    assert.throws(
      () => nativeThreadsPolicy({ HARNESSCUE_NATIVE_THREADS: value }),
      /HARNESSCUE_NATIVE_THREADS/
    )
  env(t, 'HARNESSCUE_NATIVE_THREADS', 'off')
  const config = () => snippets(undefined, undefined, true).codex.files['config.toml']
  assert.ok(!config().includes(name))
  const { r, call } = await connect(false)
  try {
    const error = (await call(list)).error
    assert.equal(error.code, -32602)
    assert.match(error.message, /HARNESSCUE_NATIVE_THREADS=read/)
  } finally {
    await r.close()
  }
  for (const mode of ['off', 'read']) {
    process.env.HARNESSCUE_NATIVE_THREADS = mode
    assert.equal(config().includes(name), mode === 'read')
    for (const apps of [true, false])
      for (const ro of [true, false]) {
        const tool = availableTools(apps, ro).find((t) => t.name === name)
        assert.equal(!!tool, mode === 'read')
        if (!tool) continue
        assert.ok(tool.annotations.readOnlyHint && tool.annotations.idempotentHint)
        for (const args of [
          list,
          read,
          { ...read, order: 'asc', turn_limit: 20, include_outputs: true }
        ])
          assert.ok(valid(tool.inputSchema, args))
        for (const args of [
          { action: 'list' },
          { ...list, harness: 'claude' },
          { ...list, thread_id: 'x' },
          { ...list, limit: 51 },
          { ...list, query: 'x'.repeat(257) },
          { ...list, cursor: '' },
          { ...read, thread_id: '../x' },
          { ...read, turn_limit: 0 },
          { ...read, order: 'new' },
          { ...read, include_outputs: 1 },
          { ...read, cwd: '.' }
        ])
          assert.ok(!valid(tool.inputSchema, args))
      }
  }
})
test('read-only native list and turns use only approved fields and reject interactive requests', async (t) => {
  const { cwd, log } = fixture(t)
  const { r, call } = await connect(true)
  try {
    const page = async (args: object) => {
      const response = await call(args)
      assert.ok(Buffer.byteLength(JSON.stringify(response)) <= statusBudget)
      assert.doesNotMatch(
        JSON.stringify(response),
        /SECRET|originUrl|path|rollout-123|example\.org/
      )
      assert.ok(!response.result.isError, response.result.content[0].text)
      return JSON.parse(response.result.content[0].text)
    }
    const listed = await page({
      ...list,
      query: 'hello',
      cwd: join(cwd, '..', 'workspace'),
      cursor: 'prev'
    })
    assert.equal(listed.threads[0].preview, 'hello [REDACTED] [REDACTED] [REDACTED] [REDACTED]')
    assert.ok(
      log().findIndex((m) => m.method === 'config/read') ===
        log().findIndex((m) => m.method === 'thread/list') - 1
    )
    assert.equal(listed.threads[0].git_branch, 'dev')
    assert.equal(listed.threads[0].status, 'idle')
    assert.equal(listed.next_cursor, 'more')
    assert.deepEqual(log().at(-1).params, { limit: 20, searchTerm: 'hello', cwd, cursor: 'prev' })
    assert.ok(log().some((m) => m.error?.code === -32601))
    const many = await page({ ...list, query: 'large', limit: 50 })
    assert.ok(many.truncated)
    assert.equal(many.threads.length, 50)
    assert.ok(many.threads.every((row: any) => row.preview.isWellFormed()))
    const tight = await call(
      { ...list, query: 'large', limit: 50 },
      '"'.repeat((statusBudget - 1100) / 2)
    )
    assert.ok(Buffer.byteLength(JSON.stringify(tight)) <= statusBudget)
    assert.ok(tight.result.isError)
    assert.match(tight.result.content[0].text, /limit/)
    const huge = await call({ ...list, query: 'huge', limit: 50 })
    assert.ok(huge.result.isError)
    assert.match(huge.result.content[0].text, /缩小 limit/)
    assert.doesNotMatch(JSON.stringify(huge), /skipped/)
    const blocked = await call({ ...list, query: 'startup' })
    assert.ok(blocked.result.isError)
    assert.match(blocked.result.content[0].text, /子级 MCP/)
    const first = await page({ ...read, include_outputs: false })
    assert.equal(first.next_cursor, 'older')
    assert.match(first.turns[0].messages[1].text, /answer \[REDACTED\] \[REDACTED\]/)
    assert.equal(first.turns[0].outputs, undefined)
    assert.equal(first.turns[0].messages[1].phase, 'final_answer')
    assert.deepEqual(log().at(-2).params, { threadId: 'abc', includeTurns: false })
    assert.deepEqual(log().at(-1).params, { threadId: 'abc', limit: 5, sortDirection: 'desc' })
    const more = await page({
      ...read,
      include_outputs: true,
      turn_limit: 2,
      order: 'asc',
      cursor: 'older'
    })
    assert.equal(more.turns[0].outputs.length, 1)
    assert.equal(more.turns[0].outputs[0].exit_code, 0)
    assert.match(more.turns[0].outputs[0].output, /REDACTED/)
    assert.deepEqual(log().at(-3).params, {
      threadId: 'abc',
      limit: 2,
      sortDirection: 'asc',
      cursor: 'older'
    })
    assert.equal(log().at(-1).params.cursor, 'next')
    const limited = await page({ ...read, cursor: 'loop', include_outputs: true })
    assert.ok(limited.truncated)
    assert.equal(log().filter((m) => m.method === 'thread/items/list').length, 4)
    const large = await page({ ...read, turn_limit: 20, cursor: 'big' })
    assert.ok(large.truncated)
    assert.equal(large.turns.length, 20)
    assert.ok(large.turns.every((turn: any) => turn.messages[1].text.isWellFormed()))
    assert.deepEqual(r.db.tasks(), [])
  } finally {
    await r.close()
  }
})
test('effective MCP and plugin isolation is mandatory before any history request', async (t) => {
  const { path, log } = fixture(t)
  env(t, 'FIXTURE_POLICY', 'enabled')
  for (const mode of ['enabled', 'plugins', 'apps', 'missing']) {
    process.env.FIXTURE_POLICY = mode
    await assert.rejects(
      queryThreads(path, mode === 'enabled' ? list : read, new AbortController().signal),
      /MCP/
    )
  }
  assert.equal(log().filter((row) => row.method === 'config/read').length, 4)
  assert.ok(!log().some((row) => row.method?.startsWith('thread/')))
})
test('native query cancellation, deadline and oversized frames stop the worker', async (t) => {
  const { path, pid } = fixture(t)
  const { r, rpc } = await connect(false)
  try {
    const pending = rpc({
      jsonrpc: '2.0',
      method: 'tools/call',
      id: 7,
      params: { name, arguments: { ...list, query: 'hang' } }
    })
    const until = Date.now() + 6000
    while (!existsSync(pid) && Date.now() < until) await delay(20)
    assert.ok(existsSync(pid))
    await rpc({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } })
    assert.equal(await pending, undefined)
    const stopped = async () => {
      const id = Number(readFileSync(pid, 'utf8'))
      for (let i = 0; i < 100 && !deadProcess(id); i++) await delay(20)
      assert.ok(deadProcess(id))
    }
    await stopped()
    for (const query of ['hang', 'overflow', 'stderr']) {
      await assert.rejects(
        queryThreads(
          path,
          { ...list, query },
          r.shutdownSignal,
          undefined,
          query === 'hang' ? 1500 : 6000
        ),
        query === 'hang' ? /超时/ : query === 'stderr' ? /stderr 超过 1 MiB/ : /单帧/
      )
      await stopped()
    }
  } finally {
    await r.close()
  }
})
