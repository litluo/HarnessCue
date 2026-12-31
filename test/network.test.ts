import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { codexPlatformPolicy } from '../src/adapters/codex-platform-policy.ts'
import {
  classifyOutput,
  failedSandboxOutput,
  networkSignal,
  retryableFailure,
  sandboxFailure,
  systemSandboxFailure
} from '../src/adapters/network.ts'
import { failure } from '../src/adapters/shared.ts'
import { tools, valid } from '../src/mcp/schema.ts'
import { networkRetryMax, networkTimeout } from '../src/runner/environment.ts'
import { Runner } from '../src/runner/index.ts'
import { deadProcess } from '../src/storage/owner.ts'
import { setup } from './helpers.ts'
import { env, fixture as worktreeFixture } from './worktree-fixture.ts'

function fixture(t: TestContext) {
  let r: Runner
  t.after(async () => {
    await r?.close()
  })
  const paths = setup(t)
  env(t, 'FIXTURE_STREAM', '1')
  r = new Runner()
  return { ...paths, r }
}
test('network settings, diagnostic precedence and dispatch schema', () => {
  assert.equal(networkTimeout(undefined, {}), 300)
  assert.equal(networkTimeout(0, { HARNESSCUE_NETWORK_TIMEOUT_SEC: '5' }), 0)
  assert.equal(networkRetryMax({}), 0)
  for (const bad of ['6', '-1', '3.2', ''])
    assert.throws(() => networkRetryMax({ HARNESSCUE_NETWORK_RETRY_MAX: bad }))
  for (const n of [-1, 1.5, 2147484]) assert.throws(() => networkTimeout(n))
  for (const tool of tools.filter((t) =>
    ['harness_ask', 'harness_run', 'harness_start'].includes(t.name)
  )) {
    for (const n of [-1, 0, 1, 1.2, 2147483, 2147484])
      assert.equal(
        valid(tool.inputSchema, {
          harness: 'codex',
          cwd: '.',
          prompt: 'ok',
          network_timeout_sec: n
        }),
        [0, 1, 2147483].includes(n)
      )
  }
  for (const msg of ['502', '503', '504', 'src/app.ts:503:8'])
    assert.equal(networkSignal(msg), undefined)
  for (const msg of [
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'ENETUNREACH',
    'EAI_AGAIN',
    'stream disconnected',
    'connection closed',
    'reconnecting',
    'failed to fetch',
    'socket hang up',
    'network error',
    'HTTP 502',
    'status 503',
    '502 Bad Gateway',
    '503 Service Unavailable',
    '504 Gateway Timeout'
  ])
    assert.ok(networkSignal(msg))
  for (const msg of ['401', '403', '429', 'invalid model', 'unknown option', 'quota'])
    assert.equal(networkSignal('failed to fetch ' + msg, true), undefined)
})
test('event classification separates model, tools, heartbeat and sandbox diagnostics', () => {
  for (const event of [
    { type: 'ping' },
    { type: 'system', subtype: 'api_retry' },
    { type: 'heartbeat' },
    { type: 'stream_event', event: { type: 'ping' } },
    {}
  ]) {
    assert.equal(classifyOutput(JSON.stringify(event), event).kind, 'noise')
  }
  const message = 'Windows sandbox initialization failed'
  assert.ok(systemSandboxFailure({ type: 'error', message }))
  assert.ok(
    failedSandboxOutput({
      is_error: true,
      content: [{ type: 'text', text: 'setup helper exited with code 5' }]
    })
  )
  assert.ok(!failedSandboxOutput({ status: 'completed', output: message }))
  assert.ok(!systemSandboxFailure({ type: 'assistant', message }))
  assert.equal(
    classifyOutput('event', { type: 'tool_result', status: 'failed', error: 'ECONNRESET' }).kind,
    'progress'
  )
})
test('sandbox helpers only report nonzero status and code', () => {
  for (const label of ['status', 'code']) {
    for (const zero of ['0', 'Some(0)', '00'])
      assert.ok(!sandboxFailure.test('setup helper exited with ' + label + ' ' + zero))
    for (const value of ['1', 'Some(5)', '-1'])
      assert.ok(sandboxFailure.test('setup helper exited with ' + label + ' ' + value))
  }
})
test('source locations do not veto unrelated network retries or classify as HTTP errors', () => {
  for (const code of [401, 403, 429]) {
    const source = 'src/app.ts:' + code + ':8'
    assert.ok(networkSignal(source + ' ECONNRESET'))
    assert.ok(
      retryableFailure(
        'ECONNRESET',
        JSON.stringify({ type: 'tool_result', status: 'completed', output: source })
      )
    )
    assert.doesNotMatch(failure(source, 1).message, /认证|限流/)
    assert.ok(!retryableFailure('HTTP ' + code + ' ECONNRESET', ''))
    assert.match(failure('HTTP ' + code, 1).message, code === 429 ? /限流/ : /认证/)
  }
})
test('split reconnect suffixes cannot refresh either deadline', async (t) => {
  const { r } = fixture(t)
  for (const idle of [0, 1]) {
    const task = await r.start({
      harness: 'claude',
      prompt: 'split-reconnect',
      network_timeout_sec: idle ? 0 : 1,
      idle_timeout_sec: idle
    }).done
    assert.equal(task.status, 'failed')
    assert.match(task.error!, idle ? /空闲超时/ : /网络持续中断/)
    assert.ok(task.network_issue?.degraded)
  }
})
test('Copilot plaintext chunks starting with braces refresh idle before newline', async (t) => {
  const { r } = fixture(t)
  env(t, 'HARNESSCUE_ENTRY_COPILOT', process.env.HARNESSCUE_ENTRY_CLAUDE!)
  env(t, 'FIXTURE_COPILOT', '  --silent')
  const task = await r.start({ harness: 'copilot', prompt: 'brace-progress', idle_timeout_sec: 1 })
    .done
  assert.equal(task.status, 'succeeded', task.error)
  assert.match(task.reply!, /index.*7/)
})
test('reconnect noise cannot refresh idle or network deadline and worker exits', async (t) => {
  const { r } = fixture(t)
  for (const idle of [0, 1]) {
    const task = await r.start({
      harness: 'claude',
      prompt: 'net-loop',
      network_timeout_sec: idle ? 0 : 1,
      idle_timeout_sec: idle
    }).done
    assert.equal(task.status, 'failed')
    assert.match(task.error!, idle ? /空闲超时/ : /网络持续中断/)
    assert.ok(task.network_issue!.retries > 1)
    assert.equal(task.activity!.filter((e) => e.label.includes('正在重连')).length, 1)
    assert.doesNotMatch(JSON.stringify(task), /HIDDEN/)
    const pid = Number(readFileSync(process.env.FIXTURE_PID!, 'utf8'))
    assert.ok(deadProcess(pid))
  }
})
test('progress disarms network deadline and successful warnings accumulate', async (t) => {
  const { r } = fixture(t)
  const job = r.start({ harness: 'claude', prompt: 'net-recover', network_timeout_sec: 1 })
  const until = Date.now() + 5000
  while (!r.monitorTask(job.task_id)?.network_issue && Date.now() < until) await delay(30)
  assert.ok(r.monitorTask(job.task_id)?.network_issue?.degraded)
  const task = await job.done
  assert.equal(task.status, 'succeeded', task.error)
  assert.equal(task.network_issue?.degraded, false)
  const warned = await r.start({ harness: 'claude', prompt: 'net-warnings' }).done
  assert.equal(warned.status, 'succeeded')
  assert.match(warned.warning!, /沙箱初始化失败/)
  assert.match(warned.warning!, /2 次命令/)
})
test('bounded retry applies only to read and text and obeys total deadline', async (t) => {
  const { r, root, cwd } = fixture(t)
  env(t, 'HARNESSCUE_NETWORK_RETRY_MAX', '1')
  for (const mode of ['text', 'read', 'write'] as const) {
    const input = { harness: 'claude' as const, mode, cwd, prompt: 'net-fail ECONNRESET' }
    const result = await r.start(input).done
    assert.equal(result.status, 'failed')
    const calls = readFileSync(join(root, 'invocations'), 'utf8').trim().split('\n')
    assert.equal(calls.length, mode === 'text' ? 2 : mode === 'read' ? 4 : 5)
  }
  for (const code of [401, 403, 429])
    await r.start({ harness: 'claude', prompt: 'net-fail failed to fetch ' + code }).done
  assert.equal(readFileSync(join(root, 'invocations'), 'utf8').trim().split('\n').length, 8)
  const timed = await r.start({ harness: 'claude', prompt: 'net-fail ECONNRESET', timeout_sec: 1 })
    .done
  assert.match(timed.error!, /任务超时/)
  const cancel = r.start({ harness: 'claude', prompt: 'net-fail ECONNRESET' })
  const end = Date.now() + 4000
  while (!r.monitorTask(cancel.task_id)?.network_issue && Date.now() < end) await delay(30)
  assert.equal((await r.cancel(cancel.task_id)).status, 'cancelled')
})
test('network failure never replays a Worktree writer', async (t) => {
  const { root, input } = await worktreeFixture(t)
  env(t, 'HARNESSCUE_NETWORK_RETRY_MAX', '2')
  const r = new Runner()
  try {
    const task = await r.start({ ...input, prompt: 'net-fail ECONNRESET' }).done
    assert.equal(task.status, 'failed')
    assert.match(task.error!, /连接模型/)
    assert.equal(readFileSync(join(root, 'invocations'), 'utf8').trim(), 'net-fail ECONNRESET')
  } finally {
    await r.close()
  }
})
test('Codex willRetry starts network deadline without a matching error string', async (t) => {
  const { r, cwd, root } = fixture(t)
  for (const [key, value] of Object.entries({
    HARNESSCUE_ENTRY_CODEX: process.env.HARNESSCUE_ENTRY_CLAUDE!,
    HARNESSCUE_CODEX_TRANSPORT: 'app-server',
    FIXTURE_CODEX: '1',
    FIXTURE_VERSION: 'codex-cli 1.2.3',
    CODEX_HOME: root
  }))
    env(t, key, value)
  t.mock.method(codexPlatformPolicy, 'read', async () => ({
    systemDirectory: cwd,
    macPreferencesUnforced: true
  }))
  writeFileSync(
    join(root, 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'alpha', visibility: 'list' }] })
  )
  const task = await r.start({ harness: 'codex', cwd, prompt: 'net-loop', network_timeout_sec: 1 })
    .done
  assert.match(task.error!, /网络持续中断/)
  assert.ok(task.network_issue!.retries > 1)
  const recovered = await r.start({ harness: 'codex', cwd, prompt: 'net-app-recover' }).done
  assert.equal(recovered.status, 'succeeded', recovered.error)
  assert.equal(recovered.network_issue?.degraded, false)
  assert.match(recovered.warning!, /1 处脱敏替换/)
  assert.match(recovered.warning!, /沙箱初始化失败/)
  assert.match(recovered.warning!, /1 次命令/)
  assert.doesNotMatch(JSON.stringify(recovered), /MOCKSECRET/)
})

