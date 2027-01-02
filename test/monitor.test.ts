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
        assert.match(summary, /就绪 Harness 7\/7/)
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
  assert.ok(
    elements['#connection-details'].text.includes('服务 ' + old + '（看板 ' + appVersion + '）')
  )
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

const screenTask: Task = {
  task_id: 'reader',
  harness: 'codex',
  status: 'running',
  mode: 'read',
  effective_mode: 'read',
  cwd: 'workspace',
  created_at: 1,
  duration_ms: 1,
  prompt: 'review',
  read_only_dirs: ['one', 'two']
}
function screen(detail = screenTask, extra: object = {}) {
  return {
    content: [],
    structuredContent: {
      serverVersion: appVersion,
      tasks: [detail],
      detail,
      harnesses: [],
      sessions: [],
      worktrees: [],
      truncated: false,
      ...extra
    }
  }
}
async function settledUi(elements: ReturnType<typeof mountMonitor>['elements']) {
  for (let i = 0; i < 200 && elements['#refresh'].disabled; i++) await delay(10)
  assert.ok(!elements['#refresh'].disabled)
  await delay(20)
}
test('snapshot opts into full inventory; directories stay out of lists and respect the escaped detail budget', async () => {
  const r = new Runner(new Storage(':memory:'))
  try {
    const { call, handshake } = client(r)
    await handshake()
    const all = inventory()
    const visible = all.slice(0, -1)
    r.list = async (_args, _signal, includeAll) => (includeAll ? all : visible)
    r.db.save({
      ...screenTask,
      read_only_dirs: ['token=MOCKSECRET', ...Array(15).fill('😀'.repeat(2048))]
    })
    const initial = (await call('harness_app_snapshot')).result.structuredContent
    assert.equal(initial.harnesses.length, visible.length)
    assert.ok(!('read_only_dirs' in initial.tasks[0]))
    assert.ok(initial.detail.truncated)
    assert.doesNotMatch(JSON.stringify(initial), /MOCKSECRET/)
    assert.match(initial.detail.read_only_dirs[0], /REDACTED/)
    const json = JSON.stringify(initial.detail)
    assert.ok(Buffer.byteLength(json) + Buffer.byteLength(JSON.stringify(json)) + 8 <= 132 * 1024)
    const full = (await call('harness_app_snapshot', { include_all_harnesses: true })).result
      .structuredContent
    assert.equal(full.harnesses.length, all.length)
    assert.equal(
      JSON.parse((await call('harness_list')).result.content[0].text).harnesses.length,
      visible.length
    )
  } finally {
    await r.close()
  }
})
test('monitor preserves task disclosures, text scroll and focus across refresh and tabs', async () => {
  let response = screen()
  const { elements, tabs, wait, document } = mountMonitor(screen(), async () => response)
  await wait('外部只读参考目录 · 2')
  const panels = () => elements.main.querySelectorAll('details')
  assert.equal(panels().length, 2)
  for (const panel of panels()) {
    assert.equal(panel.open, false)
    panel.open = true
  }
  elements.main.querySelector('.prompt')!.scrollTop = 51
  tabs[2].onclick()
  tabs[0].onclick()
  assert.ok(panels().every((p) => p.open))
  assert.equal(elements.main.querySelector('.prompt')!.scrollTop, 51)
  elements.main.find('派发提示词')!.focus()
  elements['#refresh'].onclick()
  await settledUi(elements)
  assert.equal(document.activeElement, elements.main.find('派发提示词'))
  response = screen({ ...screenTask, read_only_dirs: ['<tag>'] })
  elements['#refresh'].onclick()
  await wait('<tag>')
  assert.ok(elements.main.find('外部只读参考目录'))
})
test('inventory toggle includes missing entries without granting moves or losing their slots', async () => {
  const [a, b, c] = inventory()
  const missing = { ...b, status: 'missing', note: 'broken' }
  const page = screen(screenTask, {
    tab: 'harnesses',
    harnessOrder: [a.id, b.id, c.id],
    harnesses: [a, missing, c]
  })
  const calls: Record<string, unknown>[] = []
  const { elements, wait } = mountMonitor(page, async (params) => {
    calls.push(params.arguments)
    return page
  })
  await wait('本机入口 · 已发现 2 · 就绪 2')
  assert.doesNotMatch(elements.main.text, /broken/)
  elements.main.find('显示全部支持的 Harness')!.onclick()
  await wait('未发现的入口 · 1')
  assert.ok(elements.main.find('broken'))
  assert.equal(elements.main.matches('↑').length, 2)
  assert.ok(elements.main.querySelectorAll('summary').every((s) => !s.find('↑')))
  elements.main.matches('↓')[0].onclick(new Event('click'))
  await settledUi(elements)
  assert.deepEqual(structuredClone(calls.at(-1)?.harness_order), [c.id, b.id, a.id])
  elements.main.find('全部重新扫描')!.onclick()
  await settledUi(elements)
  assert.ok(calls.every((args) => args.include_all_harnesses === true))
  elements.main.find('仅显示本机入口')!.onclick()
  await settledUi(elements)
  assert.equal(calls.at(-1)?.include_all_harnesses, undefined)
})
test('empty inventory advises reload when the backend rejects include_all_harnesses', async () => {
  const { elements, wait } = mountMonitor(screen(screenTask, { tab: 'harnesses' }), async () => ({
    isError: true,
    content: [{ type: 'text', text: 'Invalid params' }]
  }))
  await wait('显示全部支持的 Harness')
  assert.match(elements.main.text, /尚未发现本机入口/)
  elements.main.find('显示全部支持的 Harness')!.onclick()
  await settledUi(elements)
  assert.match(elements['#notice'].text, /重载 MCP/)
})
test('confirmation is revision bound and a successful reset cannot be replayed by refresh', async () => {
  const page = screen(screenTask, {
    tab: 'sessions',
    sessions: [{ harness: 'claude', session_key: 'review-key', cwd: '/project', updated_at: 1 }]
  })
  const calls: string[] = []
  const { elements, wait, send, document } = mountMonitor(page, async (params) => {
    calls.push(params.name)
    return params.name === 'harness_sessions'
      ? { content: [{ type: 'text', text: '{}' }] }
      : { isError: true, content: [{ type: 'text', text: 'offline' }] }
  })
  await wait('重置会话')
  const trigger = elements.main.find('重置会话')!
  trigger.focus()
  trigger.onclick()
  assert.equal(document.activeElement, elements['#back'])
  assert.match(elements.p.text, /review-key.*Claude Code.*project/)
  const stale = elements['#proceed'].onclick
  send({ method: 'ui/notifications/tool-result', params: page })
  await delay(30)
  assert.ok(!elements.dialog.open)
  stale()
  assert.equal(calls.length, 0)
  elements.main.find('重置会话')!.onclick()
  elements['#proceed'].onclick()
  await settledUi(elements)
  assert.match(elements['#operation-text'].text, /操作已完成，但状态刷新失败，请点击刷新重试/)
  elements['#refresh'].onclick()
  await settledUi(elements)
  assert.deepEqual(calls, ['harness_sessions', 'harness_app_snapshot', 'harness_app_snapshot'])
})
test('timeline retains a sequence anchor, reports eviction and follows selected task after busy refresh', async () => {
  const page = (start: number, id = 'reader') => {
    const detail = {
      ...screenTask,
      task_id: id,
      activity: Array.from({ length: 20 }, (_, i) => ({
        kind: 'phase' as const,
        label: 'step-' + (start + i),
        seq: start + i,
        at: 'now'
      }))
    }
    return screen(detail, { tasks: [screenTask, { ...screenTask, task_id: 'second' }] })
  }
  let start = 1
  const calls: string[] = []
  const { elements, wait } = mountMonitor(page(1), async (params) => {
    calls.push(params.arguments.task_id)
    await delay(25)
    return page(start, params.arguments.task_id)
  })
  await wait('✓ 跟随最新')
  await delay(20)
  const log = () => elements.main.querySelector('.timeline')!
  assert.equal(log().scrollTop, 600)
  log().scrollTop = 127
  log().onscroll()
  assert.ok(elements.main.find('已暂停跟随'))
  start = 3
  elements['#refresh'].onclick()
  await settledUi(elements)
  assert.equal(log().scrollTop, 67)
  assert.equal(calls[0], 'reader')
  start = 40
  elements['#refresh'].onclick()
  await settledUi(elements)
  assert.equal(log().scrollTop, 0)
  assert.ok(elements.main.find('较早活动已移出当前快照'))
  elements.main.find('↓ 回到底部')!.onclick()
  assert.equal(log().scrollTop, 600)
  log().scrollTop = 120
  log().onscroll()
  elements['#refresh'].onclick()
  elements.main.querySelectorAll('.task')[1].onclick()
  await settledUi(elements)
  assert.equal(calls.at(-1), 'second')
  assert.equal(log().scrollTop, 600)
  assert.ok(elements.main.find('✓ 跟随最新'))
})

