import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setup } from './helpers.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough, Readable, Writable } from 'node:stream'
import { once } from 'node:events'
import { serve, frameLimit, requestLimit } from '../src/mcp/stdio.ts'
import { createProtocol } from '../src/mcp/protocol.ts'
import { Runner } from '../src/runner/index.ts'
import { Storage } from '../src/storage/index.ts'
import { statusBudget } from '../src/storage/tasks.ts'

const initialize = {
  jsonrpc: '2.0',
  method: 'initialize',
  id: 0,
  params: {
    protocolVersion: '2025-03-26',
    clientInfo: { name: 'limits', version: '1' },
    capabilities: {}
  }
}
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' }
const rpc = (id: number, name: string, args = {}) => ({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: { name, arguments: args }
})
const runner = () => new Runner(new Storage(':memory:'))

test('oversized split frame is discarded once, UTF-8 framing and drain backpressure survive', {
  timeout: 2000
}, async () => {
  const ping = Buffer.from('{"jsonrpc":"2.0","id":"测试","method":"ping"}\n')
  const boundary = ping.indexOf('测试') + 1
  const input = new PassThrough()
  const chunks = [
    Buffer.alloc(frameLimit, 65),
    Buffer.from('overflow'),
    Buffer.from('tail\n'),
    ping.subarray(0, boundary),
    ping.subarray(boundary),
    ping
  ]
  const writes: string[] = []
  let drains = 0
  const output = new Writable({
    highWaterMark: 1,
    write(data, _enc, done) {
      writes.push(data.toString())
      setImmediate(done)
    }
  })
  output.on('drain', () => {
    if (++drains === 3) input.end()
  })
  const serving = serve(input, output, runner())
  for (const chunk of chunks) input.write(chunk)
  await serving
  assert.equal(drains, 3)
  assert.deepEqual(
    writes.map((s) => {
      const m = JSON.parse(s)
      return m.error?.code ?? m.id
    }),
    [-32600, '测试', '测试']
  )
})

test('in-flight limit counts individual batch entries and still accepts cancellation', async () => {
  const r = runner()
  const messages = [initialize, initialized]
  const lines = messages.map((m) => JSON.stringify(m))
  for (let start = 1; start <= requestLimit; start += 32)
    lines.push(JSON.stringify(Array.from({ length: 32 }, (_, i) => rpc(start + i, 'harness_list'))))
  lines.push(
    JSON.stringify(rpc(99, 'harness_list')),
    JSON.stringify({ ...rpc(100, 'harness_list'), id: '長'.repeat(180000) })
  )
  lines.push(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })
  )
  let calls = 0
  r.list = async (_args, signal) => {
    calls++
    await once(signal!, 'abort')
    return []
  }
  const out: string[] = []
  const output = new Writable({
    write(data, _enc, done) {
      out.push(data.toString())
      done()
    }
  })
  await serve(Readable.from([lines.join('\n') + '\n']), output, r)
  const replies = out.flatMap((s) => JSON.parse(s))
  assert.equal(calls, requestLimit)
  assert.equal(replies.find((m) => m.id === null).error.code, -32001)
  assert.ok(out.every((s) => Buffer.byteLength(s) <= statusBudget))
  assert.equal(replies.find((m) => m.id === 99).error.code, -32001)
  assert.ok(!replies.some((m) => m.id === 1))
})

test('status obeys aggregate byte budget with 100 large replies, including JSON escaping', async () => {
  const r = runner(),
    handle = createProtocol(r)
  try {
    await handle(initialize)
    await handle(initialized)
    for (let i = 0; i < 100; i++)
      r.db.save({
        task_id: String(i),
        status: 'succeeded',
        mode: 'write',
        effective_mode: 'write',
        cwd: process.cwd(),
        harness: 'claude',
        created_at: 1,
        duration_ms: 1,
        finished_at: 2,
        reply: '中"\\'.repeat(i === 99 ? 200000 : 6000),
        activity: [{ kind: 'thinking', seq: 1, label: 'a', at: 'now', detail: '中'.repeat(4000) }]
      })
    const response = await handle(rpc(1, 'harness_status', { limit: 100, include_activity: true }))
    const json = JSON.stringify(response)
    assert.ok(Buffer.byteLength(json) < statusBudget)
    const tasks = JSON.parse(JSON.parse(json).result.content[0].text).tasks
    assert.equal(tasks.length, 100)
    assert.ok(tasks.some((task: { truncated: boolean }) => task.truncated))
    const cancelled = JSON.stringify(await handle(rpc(2, 'harness_cancel', { task_id: '99' })))
    assert.ok(Buffer.byteLength(cancelled) < statusBudget)
    assert.equal(JSON.parse(JSON.parse(cancelled).result.content[0].text).truncated, true)
    assert.equal(r.db.task('99')!.reply!.length, 600000)
  } finally {
    await r.close()
  }
  assert.match(JSON.stringify(await handle(initialize)), /Server closed/)
})

