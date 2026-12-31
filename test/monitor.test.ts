import { setTimeout as delay } from 'node:timers/promises'
import { env } from './worktree-fixture.ts'
import { pathToFileURL } from 'node:url'
import { mountMonitor, monitorCleanup } from './worktree-host.ts'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { createMonitorReader, readMonitor } from '../src/mcp/resources.ts'
import {
  existsSync,
  readFileSync,
  truncateSync,
  writeFileSync,
  renameSync,
  symlinkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  copyFileSync
} from 'node:fs'
import { join } from 'node:path'
import { harnessAdapter, harnessAdapters } from '../src/adapters/registry.ts'
import type { Harness } from '../src/contracts/agents.ts'
import { appVersion, monitorUri, type Task } from '../src/contracts/tools.ts'
import { createProtocol } from '../src/mcp/protocol.ts'
import { Runner } from '../src/runner/index.ts'
import { Storage } from '../src/storage/index.ts'
import { statusBudget } from '../src/storage/tasks.ts'
import { antigravitySettings } from '../src/adapters/antigravity.ts'
import { execute, validateEffort } from '../src/runner/execute.ts'
import { setup } from './helpers.ts'

function inventory(): Harness[] {
  return harnessAdapters.map(({ id, capabilities }) => ({
    id,
    capabilities,
    status: 'ready',
    version: '1.0',
    path: '/bin/' + id,
    candidates: [],
    source: 'cli',
    sourceLabel: 'CLI',
    preference: { mode: 'auto', customPath: null },
    models: ['model'],
    cliEfforts: ['high', 'low'],
    configuredModel: 'model',
    reasoning: { model: { levels: ['low'], defaultLevel: 'low' } }
  }))
}
const appCapabilities = {
  extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } }
}
function client(r: Runner) {
  const handle = createProtocol(r)
  let id = 0
  const rpc = async (method: string, params: unknown = {}) =>
    JSON.parse(JSON.stringify(await handle({ jsonrpc: '2.0', id: ++id, method, params })))
  const call = (name: string, args = {}) => rpc('tools/call', { name, arguments: args })
  async function handshake(capabilities: object = appCapabilities, protocolVersion = '2025-03-26') {
    const init = await rpc('initialize', {
      protocolVersion,
      capabilities,
      clientInfo: { name: 'test', version: '1' }
    })
    assert.deepEqual(init.result.capabilities.resources, { listChanged: false })
    assert.equal((await rpc('resources/list')).error.code, -32002)
    await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })
  }
  return { rpc, call, handshake, handle }
}