test('host input and cancellation invalidate open confirmations, failed writes stay distinct', async () => {
  const calls: string[] = []
  const { elements, send, wait, document } = mountMonitor(screen(), async (p) => {
    calls.push(p.name)
    return { isError: true, content: [{ type: 'text', text: 'denied' }] }
  })
  await wait('取消任务')
  const trigger = elements.main.find('取消任务')!
  trigger.onclick()
  elements['#back'].onclick()
  assert.equal(document.activeElement, trigger)
  trigger.onclick()
  elements['#proceed'].onclick()
  await settledUi(elements)
  assert.match(elements['#operation-text'].text, /操作调用失败.*denied/)
  assert.match(elements['#connection-details'].text, /连续失败 0/)
  assert.match(elements['#status'].text, /已连接/)
  for (const method of ['ui/notifications/tool-input', 'ui/notifications/tool-cancelled']) {
    triggerVisible()
    const stale = elements['#proceed'].onclick
    send({ method, params: method.endsWith('input') ? { arguments: { tab: 'tasks' } } : {} })
    await delay(40)
    assert.ok(!elements.dialog.open, method)
    stale()
    if (method.endsWith('input')) {
      send({ method: 'ui/notifications/tool-result', params: screen() })
      await wait('取消任务')
    }
  }
  function triggerVisible() {
    elements.main.find('取消任务')!.onclick()
    assert.ok(elements.dialog.open)
  }
  assert.deepEqual(calls, ['harness_cancel'])
})