for (const reason of ['signal', 'eof', 'timeout'])
  test('blocked stdout accepts cancellation and stops on ' + reason, {
    timeout: 3000
  }, async () => {
    const r = runner(),
      input = new PassThrough(),
      stop = new AbortController()
    const output = new Writable({
      highWaterMark: 1,
      write() {
        /* permanent backpressure */
      }
    })
    let started!: () => void, cancelled!: () => void
    const start = new Promise<void>((resolve) => {
      started = resolve
    })
    const cancel = new Promise<void>((resolve) => {
      cancelled = resolve
    })
    r.list = async (_args, signal) => {
      started()
      await once(signal!, 'abort')
      cancelled()
      return []
    }
    const serving = serve(input, output, r, stop.signal, reason === 'timeout' ? 100 : 10000)
    const send = (value: unknown) => input.write(JSON.stringify(value) + '\n')
    send(initialize)
    send(initialized)
    send(rpc(1, 'harness_list'))
    await start
    assert.ok(output.writableNeedDrain)
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })
    await cancel
    assert.equal(r.shutdownSignal.aborted, false)
    if (reason === 'signal') {
      stop.abort()
      assert.ok(r.shutdownSignal.aborted)
    } else if (reason === 'eof') input.end()
    await serving
    assert.ok(r.shutdownSignal.aborted)
    assert.equal(output.listenerCount('drain'), 0)
  })

test('queued jobs enforce count and UTF-8 prompt bytes before storage and release capacity', async (t) => {
  const { cwd } = setup(t)
  const old = process.env.HARNESSCUE_MAX_QUEUED
  process.env.HARNESSCUE_MAX_QUEUED = '2'
  const r = runner()
  const start = (prompt: string) => r.start({ harness: 'claude', cwd, prompt })
  try {
    start('running')
    const large = start('中'.repeat(1024 * 1024))
    assert.throws(() => start('a'.repeat(1024 * 1024) + 'b'), /4 MiB/)
    const small = start('a'.repeat(1024 * 1024))
    assert.throws(() => start('over'), /任务数/)
    assert.equal(r.db.statuses().length, 3)
    await r.cancel(large.task_id)
    const next = start('ok')
    await r.cancel(next.task_id)
    await r.cancel(small.task_id)
    assert.equal(r.db.statuses().length, 4)
  } finally {
    if (old === undefined) delete process.env.HARNESSCUE_MAX_QUEUED
    else process.env.HARNESSCUE_MAX_QUEUED = old
    await r.close()
  }
})

test('signal interrupts an active write even while initialization output cannot drain', {
  timeout: 8000
}, async (t) => {
  const { cwd } = setup(t)
  const r = new Runner()
  const input = new PassThrough(),
    stop = new AbortController()
  const output = new Writable({ highWaterMark: 1, write() {} })
  const serving = serve(input, output, r, stop.signal, 15000)
  const call = rpc(1, 'harness_run', { harness: 'claude', prompt: 'hang', cwd })
  try {
    input.write([initialize, initialized, call].map((row) => JSON.stringify(row)).join('\n') + '\n')
    const until = Date.now() + 4000
    while (!existsSync(process.env.FIXTURE_PID!) && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(existsSync(process.env.FIXTURE_PID!))
    assert.ok(output.writableNeedDrain)
    stop.abort()
    assert.ok(r.shutdownSignal.aborted)
  } finally {
    stop.abort()
    await serving
  }
  const db = new DatabaseSync(process.env.HARNESSCUE_DB_PATH!)
  try {
    assert.equal(db.prepare('SELECT status FROM tasks').get()?.status, 'interrupted')
  } finally {
    db.close()
  }
})