test('resource lifecycle, HTML override validation and batch limits', async (t) => {
  const { root } = setup(t),
    r = new Runner()
  const { rpc, handshake, handle } = client(r)
  const previous = process.env.HARNESSCUE_APP_HTML
  delete process.env.HARNESSCUE_APP_HTML
  try {
    const uri = monitorUri
    for (const method of ['resources/list', 'resources/read'])
      assert.equal((await rpc(method, { uri })).error.code, -32002)
    await handshake()
    const meta = { ui: { prefersBorder: false } },
      mimeType = 'text/html;profile=mcp-app'
    assert.deepEqual((await rpc('resources/list')).result.resources, [
      {
        uri,
        name: 'HarnessCue Monitor',
        description: 'HarnessCue 实时任务、模型与会话监控面板',
        mimeType,
        _meta: meta
      }
    ])
    const resource = (await rpc('resources/read', { uri })).result.contents[0]
    assert.equal(resource.text, readFileSync('src/ui/monitor.generated.html', 'utf8'))
    assert.equal((await rpc('resources/read', { uri: 'ui://other' })).error.code, -32002)
    assert.equal((await rpc('resources/read', { uri: 2 })).error.code, -32602)
    process.env.HARNESSCUE_APP_HTML = root
    const read = () => rpc('resources/read', { uri })
    assert.equal((await read()).error.code, -32603)
    const linked = join(root, 'linked')
    const nested = join(root, 'workspace', 'app.html')
    writeFileSync(nested, 'untrusted')
    symlinkSync(join(root, 'workspace'), linked, process.platform === 'win32' ? 'junction' : 'dir')
    process.env.HARNESSCUE_APP_HTML = join(linked, 'app.html')
    assert.equal((await read()).error.code, -32603)
    const file = join(root, 'app.html')
    process.env.HARNESSCUE_APP_HTML = file
    assert.equal((await read()).error.code, -32603)
    for (const text of ['', '   ', '<main>one</main>', '<main>two</main>']) {
      writeFileSync(file, text)
      if (text.trim())
        assert.deepEqual((await read()).result.contents, [{ uri, mimeType, text, _meta: meta }])
      else assert.equal((await read()).error.code, -32603)
    }
    await assert.rejects(
      readMonitor(async (path, flags) => {
        renameSync(file, file + '.old')
        writeFileSync(file, '<main>new</main>')
        return open(path, flags)
      }),
      /changed/
    )
    truncateSync(file, 10 * 1024 * 1024)
    assert.equal((await read()).error.code, -32603)
    truncateSync(file, 10 * 1024 * 1024 - 1)
    assert.equal((await read()).result.contents[0].text.length, 10 * 1024 * 1024 - 1)
    const batch = Array.from({ length: 33 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' }))
    assert.deepEqual(await handle(batch), {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32003, message: 'Batch size exceeds limit (32)' }
    })
    assert.match(JSON.stringify(await handle([])), /-32600/)
    assert.match(JSON.stringify(await handle([...batch, { method: 'initialize' }])), /-32600/)
    assert.equal(((await handle(batch.slice(1))) as unknown[]).length, 32)
  } finally {
    if (previous === undefined) delete process.env.HARNESSCUE_APP_HTML
    else process.env.HARNESSCUE_APP_HTML = previous
    await r.close()
  }
})

test('self-contained UI uses hash-authorized script and style with no external assets', () => {
  const html = readFileSync('src/ui/monitor.generated.html', 'utf8').replaceAll('\r\n', '\n')
  assert.ok(Buffer.byteLength(html) > 0 && Buffer.byteLength(html) < 10 * 1024 * 1024)
  assert.match(html, /default-src 'none'/)
  assert.doesNotMatch(html, /<script[^>]*\bsrc\s*=|<link[^>]*\bhref\s*=|innerHTML\s*=/i)
  for (const tag of ['script', 'style']) {
    const body = html.split('<' + tag + '>')[1].split('</' + tag + '>')[0]
    assert.ok(body.length > 100)
    assert.ok(html.includes("'sha256-" + createHash('sha256').update(body).digest('base64') + "'"))
  }
  assert.match(html, /harness_app_snapshot/)
})

test('UI --check detects missing and stale HTML without writing, escapes CSS before hashing', (t) => {
  const root = mkdtempSync(join(process.cwd(), 'hc-ui-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const ui = join(root, 'src', 'ui')
  mkdirSync(ui, { recursive: true })
  mkdirSync(join(root, 'scripts'))
  copyFileSync('scripts/build-ui.ts', join(root, 'scripts', 'build-ui.ts'))
  copyFileSync('src/ui/template.html', join(ui, 'template.html'))
  writeFileSync(join(ui, 'monitor.ts'), 'void 0')
  writeFileSync(join(ui, 'styles.css'), '/* </StYle><script>bad()</script> */')
  const run = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, ['scripts/build-ui.ts', ...args], {
      cwd,
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10000
    }).status
  const target = join(ui, 'monitor.generated.html')
  assert.equal(run(process.cwd(), '--check'), 0)
  assert.equal(run(root, '--check'), 1)
  assert.ok(!existsSync(target))
  assert.equal(run(root), 0)
  assert.equal(run(root, '--check'), 0)
  const html = readFileSync(target, 'utf8')
  writeFileSync(join(ui, 'styles.css'), 'body{color:blue}')
  assert.equal(run(root, '--check'), 1)
  assert.equal(readFileSync(target, 'utf8'), html)
  assert.equal(run(root), 0)
  assert.equal(run(root, '--check'), 0)
  assert.equal(html.match(/<\/style>/gi)?.length, 1)
  const css = html.split('<style>')[1].split('</style>')[0]
  assert.ok(css.includes('bad()'))
  assert.ok(html.includes("'sha256-" + createHash('sha256').update(css).digest('base64') + "'"))
})

test('one public monitor, private snapshot, selected task and redacted, bounded results', async () => {
  const r = new Runner(new Storage(':memory:'))
  const { rpc, call, handshake } = client(r)
  let refreshed = false
  r.list = async (args) => {
    refreshed = Boolean(args?.refresh)
    return inventory().map((h) => ({
      ...h,
      path: 'https://user:MOCKSECRET@example.org',
      models: ['model', ...Array.from({ length: 2500 }, (_, i) => 'big-model-' + i)]
    }))
  }
  try {
    await handshake()
    const tools = (await rpc('tools/list')).result.tools
    assert.equal(tools.filter((t: any) => !t._meta?.ui?.visibility).length, 9)
    const [open, privateTool] = ['harness_open_monitor', 'harness_app_snapshot'].map((name) =>
      tools.find((t: any) => t.name === name)
    )
    assert.deepEqual(open._meta, {
      ui: { resourceUri: monitorUri },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'HarnessCue' },
          { type: 'global', title: 'HarnessCue' }
        ]
      }
    })
    assert.deepEqual(privateTool._meta, { ui: { visibility: ['app'] } })
    assert.ok(privateTool.annotations.readOnlyHint)
    assert.equal((await call(open.name, { tab: 'bad' })).error.code, -32602)
    assert.equal((await call(privateTool.name, { limit: 101 })).error.code, -32602)
    const task: Task = {
      harness: 'codex',
      task_id: '0',
      mode: 'read',
      effective_mode: 'read',
      status: 'failed',
      model: 'm',
      effort: 'low',
      cwd: '/repo',
      created_at: 1,
      finished_at: 3,
      duration_ms: 2,
      error: 'api_key=MOCKSECRET',
      warning: 'Authorization: Bearer MOCKSECRET',
      reply: 'password=MOCKSECRET\n' + '中"'.repeat(200000),
      activity: [{ kind: 'thinking', detail: 'useful step', seq: 1, label: 'plan', at: 'now' }]
    }
    r.db.save(task)
    for (let i = 1; i <= 35; i++) r.db.save({ ...task, task_id: String(i), reply: 'short' })
    r.db.bind({
      harness: 'codex',
      session_key: 'token=MOCKSECRET',
      cwd: '/repo',
      mode: 'read',
      effort: null,
      model: null,
      requestedEffort: null,
      requestedModel: null,
      updated_at: 2,
      nativeSessionId: 'PRIVATE-HANDLE'
    })
    const initial = (await call(open.name)).result
    assert.equal(initial.structuredContent.tab, 'tasks')
    assert.equal(initial.structuredContent.tasks.length, 30)
    assert.equal(initial.structuredContent.tasks[0].task_id, '35')
    assert.ok(initial.content[0].text.length < 256)
    const specific = (await call(open.name, { task_id: '0', tab: 'sessions' })).result
    assert.equal(specific.structuredContent.tab, 'sessions')
    assert.equal(specific.structuredContent.task_id, '0')
    const snapshot = (
      await call(privateTool.name, { task_id: '0', limit: 2, refresh_harnesses: true })
    ).result
    assert.ok(refreshed)
    assert.deepEqual(JSON.parse(snapshot.content[0].text), snapshot.structuredContent)
    const view = snapshot.structuredContent
    assert.equal(view.tasks.length, 2)
    assert.equal(view.harnesses.length, harnessAdapters.length)
    assert.equal(view.sessions.length, 1)
    assert.equal(view.detail.task_id, '0')
    assert.equal(view.detail.activity[0].detail, 'useful step')
    assert.ok(view.detail.warning && view.detail.error && view.detail.reply && view.truncated)
    for (const result of [initial, specific, snapshot]) {
      const raw = JSON.stringify(result)
      assert.doesNotMatch(raw, /MOCKSECRET|PRIVATE-HANDLE/)
      assert.ok(Buffer.byteLength(raw) < statusBudget)
    }
    const standard = await call('harness_sessions', { action: 'list' })
    assert.equal(standard.result.structuredContent, undefined)
    assert.doesNotMatch(JSON.stringify(standard), /MOCKSECRET|PRIVATE-HANDLE|nativeSessionId/)
    assert.equal(JSON.parse(standard.result.content[0].text).sessions[0].masked, true)
    const oldTool = (await call('harness_status', { limit: 1 })).result
    assert.equal(oldTool.structuredContent, undefined)
    assert.equal(JSON.parse(oldTool.content[0].text).tasks.length, 1)
  } finally {
    await r.close()
  }
})