test('queued task selection preserves write outcomes without redundant snapshot calls', async () => {
  const second = { ...screenTask, task_id: 'second' }
  const tasks = [screenTask, second]
  for (const failed of [true, false]) {
    const calls: string[] = []
    let offline = !failed
    const { elements, wait } = mountMonitor(screen(screenTask, { tasks }), async (p) => {
      calls.push(p.name)
      if (p.name === 'harness_cancel') {
        await delay(40)
        return failed
          ? { isError: true, content: [{ type: 'text', text: 'denied' }] }
          : { content: [{ type: 'text', text: '{}' }] }
      }
      assert.equal(p.arguments.task_id, 'second')
      if (offline) return { isError: true, content: [{ type: 'text', text: 'offline' }] }
      return screen(second, { tasks })
    })
    await wait('取消任务')
    elements.main.find('取消任务')!.onclick()
    elements['#proceed'].onclick()
    elements.main.querySelectorAll('.task')[1].onclick()
    await settledUi(elements)
    const outcome = elements['#operation-text']
    assert.deepEqual(calls, ['harness_cancel', 'harness_app_snapshot'])
    assert.match(outcome.text, failed ? /操作调用失败.*denied/ : /操作已完成，但状态刷新失败/)
    elements['#refresh'].onclick()
    await settledUi(elements)
    assert.match(outcome.text, failed ? /操作调用失败.*denied/ : /操作已完成，但状态刷新失败/)
    offline = false
    elements['#refresh'].onclick()
    await settledUi(elements)
    assert.match(outcome.text, failed ? /操作调用失败.*denied/ : /状态已刷新/)
    elements['#dismiss-operation'].onclick()
    assert.ok(elements['#operation'].hidden)
  }
})
test('failed full inventory toggles retry the same target and preserve capability diagnostics', async () => {
  const page = screen(screenTask, { tab: 'harnesses' })
  const reasons = [
    'timeout include_all_harnesses',
    '-32602 Invalid params: host missing io.modelcontextprotocol/ui',
    '-32602',
    'unauthorized include_all_harnesses',
    'Invalid params: Not authorized to call harness_app_snapshot',
    'Invalid params: Not connected',
    'Invalid params: Host does not support serverTools',
    'Invalid params: unspecified host failure',
    '-32000 Server busy (include_all_harnesses=true)',
    '-32603 Internal error processing request: {"include_all_harnesses":true}'
  ]
  const legacyReasons = ['-32602 Invalid params', 'unsupported parameter include_all_harnesses']
  let count = 0
  const allErrors = [...reasons, ...legacyReasons]
  const { elements, wait } = mountMonitor(page, async (p) => {
    assert.equal(p.arguments.include_all_harnesses, true)
    const text = allErrors[count++]
    return text ? { isError: true, content: [{ type: 'text', text }] } : page
  })
  await wait('显示全部支持的 Harness')
  for (const reason of reasons) {
    elements.main.find('显示全部支持的 Harness')!.onclick()
    await settledUi(elements)
    assert.doesNotMatch(elements['#notice'].text, /后台不支持显示全部/)
    assert.ok(
      elements['#notice'].text.includes(
        /unauthorized|not authorized/i.test(reason) ? '未授权' : reason
      )
    )
  }
  for (const _ of legacyReasons) {
    elements.main.find('显示全部支持的 Harness')!.onclick()
    await settledUi(elements)
    assert.match(elements['#notice'].text, /后台不支持显示全部入口/)
  }
  elements.main.find('显示全部支持的 Harness')!.onclick()
  await wait('仅显示本机入口')
  assert.equal(count, allErrors.length + 1)
})
test('tab navigation restores remembered content focus only on entry', async () => {
  const page = screen(screenTask, { harnesses: inventory() })
  const { elements, tabs, document, wait } = mountMonitor(page, async () => page)
  await wait('派发提示词')
  elements.main.find('派发提示词')!.focus()
  tabs[1].focus()
  tabs[1].onclick()
  assert.equal(document.activeElement, tabs[1])
  elements.main.find('全部重新扫描')!.focus()
  tabs[0].focus()
  tabs[0].onclick()
  assert.equal(document.activeElement, elements.main.find('派发提示词'))
  tabs[1].focus()
  tabs[1].onclick()
  assert.equal(document.activeElement, elements.main.find('全部重新扫描'))
  elements['#refresh'].focus()
  elements['#refresh'].onclick()
  await settledUi(elements)
  assert.equal(document.activeElement, elements['#refresh'])
})

