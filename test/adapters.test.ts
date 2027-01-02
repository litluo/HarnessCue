import { providerRoutes } from '../src/adapters/dsh-catalog.ts'
import { parse as yaml, stringify } from 'yaml'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'
import { NetworkFailure } from '../src/adapters/network.ts'
import { appVersion } from '../src/contracts/tools.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { harnessAdapters, harnessAdapter } from '../src/adapters/registry.ts'
import { codexPlatformPolicy } from '../src/adapters/codex-platform-policy.ts'
import { extractUsage } from '../src/adapters/usage.ts'
import { reasoningOptions } from '../src/contracts/agents.ts'
import { scanHarnesses, harnessInventory } from '../src/harnesses/index.ts'

const opts = { ephemeral: false, model: null, effort: null }
const samples = {
  codex: [
    { type: 'thread.started', thread_id: 'abc' },
    { type: 'item.completed', item: { type: 'reasoning', text: 'check' } },
    { type: 'turn.completed', usage: { input_tokens: 4 } },
    'thread abc not found'
  ],
  claude: [
    { type: 'system', subtype: 'init', session_id: 'abc' },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'check' }] } },
    { type: 'result', usage: { input_tokens: 4 } },
    'No conversation found with session ID: abc'
  ],
  antigravity: [
    { event: 'init', conversation_id: 'abc' },
    { event: 'step_update', step_update: { step_type: 'thought', thought_delta: 'check' } },
    { event: 'result', result: { usageMetadata: { promptTokenCount: 4 } } },
    'conversation "abc" not found'
  ],
  dsh: [
    { type: 'session', sessionId: 'abc' },
    { type: 'thinking', text: 'check' },
    {
      type: 'status',
      phase: 'step_end',
      step: 1,
      turn: 1,
      usage: { input: 4, cacheReadTokens: 3 }
    },
    'session "abc" does not exist'
  ]
} as const

for (const a of harnessAdapters)
  test(a.id + ' isolation, events and session contract', () => {
    assert.equal(a.capabilities.supportsFast, a.id === 'codex')
    if (a.id === 'tokenworks' || a.id === 'dsh') {
      const label = a.id === 'tokenworks' ? 'USTC 词元工坊' : 'DeepSeek Harness'
      for (const [type, phase, suffix] of [
        ['status', 'turn_start', '开始处理'],
        ['final', 'error', '调用失败']
      ]) {
        assert.equal(
          a.parseStreamLine!(JSON.stringify({ type, phase, reason: { kind: phase } }), 'stdout')[0]
            .label,
          label + ' ' + suffix
        )
      }
    }
    const text = a.buildTextCall(opts),
      read = a.buildWorkspaceReadCall(opts)
    const write = a.capabilities.supportsWrite ? a.buildWriteCall(opts) : undefined
    assert.ok(text.scratch)
    assert.equal(!!read.scratch, !a.capabilities.supportsWorkspaceRead)
    assert.ok(!write?.scratch)
    if (!write) assert.throws(() => a.buildWriteCall(opts), /MCP/)
    for (const { flags } of write ? [text, read, write] : [text, read]) {
      switch (a.id) {
        case 'codex':
          assert.ok(flags.includes('mcp_servers={}'))
          break
        case 'qodercn':
        case 'claude':
          assert.ok(flags.includes('--strict-mcp-config'))
          break
        case 'antigravity':
          assert.ok(flags.includes('--sandbox') && flags.includes('--disable-slash-commands'))
          assert.ok(
            JSON.parse(flags[flags.indexOf('--settings') + 1]).permissions.deny.includes('mcp(*)')
          )
          break
        case 'tokenworks':
          assert.ok(flags.includes('tw') && flags.includes('never'))
          break
        case 'dsh':
          assert.ok(flags.includes('headless') && flags.includes('never'))
          break
        case 'copilot':
          assert.ok(
            flags.includes('--disable-builtin-mcps') && !flags.includes('--allow-all-tools')
          )
      }
    }
    if (a.id === 'copilot') {
      assert.ok(read.flags.includes('--deny-tool=*'))
      assert.equal(a.capabilities.supportsSessionResume, false)
      assert.equal(a.parseStreamLine!('hello', 'stdout')[0].detail, 'hello')
      assert.equal(extractUsage(a.id, 'plain'), null)
      return
    }
    const [session, thinking, usage, stderr] =
      samples[a.id === 'tokenworks' ? 'dsh' : a.id === 'qodercn' ? 'claude' : a.id]
    const stdout = [session, thinking, usage].map((row) => JSON.stringify(row)).join('\n')
    const failure = { code: 1, stdout: '', stderr }
    assert.equal(a.extractSessionId!({ code: 0, stdout, stderr: '' }), 'abc')
    assert.equal(a.isMissingSessionError!(failure, 'abc'), true)
    assert.equal(a.isMissingSessionError!(failure, 'other'), false)
    assert.equal(
      a.isMissingSessionError!({ ...failure, stderr: stderr + ' 401 unauthorized' }, 'abc'),
      false
    )
    assert.equal(a.parseStreamLine!(JSON.stringify(thinking), 'stdout')[0].kind, 'thinking')
    assert.equal(extractUsage(a.id, stdout)?.inputTokens, 4)
    if (a.id === 'dsh' || a.id === 'tokenworks')
      assert.equal(extractUsage(a.id, stdout)?.cachedInputTokens, 3)
  })