test('unsupported explicit efforts never reach the model CLI', async (t) => {
  for (const h of inventory()) {
    assert.throws(() => validateEffort(h, 'model', 'high'), /effort/)
    assert.throws(
      () =>
        validateEffort(
          { ...h, capabilities: { ...h.capabilities, supportsEffort: false } },
          'model',
          'low'
        ),
      /effort/
    )
    if (h.id === 'antigravity')
      assert.throws(() => validateEffort(h, 'variant-high', 'low'), /effort/)
    if (h.id === 'copilot') assert.throws(() => validateEffort(h, 'model', 'low'), /effort/)
    else validateEffort(h, 'model', 'low')
    validateEffort(h, 'model', null)
  }
  const { root, cwd } = setup(t),
    r = new Runner()
  try {
    const task = await r.start({ harness: 'claude', prompt: 'hello', cwd, effort: 'impossible' })
      .done
    assert.equal(task.status, 'failed')
    assert.match(task.error!, /effort/)
    assert.ok(!existsSync(join(root, 'invocations')))
  } finally {
    await r.close()
  }
})

for (const version of ['2024-11-05', '2025-03-26'])
  test('text-only host negotiates nine tools and live counts ' + version, async () => {
    const runner = new Runner(new Storage(':memory:'))
    runner.list = async () => inventory()
    try {
      for (const status of ['running', 'queued'] as const)
        runner.db.save({
          task_id: status,
          harness: 'claude',
          cwd: '/repo',
          mode: 'read',
          effective_mode: 'read',
          created_at: 1,
          duration_ms: 0,
          status
        })
      runner.db.bind({
        session_key: 'token=MOCKSECRET',
        cwd: '/repo',
        harness: 'claude',
        mode: 'read',
        nativeSessionId: 'MOCKSECRET',
        model: null,
        requestedModel: null,
        effort: null,
        requestedEffort: null,
        updated_at: 1
      })
      for (const caps of [
        {},
        { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html'] } } }
      ]) {
        const { rpc, call, handshake } = client(runner)
        await handshake(caps, version)
        const list = (await rpc('tools/list')).result.tools
        assert.equal(list.length, 9)
        assert.ok(!list.some((tool: { name: string }) => tool.name === 'harness_app_snapshot'))
        assert.ok(
          !list.find((tool: { name: string }) => tool.name === 'harness_open_monitor')._meta
        )
        assert.match((await call('harness_app_snapshot')).error.message, /MCP Apps/)
        const result = (await call('harness_open_monitor')).result
        assert.equal(result.structuredContent, undefined)
        const summary = result.content[0].text
        assert.match(
          summary,
          /未声明 MCP Apps UI.*io.modelcontextprotocol.*text\/html;profile=mcp-app.*enable_mcp_apps/
        )
        assert.match(summary, /运行中 1.*排队中 1.*会话 1/)
        assert.match(summary, /就绪 Harness 6\/6/)
        assert.doesNotMatch(summary, /已打开|MOCKSECRET/)
      }
    } finally {
      await runner.close()
    }
  })

test('all seven legacy tools return redacted JSON text only and bound large responses', async (t) => {
  const { cwd } = setup(t)
  const runner = new Runner(new Storage(':memory:'))
  const { call, handshake } = client(runner)
  const secret = 'token=MOCKSECRET'
  const standard = async (name: string, args: object) => {
    const res = await call('harness_' + name, args)
    const wire = JSON.stringify(res)
    assert.ok(Buffer.byteLength(wire) < 1024 * 1024, name)
    assert.doesNotMatch(wire, /MOCKSECRET|PRIVATE-HANDLE|nativeSessionId|structuredContent/)
    assert.equal(res.result?.isError, undefined, res.error?.message)
    return JSON.parse(res.result.content[0].text)
  }
  try {
    await handshake()
    runner.list = async () =>
      inventory().map((h) => ({
        ...h,
        path: '/bin/' + secret,
        preferenceError: secret,
        candidates: [
          {
            source: 'cli',
            sourceLabel: secret,
            status: 'ready',
            version: secret,
            path: secret,
            note: secret
          }
        ],
        models: [secret],
        configuredModel: secret,
        preference: { mode: 'custom', customPath: secret },
        reasoning: { [secret]: { levels: [secret], defaultLevel: secret } }
      }))
    assert.equal((await standard('list', {})).harnesses.length, harnessAdapters.length)
    const base = {
      harness: 'claude',
      cwd,
      session_key: secret,
      effort: 'low',
      model: 'claude-sonnet-4-6'
    }
    for (const tool of ['ask', 'run']) {
      const task = await standard(tool, { ...base, prompt: 'x'.repeat(600 * 1024) })
      assert.equal(task.truncated, true)
      assert.equal(task.status, 'succeeded')
      assert.ok(task.reply.length > 0)
    }
    const { task_id } = await standard('start', { ...base, prompt: 'slow' })
    await standard('cancel', { task_id })
    runner.db.save({
      task_id: 'meta',
      harness: 'claude',
      cwd: secret,
      model: secret,
      effort: secret,
      status: 'succeeded',
      mode: 'read',
      effective_mode: 'read',
      created_at: 1,
      duration_ms: 1,
      phase: secret
    })
    const meta = (await standard('status', { task_id: 'meta' })).tasks[0]
    assert.match(meta.cwd, /REDACTED/)
    for (let i = 0; i < 1400; i++)
      runner.db.bind({
        session_key: secret + '-' + i,
        harness: 'claude',
        mode: 'read',
        cwd: '/repo/' + secret,
        model: secret,
        effort: null,
        requestedEffort: null,
        requestedModel: null,
        nativeSessionId: 'PRIVATE-HANDLE',
        updated_at: i
      })
    const result = await standard('sessions', { action: 'list' })
    assert.equal(result.truncated, true)
    assert.ok(result.sessions.length > 0 && result.sessions.length < 1400)
    assert.ok(result.sessions.every((item: { masked: boolean }) => item.masked))
    for (const name of ['harness_open_monitor', 'harness_app_snapshot']) {
      const response = await call(name, { task_id: 'meta' })
      assert.ok(response.result.structuredContent)
      assert.doesNotMatch(JSON.stringify(response), /MOCKSECRET|PRIVATE-HANDLE|nativeSessionId/)
    }
  } finally {
    await runner.close()
  }
})

test('Claude text checks live provider declarations', async (t) => {
  const { cwd, root } = setup(t)
  const r = new Runner()
  const input = { cwd, prompt: 'test', mode: 'text' as const, effort: 'low' }
  const config = join(root, 'settings.json')
  const env = {
    CLAUDE_CODE_USE_BEDROCK: '1',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'vendor-model',
    ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES: 'tools',
    ANTHROPIC_MODEL: 'sonnet'
  }
  for (const key of Object.keys(env)) {
    const old = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (old !== undefined) process.env[key] = old
    })
  }
  try {
    writeFileSync(config, JSON.stringify({ env }))
    const rejected = await r.start({ ...input, harness: 'claude' }).done
    assert.equal(rejected.status, 'failed')
    assert.match(rejected.error!, /effort/)
    assert.ok(!existsSync(join(root, 'invocations')))
    env.ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES = 'tools,effort'
    writeFileSync(config, JSON.stringify({ env }))
    const accepted = await r.start({ ...input, harness: 'claude' }).done
    assert.equal(accepted.status, 'succeeded', accepted.error)
  } finally {
    await r.close()
  }
})