test('queued selection waits for Worktree preflight and never erases its outcome', async () => {
  const tree = {
    worktree_id: 'wt',
    repo_root: 'repo',
    worktree_path: 'tree',
    base_commit: 'abc',
    status: 'retained' as const,
    changed_files: [],
    changed_files_total: 0,
    diff_stat: ''
  }
  const current = { ...screenTask, status: 'succeeded' as const, worktree: tree }
  const second = { ...screenTask, task_id: 'second' }
  const tasks = [current, second]
  for (const scenario of ['denied', 'clean', 'dirty', 'back']) {
    const calls: string[] = []
    const { elements, wait } = mountMonitor(screen(current, { tasks }), async (p) => {
      if (p.name === 'harness_app_snapshot') {
        calls.push('snapshot')
        assert.equal(p.arguments.task_id, 'second')
        return screen(second, { tasks })
      }
      assert.equal(p.name, 'harness_worktrees')
      assert.equal(p.arguments.worktree_id, 'wt')
      if (p.arguments.dry_run) {
        calls.push('preflight')
        await delay(25)
        if (scenario === 'denied')
          return { isError: true, content: [{ type: 'text', text: 'denied' }] }
        return {
          content: [],
          structuredContent:
            scenario === 'clean'
              ? { would_remove: ['wt'] }
              : { skipped_dirty: ['wt'], confirm_token: 'token', worktrees: [tree] }
        }
      }
      calls.push('remove')
      if (scenario === 'dirty') assert.equal(p.arguments.confirm_token, 'token')
      return { content: [], structuredContent: { removed: 1 } }
    })
    await wait('清理 Worktree')
    elements.main.find('清理 Worktree')!.onclick()
    elements['#proceed'].onclick()
    elements.main.querySelectorAll('.task')[1].onclick()
    if (scenario === 'dirty' || scenario === 'back') {
      await settledUi(elements)
      assert.deepEqual(calls, ['preflight'])
      assert.ok(elements.dialog.open)
      assert.match(elements.p.text, /强制清理 wt/)
      elements[scenario === 'dirty' ? '#proceed' : '#back'].onclick()
    }
    await settledUi(elements)
    assert.deepEqual(calls, [
      'preflight',
      ...(['clean', 'dirty'].includes(scenario) ? ['remove'] : []),
      'snapshot'
    ])
    if (scenario === 'denied')
      assert.match(elements['#operation-text'].text, /清理预检失败.*denied/)
    else if (scenario === 'back') assert.match(elements['#operation-text'].text, /尚未执行清理/)
    else assert.match(elements['#operation-text'].text, /操作已完成/)
  }
})
test('selection queued during successful inventory expansion inherits the accepted filter', async () => {
  const second = { ...screenTask, task_id: 'second' }
  const tasks = [screenTask, second]
  const calls: Record<string, unknown>[] = []
  const { elements, tabs, wait } = mountMonitor(
    screen(screenTask, { tasks, tab: 'harnesses' }),
    async (p) => {
      calls.push(p.arguments)
      await delay(35)
      return screen(p.arguments.task_id ? second : screenTask, { tasks })
    }
  )
  await wait('显示全部支持的 Harness')
  elements.main.find('显示全部支持的 Harness')!.onclick()
  tabs[0].onclick()
  elements.main.querySelectorAll('.task')[1].onclick()
  await settledUi(elements)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].task_id, 'second')
  assert.ok(calls.every((p) => p.include_all_harnesses === true))
  tabs[1].onclick()
  assert.ok(elements.main.find('仅显示本机入口'))
})
test('queued follow-up failure keeps accepted expansion button and inventory synchronized', async () => {
  const second = { ...screenTask, task_id: 'second' }
  const tasks = [screenTask, second]
  const all = inventory()
  const visible = all.slice(0, -1)
  const calls: Record<string, unknown>[] = []
  const { elements, tabs, wait } = mountMonitor(
    screen(screenTask, { tasks, harnesses: visible, tab: 'harnesses' }),
    async (p) => {
      calls.push(p.arguments)
      await delay(25)
      if (calls.length === 2)
        return { isError: true, content: [{ type: 'text', text: 'network failed' }] }
      return screen(screenTask, {
        tasks,
        harnesses: p.arguments.include_all_harnesses ? all : visible
      })
    }
  )
  await wait('显示全部支持的 Harness')
  elements.main.find('显示全部支持的 Harness')!.onclick()
  tabs[0].onclick()
  elements.main.querySelectorAll('.task')[1].onclick()
  tabs[1].onclick()
  await settledUi(elements)
  assert.equal(calls.length, 2)
  assert.ok(elements.main.find('仅显示本机入口'))
  elements.main.find('仅显示本机入口')!.onclick()
  await settledUi(elements)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].include_all_harnesses, undefined)
  assert.ok(elements.main.find('显示全部支持的 Harness'))
})