test('DSH isolated overlay and both root env guards', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hc-dsh-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspace = join(root, 'repo')
  mkdirSync(workspace)
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'home')
  t.after(() => {
    if (previous) process.env.DSH_HOME = previous
    else delete process.env.DSH_HOME
  })
  const prepare = () =>
    harnessAdapter('dsh').prepareCall!({
      ...opts,
      mode: 'read',
      workspace,
      ephemeral: true,
      effort: 'high',
      tempDir: mkdtempSync(join(root, 'temp-'))
    })
  const call = await prepare()
  assert.notEqual(call.env?.DSH_HOME, process.env.DSH_HOME)
  const overlay = readFileSync(call.flags[call.flags.indexOf('--patch') + 1], 'utf8')
  assert.match(overlay, /reasoningEffort: high/)
  assert.match(overlay, /tool-bash\s+disabled: true/)
  for (const [name, key] of [
    ['.env', 'HARNESSCUE_DEPTH'],
    ['.env.local', 'Git_DIR']
  ]) {
    const file = join(workspace, name)
    writeFileSync(file, 'export ' + key + '=bad')
    await assert.rejects(prepare(), /环境文件/)
    rmSync(file)
  }
})

test('Codex offline config/read disables effective MCP and rechecks it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hc-codex-'))
  const home = join(root, 'home'),
    workspace = join(root, 'repo'),
    tempDir = join(root, 'temp')
  for (const path of [home, workspace, tempDir]) mkdirSync(path)
  const old = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  t.after(() => {
    if (old) process.env.CODEX_HOME = old
    else delete process.env.CODEX_HOME
    rmSync(root, { recursive: true, force: true })
  })
  t.mock.method(codexPlatformPolicy, 'read', async () => ({ systemDirectory: root }))
  let calls = 0
  const call = await harnessAdapter('codex').prepareCall!({
    ...opts,
    workspace,
    tempDir,
    mode: 'read',
    async probe(flags, cwd, io) {
      calls++
      assert.equal(cwd, workspace)
      assert.equal(JSON.parse(JSON.stringify(io.initial)).params.clientInfo.version, appVersion)
      assert.ok(flags.includes('app-server') && io.env?.HTTPS_PROXY?.includes('127.0.0.1'))
      const sent: unknown[] = []
      io.onLine('{"id":1,"result":{}}', (x) => sent.push(x))
      assert.match(JSON.stringify(sent), /config\/read/)
      const config = {
        mcp_servers: {
          demo: { command: 'demo', enabled: !flags.includes('mcp_servers.demo.enabled=false') }
        }
      }
      io.onLine(JSON.stringify({ id: 2, result: { config, layers: [] } }), () => {})
    }
  })
  assert.equal(calls, 2)
  assert.ok(call.flags.includes('mcp_servers.demo.enabled=false'))
  assert.ok(call.resumeFlags!('abc').includes('sandbox_mode=read-only'))
})