test('Antigravity uses the live selection in both directions instead of stale defaults', async (t) => {
  const { root, cwd } = setup(t)
  const catalog = inventory().find((h) => h.id === 'antigravity')!
  catalog.path = process.env.HARNESSCUE_ENTRY_CLAUDE!
  catalog.reasoning.fresh = { levels: ['high'], defaultLevel: null }
  let model = 'fresh'
  t.mock.method(antigravitySettings, 'read', async () => ({ model }))
  // Native agy requires an executable, not a Windows .cmd fixture. Observe the final
  // arguments at the launch boundary without weakening the script argument guards.
  const adapter = harnessAdapter('antigravity')
  const prepare = adapter.prepareCall!
  const ready = new Error('ready to launch')
  let flags: string[] = []
  adapter.prepareCall = async (options) => {
    const prepared = await prepare(options)
    flags = prepared.flags
    return prepared
  }
  t.after(() => {
    adapter.prepareCall = prepare
  })
  const run = async () => {
    const task: Task = {
      mode: 'write',
      effective_mode: 'write',
      task_id: 'live',
      harness: catalog.id,
      cwd,
      created_at: 1,
      duration_ms: 0,
      status: 'running'
    }
    await execute(
      task,
      { harness: catalog.id, prompt: 'check', effort: 'high' },
      catalog,
      {
        beforeWrite() {
          throw ready
        }
      },
      new AbortController().signal,
      () => {}
    )
  }
  await assert.rejects(run(), (error) => error === ready)
  assert.equal(flags[flags.indexOf('--model') + 1], 'fresh')
  assert.equal(flags[flags.indexOf('--effort') + 1], 'high')
  catalog.configuredModel = 'fresh'
  model = 'model'
  await assert.rejects(run(), /effort/)
  model = 'variant-high'
  await assert.rejects(run(), /effort/)
  assert.ok(!existsSync(join(root, 'invocations')))
})