test('mixed keepalive noise and unterminated streams respect independent clocks', async (t) => {
  const { r } = fixture(t)
  for (const prompt of ['mixed-noise', 'raw-loop', 'raw-progress']) {
    const task = await r.start({
      harness: 'claude',
      prompt,
      network_timeout_sec: 1,
      idle_timeout_sec: prompt === 'raw-progress' ? 1 : 0
    }).done
    if (prompt === 'raw-progress') assert.equal(task.status, 'succeeded', task.error)
    else assert.match(task.error!, /网络持续中断/)
  }
})
test('403 metadata and source locations veto replay', async (t) => {
  const { r, root } = fixture(t)
  env(t, 'HARNESSCUE_NETWORK_RETRY_MAX', '1')
  for (const prompt of ['denied', 'source-error']) {
    const task = await r.start({ harness: 'claude', prompt }).done
    assert.equal(task.status, 'failed')
    if (prompt === 'denied') assert.match(task.error!, /认证/)
    assert.equal(task.network_issue, undefined)
  }
  assert.equal(readFileSync(join(root, 'invocations'), 'utf8').trim().split('\n').length, 2)
})
test('tool failures survive large frames and network text, success and model text do not warn', async (t) => {
  const { r } = fixture(t)
  for (const prompt of ['tool-errors', 'tool-clean']) {
    const task = await r.start({ harness: 'claude', prompt }).done
    assert.equal(task.status, 'succeeded', task.error)
    assert.equal(task.network_issue, undefined)
    if (prompt === 'tool-errors') {
      assert.match(task.warning!, /5 次命令/)
      assert.match(task.warning!, /沙箱初始化失败/)
    } else assert.equal(task.warning, undefined)
  }
})