test('Windows Appx discovery, model effort, coalesced cache and refresh', async () => {
  let calls = 0
  const scan = harnessInventory(() => ({}), {
    id: 'codex',
    platform: 'win32',
    home: 'C:\\home',
    env: { PATH: '' },
    file: async (path) =>
      path.endsWith('resources\\codex.exe') ? { realPath: path, executable: true } : null,
    async run(path, flags) {
      if (path.endsWith('powershell.exe')) return 'C:\\WindowsApps\\OpenAI.Codex_1'
      if (flags.includes('--version')) {
        calls++
        return 'codex-cli 1.2.3'
      }
      return '{}'
    }
  })
  const [[entry]] = await Promise.all([scan(), scan()])
  assert.equal(entry.source, 'desktop-bundled')
  assert.equal(entry.status, 'ready')
  assert.deepEqual(reasoningOptions({ ...entry, id: 'dsh' }, 'deepseek-flash').levels, [
    'off',
    'low',
    'high',
    'max'
  ])
  await scan()
  assert.equal(calls, 1)
  await scan(true)
  assert.equal(calls, 2)
})

test('one cancelled subscriber cannot interrupt another probe, last cancellation stops it', async () => {
  const starts: AbortSignal[] = []
  const scan = harnessInventory(() => ({ claude: { mode: 'custom', customPath: '/fake' } }), {
    id: 'claude',
    platform: 'linux',
    file: async (path) => ({ realPath: path, executable: true }),
    run: async (_path, _flags, _timeout, signal) =>
      new Promise<string>((_, reject) => {
        starts.push(signal!)
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
      })
  })
  const a = new AbortController(),
    b = new AbortController()
  const first = scan(false, a.signal),
    second = scan(false, b.signal)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(starts.length, 1)
  a.abort()
  await assert.rejects(first)
  assert.equal(starts[0].aborted, false)
  b.abort()
  await assert.rejects(second)
  assert.equal(starts[0].aborted, true)
  await scan.drain()
})

test('Codex validates effective config/read model, not the union or the cached default', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'hc-codex-level-'))
  const home = join(root, 'home'),
    workspace = join(root, 'repo')
  mkdirSync(home)
  mkdirSync(workspace)
  const old = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = old
    rmSync(root, { recursive: true, force: true })
  })
  t.mock.method(codexPlatformPolicy, 'read', async () => ({ systemDirectory: root }))
  const reasoning = {
    fast: { levels: ['low'], defaultLevel: null },
    deep: { levels: ['high'], defaultLevel: null }
  }
  const prepare = (configuredModel: string, model: string) =>
    harnessAdapter('codex').prepareCall!({
      ...opts,
      effort: 'high',
      mode: 'read',
      workspace,
      tempDir: mkdtempSync(join(root, 'temp-')),
      catalog: {
        models: ['fast', 'deep'],
        configuredModel,
        reasoning,
        cliEfforts: ['low', 'high']
      },
      async probe(_flags, _cwd, io) {
        io.onLine('{"id":1,"result":{}}', () => {})
        io.onLine(
          JSON.stringify({ id: 2, result: { config: { model, mcp_servers: {} }, layers: [] } }),
          () => {}
        )
      }
    })
  await assert.rejects(prepare('deep', 'fast'), /effort/)
  const call = await prepare('fast', 'deep')
  assert.equal(call.sessionIdentity?.model, 'deep')
  assert.ok(call.flags.includes('model_reasoning_effort=high'))
})

test('Windows sandbox diagnostics preserve probe and script restrictions on every host', async () => {
  let probes = 0
  const inspect = async (customPath: string, exists = true) => {
    const [entry] = await scanHarnesses(
      { claude: { mode: 'custom', customPath } },
      {
        id: 'claude',
        platform: 'win32',
        env: { PATH: '' },
        home: 'C:/home',
        file: async (path) => (exists ? { realPath: path, executable: true } : null),
        run: async () => {
          probes++
          throw Object.assign(new Error(), { code: 'EPERM' })
        }
      }
    )
    assert.notEqual(entry.status, 'ready')
    return entry.preferenceError ?? ''
  }
  assert.match(await inspect('C:/bin/unsafe&name.cmd'), /cmd.*特殊字符/)
  assert.match(await inspect('C:/bin/missing.exe', false), /LOCALAPPDATA/)
  assert.equal(probes, 0)
  assert.match(await inspect('C:/bin/blocked.exe'), /EPERM.*管道/)
  assert.equal(probes, 1)
})