test('text monitor excludes only local pending terminals until their retry succeeds', async (t) => {
  const { cwd } = setup(t)
  const r = new Runner(),
    peer = new Storage()
  r.list = async () => inventory()
  const save = r.db.save.bind(r.db)
  let failing = true
  r.db.save = (task, path) => {
    if (failing && ['cancelled', 'succeeded'].includes(task.status)) throw new Error('fixture')
    save(task, path)
  }
  try {
    for (const status of ['running', 'queued'] as const)
      peer.save({
        task_id: 'peer-' + status,
        harness: 'claude',
        cwd,
        mode: 'read',
        effective_mode: 'read',
        created_at: 1,
        duration_ms: 0,
        status
      })
    const { call, handshake } = client(r)
    await handshake({})
    const summary = async () => (await call('harness_open_monitor')).result.content[0].text
    const input = { harness: 'claude' as const, cwd, mode: 'read' as const, prompt: 'ok' }
    const running = r.start(input),
      queued = r.start(input)
    assert.equal((await r.cancel(queued.task_id)).status, 'cancelled')
    assert.equal((await running.done).status, 'succeeded')
    assert.equal(r.db.monitorCounts().running, 2)
    assert.equal(r.db.monitorCounts().queued, 2)
    const pending = await summary()
    assert.match(pending, /运行中 1.*排队中 1/)
    assert.match(pending, /有 2 个已结束任务终态待补写 SQLite/)
    failing = false
    const until = Date.now() + 3000
    while (r.monitorCounts().unsaved && Date.now() < until) await delay(25)
    const persisted = await summary()
    assert.match(persisted, /运行中 1.*排队中 1/)
    assert.doesNotMatch(persisted, /待补写/)
    assert.equal(r.db.task(queued.task_id)?.status, 'cancelled')
    assert.equal(r.db.task(running.task_id)?.status, 'succeeded')
  } finally {
    failing = false
    await r.close()
    peer.close()
  }
})

test('built read-only monitor labels CLI capabilities and hides cleanup and reset controls', async (t) => {
  env(t, 'HARNESSCUE_PERSIST_SESSIONS', 'never')
  const r = new Runner(new Storage(':memory:'), { readOnly: true })
  r.list = async () => inventory()
  try {
    const tree = {
      worktree_id: 'tree',
      repo_root: 'repo',
      worktree_path: 'tree',
      base_commit: 'a'.repeat(40),
      status: 'retained' as const,
      changed_files: [],
      changed_files_total: 0,
      diff_stat: ''
    }
    r.db.worktrees.register('task', tree)
    r.db.save({
      task_id: 'task',
      fast: true,
      harness: 'codex',
      cwd: 'repo',
      mode: 'write',
      effective_mode: 'write',
      worktree: tree,
      created_at: 1,
      duration_ms: 0,
      status: 'succeeded'
    })
    r.db.bind({
      session_key: 'test',
      cwd: 'repo',
      harness: 'claude',
      mode: 'read',
      nativeSessionId: 'session',
      model: null,
      requestedModel: null,
      effort: null,
      requestedEffort: null,
      updated_at: 1
    })
    const check = t.mock.method(r.db, 'reconcileDeadOwners')
    await monitorCleanup(r, 'task', 'tree')
    assert.ok(check.mock.callCount() > 0 && check.mock.calls.every((call) => !call.arguments[0]))
  } finally {
    await r.close()
  }
})