test('single refresh forces only the requested scan and preserves inventory filtering', async () => {
  const r = new Runner(new Storage(':memory:'))
  const calls = new Map<string, boolean[]>()
  const snapshots = new Map<string, Harness[]>()
  for (const row of inventory()) {
    const id = row.id
    if (id === 'qodercn') row.status = 'missing'
    const log: boolean[] = []
    calls.set(id, log)
    const original = r['scans'].get(id)!
    r['scans'].set(
      id,
      Object.assign(
        async (refresh = false) => {
          log.push(refresh)
          const value = [row]
          snapshots.set(id, value)
          return value
        },
        original,
        { peek: () => snapshots.get(id) ?? null }
      )
    )
  }
  try {
    const { call, handshake } = client(r)
    await handshake()
    for (const args of [
      { refresh_harness: 'bad' },
      { refresh_harness: 'dsh', refresh_harnesses: true },
      { refresh_harness: 1 }
    ]) {
      assert.equal((await call('harness_app_snapshot', args)).error.code, -32602)
    }
    assert.equal((await call('harness_list', { refresh_harness: 'dsh' })).error.code, -32602)
    const load = async (args: object) =>
      (await call('harness_app_snapshot', args)).result.structuredContent
    // Cold cache single refresh probes only DSH and never triggers other adapters.
    const cold = await load({ refresh_harness: 'dsh' })
    assert.ok(cold.harnesses.some((h: Harness) => h.id === 'dsh' && h.status === 'ready'))
    for (const [id, log] of calls) assert.deepEqual(log, id === 'dsh' ? [true] : [], id)
    // Warm all caches, then verify single refresh touches only DSH.
    const first = await load({})
    assert.ok(!first.harnesses.some((h: Harness) => h.id === 'qodercn'))
    const full = await load({ refresh_harness: 'dsh', include_all_harnesses: true })
    assert.equal(full.harnesses.length, harnessAdapters.length)
    await load({ refresh_harness: 'dsh', refresh_harnesses: false })
    await load({ refresh_harnesses: true })
    for (const [id, log] of calls)
      assert.deepEqual(log, id === 'dsh' ? [true, false, true, true, true] : [false, true], id)
  } finally {
    await r.close()
  }
})
test('single refresh isolates DSH from unrelated preference changes and concurrent failures', async (t) => {
  const r = new Runner(new Storage(':memory:'))
  const probed: string[] = []
  const codexCache = inventory().filter((h) => h.id === 'codex')
  const dshCache = inventory().filter((h) => h.id === 'dsh')
  for (const row of inventory()) {
    const id = row.id
    const original = r['scans'].get(id)!
    r['scans'].set(
      id,
      Object.assign(
        async () => {
          probed.push(id)
          if (id === 'codex') throw new Error('codex probe failed')
          return id === 'dsh' ? dshCache : [row]
        },
        original,
        { peek: () => (id === 'codex' ? codexCache : id === 'dsh' ? dshCache : [row]) }
      )
    )
  }
  const prior = process.env.HARNESSCUE_ENTRY_DSH
  t.after(() => {
    if (prior === undefined) delete process.env.HARNESSCUE_ENTRY_DSH
    else process.env.HARNESSCUE_ENTRY_DSH = prior
  })
  try {
    process.env.HARNESSCUE_ENTRY_DSH = '/custom/dsh'
    const rows = await r.list({}, r.shutdownSignal, false, 'dsh')
    assert.deepEqual(probed, ['dsh'])
    assert.ok(rows.some((h) => h.id === 'codex' && h.status === 'ready'))
    assert.ok(rows.some((h) => h.id === 'dsh' && h.status === 'ready'))
  } finally {
    await r.close()
  }
})
test('per-entry model scan retains focus and disclosure, updates models, and disables competing scans', async () => {
  const rows = inventory()
  const dsh = rows.find((h) => h.id === 'dsh')! as Harness & { truncated?: boolean }
  const page = () =>
    screen(screenTask, {
      tab: 'harnesses',
      harnesses: [dsh, { ...rows[0], status: 'missing' }, rows[1]]
    })
  const calls: Record<string, unknown>[] = []
  const { elements, wait, document } = mountMonitor(page(), async (p) => {
    calls.push(p.arguments)
    if (p.arguments.refresh_harness) {
      await delay(35)
      Object.assign(dsh, {
        version: '9.0',
        configuredModel: 'new-model',
        models: ['new-model'],
        cliEfforts: ['max']
      })
    }
    return page()
  })
  await wait('显示全部支持的 Harness')
  elements.main.find('显示全部支持的 Harness')!.onclick()
  await wait('未发现的入口 · 1')
  const card = () => elements.main.querySelectorAll('details').find((n) => n.dataset.id === 'dsh')!
  const scan = () => card().find('重新扫描模型')!
  card().open = true
  assert.equal(elements.main.matches('重新扫描模型').length, 2)
  assert.equal(scan().dataset.id, 'dsh-rescan')
  scan().onclick()
  assert.ok(card().find('扫描中…')!.disabled)
  assert.ok(elements.main.find('全部重新扫描')!.disabled)
  assert.ok(elements.main.find('重新扫描模型')!.disabled)
  assert.ok(elements['#refresh'].disabled)
  await settledUi(elements)
  assert.equal(calls.at(-1)?.refresh_harness, 'dsh')
  assert.equal(calls.at(-1)?.include_all_harnesses, true)
  assert.equal(calls.at(-1)?.refresh_harnesses, undefined)
  assert.ok(card().open)
  assert.equal(document.activeElement, scan())
  assert.match(card().text, /9\.0.*默认模型 · new-model.*max/)
  assert.match(elements['#operation-text'].text, /扫描完成，共 1 个模型/)
  // Truncated catalogs report displayed count instead of total.
  dsh.truncated = true
  scan().onclick()
  await settledUi(elements)
  assert.match(elements['#operation-text'].text, /已展示 1 个模型（目录已截断）/)
  // Normal refresh disables scan and reorder buttons so clicks are never silently dropped.
  elements['#refresh'].onclick()
  assert.ok(scan().disabled)
  assert.ok(elements.main.find('全部重新扫描')!.disabled)
  assert.ok(elements.main.querySelectorAll('.move').every((b) => b.disabled))
  await settledUi(elements)
  const all = elements.main.find('全部重新扫描')!
  assert.equal(all.dataset.id, 'inventory-rescan-all')
  all.onclick()
  await settledUi(elements)
  assert.equal(calls.at(-1)?.refresh_harnesses, true)
  assert.equal(calls.at(-1)?.refresh_harness, undefined)
})
test('queued task selection preserves single-entry and full scan outcomes', async () => {
  const second = { ...screenTask, task_id: 'second' }
  const tasks = [screenTask, second]
  for (const kind of ['single', 'all'] as const) {
    for (const failed of [false, true]) {
      let step = 0
      const { elements, tabs, wait } = mountMonitor(
        screen(screenTask, { tasks, harnesses: inventory(), tab: 'harnesses' }),
        async (p) => {
          step++
          await delay(25)
          if (step === 1 && failed)
            return {
              error: {
                code: -32602,
                message: kind === 'single' ? 'Unknown property refresh_harness' : 'scan failed'
              }
            }
          return screen(p.arguments.task_id ? second : screenTask, {
            tasks,
            harnesses: inventory()
          })
        }
      )
      await wait('全部重新扫描')
      elements.main.find(kind === 'single' ? '重新扫描模型' : '全部重新扫描')!.onclick()
      tabs[0].onclick()
      elements.main.querySelectorAll('.task')[1].onclick()
      await settledUi(elements)
      assert.equal(step, 2)
      assert.match(
        elements['#operation-text'].text,
        kind === 'single'
          ? failed
            ? /后台不支持单入口重新扫描/
            : /模型扫描完成/
          : failed
            ? /全部入口扫描失败/
            : /全部入口扫描完成/
      )
    }
  }
})
test('single scan only treats schema errors as legacy MCP', async () => {
  const cases: { response: object; legacy: boolean; auth?: boolean; label: string }[] = [
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'Invalid params: Not authorized' }]
      },
      legacy: false,
      auth: true,
      label: 'not authorized'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'Invalid params: Not connected' }]
      },
      legacy: false,
      label: 'not connected'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'Invalid params: Host does not support serverTools' }]
      },
      legacy: false,
      label: 'serverTools'
    },
    {
      response: { error: { code: -32603, message: 'Unknown property refresh_harness' } },
      legacy: false,
      label: 'structured -32603'
    },
    {
      response: { error: { code: -32021, message: 'Invalid arguments' } },
      legacy: false,
      label: 'structured -32021'
    },
    {
      response: { error: { code: -32000, message: 'Invalid params' } },
      legacy: false,
      label: 'structured -32000'
    },
    {
      response: { isError: true, content: [{ type: 'text', text: 'Unknown property: task_id' }] },
      legacy: false,
      label: 'unrelated field'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'Invalid arguments: HTTP 503 Service Unavailable' }]
      },
      legacy: false,
      label: 'http 503'
    },
    {
      response: { isError: true, content: [{ type: 'text', text: 'timeout refresh_harness' }] },
      legacy: false,
      label: 'timeout'
    },
    {
      response: { isError: true, content: [{ type: 'text', text: 'sqlite error' }] },
      legacy: false,
      label: 'sqlite'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'Invalid params: additionalProperties: task_id' }]
      },
      legacy: false,
      label: 'additionalProperties other field'
    },
    {
      response: {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Unknown property: task_id, supplied fields: refresh_harness, task_id'
          }
        ]
      },
      legacy: false,
      label: 'cross-field unknown property'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'HTTP/1.1 500: Invalid params' }]
      },
      legacy: false,
      label: 'http/1.1 500'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'HTTP Error 502: Invalid params' }]
      },
      legacy: false,
      label: 'http error 502'
    },
    {
      response: { error: { code: -32001, message: 'Not authorized to call harness_app_snapshot' } },
      legacy: false,
      auth: true,
      label: 'structured -32001 auth'
    },
    {
      response: { error: { code: -32602, message: 'Invalid params' } },
      legacy: true,
      label: 'structured -32602'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'additional property refresh_harness is not allowed' }]
      },
      legacy: true,
      label: 'additional property not allowed'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'unsupported parameter refresh_harness' }]
      },
      legacy: true,
      label: 'unsupported parameter'
    },
    {
      response: {
        isError: true,
        content: [{ type: 'text', text: 'Unknown property: refresh_harness' }]
      },
      legacy: true,
      label: 'unknown property'
    }
  ]
  let i = 0
  const { elements, wait } = mountMonitor(
    screen(screenTask, { tab: 'harnesses', harnesses: inventory() }),
    async (p) => {
      assert.equal(p.arguments.refresh_harness, 'codex')
      assert.equal(p.arguments.include_all_harnesses, undefined)
      return cases[i++].response
    }
  )
  await wait('重新扫描模型')
  for (const item of cases) {
    elements.main.find('重新扫描模型')!.onclick()
    await settledUi(elements)
    const text = elements['#operation-text'].text
    assert.match(text, /模型扫描失败/, item.label)
    assert.equal(
      text.includes('后台不支持单入口重新扫描，请重载 MCP 服务或点击全部重新扫描'),
      item.legacy,
      item.label
    )
    if (item.auth) assert.match(text, /未授权/, item.label)
    else assert.doesNotMatch(text, /未授权/, item.label)
  }
})