for (const harness of ['dsh', 'tokenworks'] as const)
  test(harness + ' sums complete per-step counters once within a turn', () => {
    const parse = (...rows: unknown[]) =>
      extractUsage(harness, rows.map((row) => JSON.stringify(row)).join('\n'))
    const step = (step: number, input: number, turn = 1) => ({
      type: 'status',
      phase: 'step_end',
      step,
      turn,
      usage: { inputTokens: input, outputTokens: 3 }
    })
    const first = step(1, 5),
      second = step(2, 7)
    const final = { type: 'final', reason: { kind: 'completed' } }
    const end = { type: 'status', phase: 'turn_end', turn: 1 }
    assert.deepEqual(parse(step(1, 2), first, first, second, end, final), {
      inputTokens: 12,
      outputTokens: 6
    })
    assert.deepEqual(parse(first, { ...second, usage: { input: 7 } }, final), { inputTokens: 12 })
    assert.deepEqual(parse(first, second, { ...final, usage: { totalTokens: 40 } }), {
      totalTokens: 40
    })
    assert.equal(parse(first, step(2, 7, 2), final), null)
    assert.equal(parse(first, second, { ...end, turn: 2 }, final), null)
    assert.deepEqual(
      parse(
        { ...first, usage: { cacheReadTokens: 2, totalTokens: 8 } },
        { ...second, usage: { cacheReadTokens: 3, totalTokens: 10 } },
        final
      ),
      { cachedInputTokens: 5, totalTokens: 18 }
    )
    assert.equal(parse(first, second, { ...final, num_turns: 2 }), null)
    assert.equal(parse(first, second, { ...step(3, 0), usage: undefined }, final), null)
    assert.equal(parse(first, second, { ...end, usage: { input: 12 } }, final), null)
    assert.equal(parse(first, { ...second, turn: undefined }, final), null)
    assert.equal(parse(first, second, { ...second, phase: 'step_start', step: 3 }, final), null)
  })