test('app-only ordering persists across restart and resets without changing harness_list', async (t) => {
  setup(t)
  env(t, 'HARNESSCUE_PERSIST_SESSIONS', 'always')
  const ids = inventory().map((h) => h.id)
  const r = new Runner({ readOnly: true })
  r.list = async () => inventory()
  try {
    assert.deepEqual(r.db.harnessOrder(), [])
    assert.deepEqual(
      r.db.setHarnessOrder([
        'claude',
        '__proto__',
        'bad',
        'claude',
        'constructor'
      ] as Harness['id'][]),
      ['claude']
    )
    const { call, handshake } = client(r)
    await handshake()
    for (const invalid of [['bad'], Array(33).fill('codex'), 'claude'])
      assert.equal(
        (await call('harness_app_snapshot', { harness_order: invalid })).error.code,
        -32602
      )
    const view = (await call('harness_app_snapshot', { harness_order: ['dsh', 'claude', 'dsh'] }))
      .result.structuredContent
    assert.equal(view.persistSessions, 'always')
    assert.deepEqual(view.harnessOrder, ['dsh', 'claude'])
    assert.deepEqual(
      view.harnesses.map((h: Harness) => h.id),
      ['dsh', 'claude', ...ids.filter((id) => id !== 'dsh' && id !== 'claude')]
    )
    assert.deepEqual(
      JSON.parse((await call('harness_list')).result.content[0].text).harnesses.map(
        (h: Harness) => h.id
      ),
      ids
    )
  } finally {
    await r.close()
  }
  const peer = new Runner()
  peer.list = async () => inventory()
  try {
    const { call, handshake } = client(peer)
    await handshake()
    assert.deepEqual((await call('harness_open_monitor')).result.structuredContent.harnessOrder, [
      'dsh',
      'claude'
    ])
    const reset = (await call('harness_app_snapshot', { harness_order: [] })).result
      .structuredContent
    assert.deepEqual(
      reset.harnesses.map((h: Harness) => h.id),
      ids
    )
    assert.deepEqual(peer.db.harnessOrder(), [])
  } finally {
    await peer.close()
  }
})

test('built-in monitor pins the first successful HTML and bypasses it for overrides and injected opens', async (t) => {
  const { root } = setup(t)
  const previous = process.env.HARNESSCUE_APP_HTML
  delete process.env.HARNESSCUE_APP_HTML
  t.after(() => {
    if (previous === undefined) delete process.env.HARNESSCUE_APP_HTML
    else process.env.HARNESSCUE_APP_HTML = previous
  })
  const file = join(root, 'monitor.html')
  const reader = () => createMonitorReader(pathToFileURL(file))
  const lazy = reader()
  await lazy.preloadMonitor()
  await assert.rejects(lazy.readMonitor(), { code: 'ENOENT' })
  writeFileSync(file, 'initial')
  const startup = reader()
  await startup.preloadMonitor()
  const first = await lazy.readMonitor()
  first.contents[0].text = 'changed by caller'
  first.contents[0]._meta.ui.prefersBorder = true
  writeFileSync(file, 'upgraded')
  for (const r of [startup, lazy]) {
    const [item] = (await r.readMonitor()).contents
    assert.equal(item.text, 'initial')
    assert.equal(item._meta.ui.prefersBorder, false)
    assert.equal(
      (await r.readMonitor((path, flags) => open(path, flags))).contents[0].text,
      'upgraded'
    )
    assert.equal((await r.readMonitor()).contents[0].text, 'initial')
  }
  process.env.HARNESSCUE_APP_HTML = file
  const overridden = reader()
  await overridden.preloadMonitor()
  for (const version of ['override-1', 'override-2']) {
    writeFileSync(file, version)
    assert.equal((await startup.readMonitor()).contents[0].text, version)
  }
  delete process.env.HARNESSCUE_APP_HTML
  assert.equal((await overridden.readMonitor()).contents[0].text, 'override-2')
  assert.equal((await startup.readMonitor()).contents[0].text, 'initial')
})

test('built monitor keeps version guidance through refresh and errors and clears it on recovery', async () => {
  const snapshot = (serverVersion?: string) => ({
    content: [],
    structuredContent: {
      serverVersion,
      tasks: [],
      harnesses: [],
      sessions: [],
      worktrees: [],
      truncated: false
    }
  })
  const old = '0.2.0-rc.5'
  const warning = `当前看板版本（${appVersion}）与后台 MCP 服务版本（${old}）不一致，后台服务较旧，请在宿主中重载 MCP 服务或重启客户端。`
  const error = 'calling "tools/call": Invalid params'
  let calls = 0
  let response: unknown = snapshot(old)
  const { elements, wait } = mountMonitor(snapshot(appVersion), async (params) => {
    calls++
    assert.equal(params.name, 'harness_app_snapshot')
    return response
  })
  await wait('暂无任务')
  const status = elements['#status'],
    notice = elements['#notice'],
    refresh = elements['#refresh']
  const settled = async () => {
    const deadline = Date.now() + 3000
    while (refresh.disabled && Date.now() < deadline) await delay(10)
    assert.ok(!refresh.disabled)
  }
  await settled()
  assert.ok(notice.hidden)
  assert.doesNotMatch(status.text, /（看板/)
  refresh.onclick()
  await settled()
  assert.ok(status.text.includes('服务 ' + old + '（看板 ' + appVersion + '）'))
  assert.equal(notice.textContent, warning)
  assert.ok(!notice.hidden)
  let writes = 0
  for (const key of ['textContent', 'hidden'] as const) {
    let current = notice[key]
    Object.defineProperty(notice, key, {
      get: () => current,
      set: (value) => {
        writes++
        current = value
      }
    })
  }
  refresh.onclick()
  await settled()
  assert.equal(writes, 0)
  const before = calls
  elements.dialog.showModal()
  elements['#auto'].checked = true
  elements.dialog.close()
  assert.ok(refresh.disabled)
  elements['#auto'].checked = false
  await settled()
  assert.equal(calls, before + 1)
  assert.equal(writes, 0)
  response = { isError: true, content: [{ type: 'text', text: error }] }
  refresh.onclick()
  assert.equal(notice.textContent, warning)
  await settled()
  assert.ok(notice.textContent.includes(error))
  assert.ok(notice.textContent.includes(warning))
  for (const version of [old, undefined, appVersion]) {
    response = snapshot(version)
    refresh.onclick()
    assert.equal(notice.textContent, version === appVersion ? '' : warning)
    await settled()
    assert.equal(notice.textContent, version === old ? warning : '')
    assert.equal(notice.hidden, version !== old)
  }
  response = { isError: true, content: [{ type: 'text', text: error }] }
  refresh.onclick()
  await settled()
  assert.equal(notice.textContent, error)
  const [major, minor, patch] = appVersion.split('-')[0].split('.').map(Number)
  if (!appVersion.includes('-')) {
    for (const version of [`${major}.${minor}.${patch}-rc.10`, `${major}.${minor}.${patch}-rc.1`]) {
      response = snapshot(version)
      refresh.onclick()
      await settled()
      assert.match(notice.textContent, /后台服务较旧，请在宿主中重载 MCP 服务或重启客户端/)
      assert.doesNotMatch(notice.textContent, /关闭并重新打开看板/)
    }
  }
  for (const version of [
    `${major}.${minor}.${patch + 1}-rc.1`,
    `${major}.${minor}.${patch + 1}`,
    `${major}.${minor + 8}.0-rc.1`
  ]) {
    response = snapshot(version)
    refresh.onclick()
    await settled()
    assert.match(notice.textContent, /看板页面较旧，请关闭并重新打开看板/)
    assert.doesNotMatch(notice.textContent, /重载 MCP/)
  }
  response = snapshot('unknown')
  refresh.onclick()
  await settled()
  assert.match(notice.textContent, /重载 MCP 服务或重新打开看板/)
})

test('monitor budget preserves surrogate pairs at reply, error and warning boundaries', async () => {
  const r = new Runner(new Storage(':memory:'))
  r.list = async () => []
  try {
    const { call, handshake } = client(r)
    await handshake()
    const task = {
      task_id: 'emoji',
      harness: 'claude',
      mode: 'text',
      effective_mode: 'text',
      cwd: '.',
      created_at: 1,
      duration_ms: 0,
      status: 'failed'
    } as const
    const detail = async (task_id: string) =>
      (await call('harness_app_snapshot', { task_id })).result.structuredContent.detail
    r.db.save({ ...task, reply: 'a'.repeat(40000) + '😀' + 'b'.repeat(40000) })
    const half = await detail(task.task_id)
    assert.ok(half.truncated && half.reply.isWellFormed())
    assert.equal(half.reply, 'a'.repeat(40000))
    const head = 'h'.repeat(1023) + '😀',
      tail = '😀' + 't'.repeat(1023)
    r.db.save({
      ...task,
      task_id: 'fallback',
      error: head + 'e'.repeat(70000),
      warning: 'w'.repeat(70000) + tail,
      reply: head + 'reply'
    })
    const fallback = await detail('fallback')
    assert.ok(fallback.truncated)
    for (const field of ['reply', 'error', 'warning']) {
      assert.ok(fallback[field].isWellFormed(), field)
      assert.equal(fallback[field].length, 1023)
    }
  } finally {
    await r.close()
  }
})