for (const harness of ['dsh', 'tokenworks'] as const)
  test(harness + ' isolates session usage and requires contiguous normalized steps', () => {
    const parse = (...events: unknown[]) =>
      extractUsage(harness, events.map((e) => JSON.stringify(e)).join('\n'))
    const session = { type: 'session', sessionId: 'A' }
    const final = { type: 'final', sessionId: 'A' }
    const step = (step: unknown, input: number) => ({
      type: 'status',
      phase: 'step_end',
      step,
      turn: 1,
      usage: { input }
    })
    const first = step(1, 2),
      second = step(2, 4)
    assert.deepEqual(parse(session, first, step('1', 3), second, final), { inputTokens: 7 })
    assert.deepEqual(parse(first, step('1', 3), final), { inputTokens: 3 })
    assert.equal(parse(session, first, step(3, 9), final), null)
    assert.equal(parse(session, second, final), null)
    for (const invalid of [0, -1, 1.2, '1.0', 'a', '', Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(parse(session, first, step(invalid, 5), second, final), null)
    }
    const foreign = { ...session, sessionId: 'B' }
    const totals = { ...final, usage: { totalTokens: 40 } }
    assert.equal(parse(session, first, foreign, second, final), null)
    assert.equal(parse(session, first, { ...second, sessionId: 'B' }, final), null)
    assert.equal(parse(session, first, second, { ...final, sessionId: 'B' }), null)
    assert.equal(parse(session, first, second, { ...totals, sessionId: 'B' }), null)
    assert.equal(
      parse(session, first, foreign, second, { type: 'final', usage: { input: 22 } }),
      null
    )
    assert.deepEqual(parse(session, first, foreign, second, totals), { totalTokens: 40 })
  })

test('Codex exec recognizes failed file and MCP operations', () => {
  for (const type of ['file_change', 'mcp_tool_call']) {
    const [event] = harnessAdapter('codex').parseStreamLine!(
      JSON.stringify({ type: 'item.completed', item: { type, status: 'failed' } }),
      'stdout'
    )
    assert.equal(event.kind, 'tool')
    assert.equal(event.status, 'failed')
  }
})

test('Claude retains error status fields ahead of fetch diagnostics', () => {
  const parse = (error: object) =>
    harnessAdapter('claude').parseReply({
      stdout: JSON.stringify({ type: 'result', subtype: 'error', is_error: true, errors: [error] }),
      stderr: '',
      code: 1
    })
  for (const key of ['statusCode', 'status', 'code']) {
    assert.throws(() => parse({ [key]: 403, message: 'failed to fetch' }), /认证/)
    assert.throws(() => parse({ [key]: 429, message: 'failed to fetch' }), /限流/)
  }
  assert.throws(() => parse({ statusCode: 503, message: 'offline' }), NetworkFailure)
  assert.throws(
    () => parse({ message: 'src/app.ts:503:8' }),
    (error) => !(error instanceof NetworkFailure)
  )
})

function layers(...configs: Record<string, unknown>[]) {
  return providerRoutes(
    configs.map((config) => new Map([['llm-pi-ai', { providers: { vendor: config } }]]))
  )
}
test('DSH profiles preserve independent URL and per-model blocks until explicitly repaired', () => {
  const badUrl = { baseURL: 'https://user:secret@example.com' }
  const url = { baseUrl: 'https://example.com/v1' }
  const badModels = { models: ['a', 'b'].map((id) => ({ id, reasoningEfforts: { bad: 'x' } })) }
  const envOnly = { apiKeyEnv: 'VENDOR_KEY' }
  const fix = (id: string) => ({ modelOverrides: { [id]: { reasoningEfforts: { high: 'h' } } } })
  for (const result of [
    layers(badUrl, envOnly),
    layers(badModels, envOnly),
    layers({ ...badUrl, ...badModels }, url, fix('a')),
    layers({ ...badUrl, ...badModels }, fix('a'), fix('b')),
    layers(badModels, fix('a'), { modelOverrides: { b: { maxTokens: 1 } } }),
    layers(badModels, fix('a'), {
      modelOverrides: { b: { reasoningEfforts: false }, c: { reasoningEfforts: { oops: 'x' } } }
    }),
    layers({ modelOverrides: { a: { reasoningEfforts: {} } } }, envOnly)
  ]) {
    assert.ok(result.invalid.has('vendor'))
    assert.ok(!result.routes.has('vendor'))
  }
  const repaired = layers({ ...badUrl, ...badModels }, { ...url, ...fix('a') }, fix('b'))
  assert.equal(repaired.invalid.size, 0)
  assert.equal(repaired.routes.get('vendor')?.baseURL, url.baseUrl)
  assert.deepEqual(
    repaired.routes.get('vendor')?.models?.map((m) => m.reasoningEfforts),
    [{ high: 'h' }, { high: 'h' }]
  )
  assert.deepEqual(
    layers(badModels, { models: ['new'] })
      .routes.get('vendor')
      ?.models?.map((m) => m.id),
    ['new']
  )
})
test('DSH overrides merge by ID, replace lists, and discard incompatible compat at every level', () => {
  const first = {
    api: 'openai-completions',
    defaultInput: ['text'],
    defaultMaxTokens: 42,
    defaultContextWindow: 8192,
    reasoning: 'high',
    compat: { thinkingFormat: 'openai', supportsDeveloperRole: true },
    modelOverrides: { a: { maxTokens: 1, compat: { thinkingFormat: 'qwen' } }, b: { maxTokens: 2 } }
  }
  const second = {
    apiKeyEnv: 'API_KEY',
    defaultInput: [],
    defaultMaxTokens: -2,
    compat: { supportsDeveloperRole: false },
    modelOverrides: { a: { contextWindow: 500, compat: { supportsReasoningEffort: true } } }
  }
  const route = layers(first, second).routes.get('vendor')!
  assert.equal(route.api, first.api)
  assert.equal(route.defaultMaxTokens, 42)
  assert.deepEqual(route.defaultInput, ['text'])
  assert.equal(route.defaultContextWindow, 8192)
  assert.equal(route.reasoning, 'high')
  assert.deepEqual(route.compat, { thinkingFormat: 'openai', supportsDeveloperRole: false })
  assert.deepEqual(route.modelOverrides?.a.compat, {
    thinkingFormat: 'qwen',
    supportsReasoningEffort: true
  })
  assert.equal(route.modelOverrides?.a.maxTokens, 1)
  assert.equal(route.modelOverrides?.b.maxTokens, 2)
  const replacement = { models: [{ id: 'a', compat: { thinkingFormat: 'openai' } }] }
  assert.equal(layers(first, replacement).routes.get('vendor')?.modelOverrides, undefined)
  const empty = layers(first, replacement, { models: [], ...second }).routes.get('vendor')!
  assert.deepEqual(empty.models, [])
  assert.equal(empty.modelOverrides?.a.contextWindow, 500)
  assert.ok(!empty.modelOverrides?.b)
  for (const base of [first, { ...first, ...replacement }]) {
    const switched = layers(base, second, {
      api: 'anthropic-messages',
      compat: { thinkingFormat: 'openai' }
    })
    assert.doesNotMatch(JSON.stringify(switched.routes.get('vendor')), /compat/)
  }
})
test('DSH scan and isolated overlay consume identical merged profiles', async (t) => {
  const { cwd, root } = setup(t)
  env(t, 'DSH_HOME', root)
  const adapter = harnessAdapter('dsh')
  const write = (name: string, config: object) => {
    const folder = join(root, 'profiles', name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(
      join(folder, 'cordis.patch.yml'),
      stringify([{ id: 'llm-pi-ai', config: { providers: { vendor: config } } }])
    )
  }
  const model = 'vendor/mimo-v2.6-pro'
  const prepare = () =>
    adapter.prepareCall!({
      ...opts,
      mode: 'read',
      model,
      ephemeral: true,
      workspace: cwd,
      tempDir: mkdtempSync(join(root, 'overlay-'))
    })
  const overlay = async () => {
    const call = await prepare()
    return yaml(readFileSync(call.flags[call.flags.indexOf('--patch') + 1], 'utf8')).find(
      (r: { id: string }) => r.id === 'llm-pi-ai'
    ).config.providers.vendor
  }
  const catalog = () => adapter.probeCatalog(async () => '')
  const desktop = {
    models: [
      {
        id: 'mimo-v2.6-pro',
        maxTokens: 100,
        reasoningEfforts: { low: 'low' },
        compat: { thinkingFormat: 'openai' }
      },
      'mimo-v2.6-flash'
    ]
  }
  write('desktop', desktop)
  write('headless', { apiKeyEnv: 'MIMO_KEY' })
  let scan = await catalog()
  assert.ok(scan.models.includes(model))
  assert.deepEqual(scan.reasoning[model].levels, ['low'])
  const inherited = await overlay()
  assert.equal(inherited.apiKeyEnv, 'MIMO_KEY')
  assert.deepEqual(
    inherited.models.map((m: { id: string }) => m.id),
    ['mimo-v2.6-pro', 'mimo-v2.6-flash']
  )
  write('headless', {
    modelOverrides: {
      'mimo-v2.6-pro': {
        contextWindow: 500,
        reasoningEfforts: { high: 'high' },
        compat: { supportsDeveloperRole: true }
      }
    }
  })
  scan = await catalog()
  assert.deepEqual(scan.reasoning[model].levels, ['high'])
  const merged = await overlay()
  assert.ok(!('modelOverrides' in merged))
  assert.deepEqual(merged.models[0], {
    id: 'mimo-v2.6-pro',
    maxTokens: 100,
    contextWindow: 500,
    reasoningEfforts: { high: 'high' },
    compat: { thinkingFormat: 'openai', supportsDeveloperRole: true }
  })
  write('headless', { apiKeyEnv: 'MIMO_KEY' })
  for (const invalid of [
    { ...desktop, baseURL: 'file:///tmp' },
    { models: [{ id: 'mimo-v2.6-pro', reasoningEfforts: { invalid: 'x' } }] }
  ]) {
    write('desktop', invalid)
    assert.ok(!(await catalog()).models.includes(model))
    await assert.rejects(prepare(), /baseURL|reasoningEfforts/)
  }
  write('desktop', { ...desktop, baseURL: 'invalid' })
  write('headless', { baseUrl: 'https://vendor.example/v1' })
  assert.equal((await overlay()).baseURL, 'https://vendor.example/v1')
  for (const prior of [
    {
      models: [
        { id: 'mimo-v2.6-pro', reasoningEfforts: { bad: 'x' } },
        { id: 'mimo-v2.6-flash', reasoningEfforts: { bad: 'x' } }
      ]
    },
    { modelOverrides: { 'mimo-v2.6-pro': { reasoningEfforts: { bad: 'x' } } } }
  ]) {
    write('desktop', prior)
    write('headless', { models: ['mimo-v2.6-pro', null] })
    assert.ok(!(await catalog()).models.includes(model))
    await assert.rejects(prepare(), /reasoningEfforts/)
  }
  write('web', { models: [{ id: 'mimo-v2.6-pro', reasoningEfforts: { bad: 'x' } }] })
  write('desktop', {
    models: ['mimo-v2.6-pro', { id: 'mimo-v2.6-flash', reasoningEfforts: { bad: 'x' } }]
  })
  write('headless', {
    modelOverrides: { 'mimo-v2.6-flash': { reasoningEfforts: { high: 'high' } } }
  })
  assert.ok(!(await catalog()).models.includes(model))
  await assert.rejects(prepare(), /reasoningEfforts/)
})