test('SQLite status capacity excludes prompts and preview errors preserve Unicode', async () => {
  const r = new Runner(new Storage(':memory:'))
  r.list = async () => []
  try {
    const { call, handshake } = client(r)
    await handshake()
    const task: Task = {
      task_id: 'long',
      status: 'succeeded',
      harness: 'codex',
      mode: 'text',
      effective_mode: 'text',
      created_at: 1,
      duration_ms: 0,
      cwd: '.',
      prompt: '😀'.repeat(16384),
      reply: 'x'.repeat(460 * 1024)
    }
    r.db.save(task)
    const status = JSON.parse(
      (await call('harness_status', { task_id: 'long' })).result.content[0].text
    ).tasks[0]
    assert.equal(status.reply.length, task.reply!.length)
    assert.ok(!('prompt' in status))
    assert.equal(r.db.task('long', true)?.prompt, task.prompt)
    const detail = async (task_id: string) =>
      (await call('harness_app_snapshot', { task_id })).result.structuredContent.detail
    assert.ok((await detail('long')).prompt.startsWith('😀'))
    const prefix = 'a'.repeat(1023)
    r.db.save({
      ...task,
      task_id: 'error',
      reply: 'x'.repeat(statusBudget),
      error: prefix + '😀end'
    })
    const error = (await detail('error')).error
    assert.ok(error.isWellFormed())
    assert.equal(error, prefix)
  } finally {
    await r.close()
  }
})

test('only selected detail shows a collapsed prompt and refresh preserves expansion', async () => {
  const r = new Runner(new Storage(':memory:'))
  r.list = async () => []
  try {
    const { call, handshake } = client(r)
    await handshake()
    const task: Task = {
      task_id: 'old',
      status: 'succeeded',
      harness: 'codex',
      mode: 'text',
      effective_mode: 'text',
      created_at: 1,
      duration_ms: 0,
      cwd: '.'
    }
    r.db.save(task)
    r.db.save({
      ...task,
      task_id: 'new',
      prompt: '<b>hello</b> password=SECRET',
      activity: [{ kind: 'thinking', at: 'now', label: 'recent', seq: 1 }]
    })
    const load = async (task_id: string) => (await call('harness_app_snapshot', { task_id })).result
    const initial = await load('new')
    assert.doesNotMatch(JSON.stringify(initial), /SECRET/)
    assert.ok(initial.structuredContent.tasks.every((row: Task) => !('prompt' in row)))
    assert.match(initial.structuredContent.detail.prompt, /REDACTED/)
    let next = initial
    const { elements, wait } = mountMonitor(initial, async () => next)
    await wait('派发提示词')
    const panel = () =>
      elements.main.querySelectorAll('details').find((el) => el.dataset.id === 'task-prompt')
    assert.equal(panel()!.open, false)
    assert.equal(panel()!.children[1].tag, 'pre')
    assert.ok(
      elements.main.text.indexOf('派发提示词') < elements.main.text.indexOf('近期活动与思考')
    )
    panel()!.open = true
    const refresh = async () => {
      elements['#refresh'].onclick()
      for (let i = 0; i < 200 && elements['#refresh'].disabled; i++) await delay(10)
      assert.ok(!elements['#refresh'].disabled)
    }
    const before = panel()
    await refresh()
    assert.notEqual(panel(), before)
    assert.ok(panel()!.open)
    r.db.save({ ...task, task_id: 'other', prompt: 'second prompt' })
    next = await load('other')
    await refresh()
    assert.equal(panel()!.open, false)
    next = await load('old')
    await refresh()
    assert.equal(panel(), undefined)
    r.db.save({
      ...task,
      task_id: 'big',
      prompt: 'a' + '😀'.repeat(20000),
      reply: '中'.repeat(18000),
      activity: [{ kind: 'thinking', at: 'now', label: 'recent', seq: 1 }]
    })
    const { detail } = (await load('big')).structuredContent
    assert.ok(detail.truncated && detail.prompt.isWellFormed())
    assert.ok(detail.prompt.length < 16384)
    assert.equal(detail.activity[0].label, 'recent')
    const json = JSON.stringify(detail)
    assert.ok(Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json)) + 8 <= 132 * 1024)
  } finally {
    await r.close()
  }
})

test('network badge appears in list and title until recovery', async () => {
  const task: Task = {
    task_id: 'net',
    status: 'running',
    harness: 'codex',
    mode: 'text',
    effective_mode: 'text',
    created_at: 1,
    duration_ms: 0,
    cwd: '.'
  }
  const page = (degraded: boolean) => {
    const detail = { ...task, network_issue: { degraded, since: 1, retries: 3 } }
    return {
      content: [],
      structuredContent: {
        serverVersion: appVersion,
        tasks: [detail],
        detail,
        harnesses: [],
        sessions: [],
        worktrees: [],
        truncated: false
      }
    }
  }
  const { elements, wait } = mountMonitor(page(true), async () => page(false))
  await wait('网络重连中')
  assert.equal(elements.main.matches('网络重连中（3 次）').length, 2)
  elements['#refresh'].onclick()
  for (let i = 0; i < 200 && elements['#refresh'].disabled; i++) await delay(10)
  assert.doesNotMatch(elements.main.text, /网络重连中/)
})
