import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { type TestContext, test } from 'node:test'
import { classifyOutput, toolFailed, toolResults } from '../src/adapters/network.ts'
import { qodercn as q, qoderCnEfforts } from '../src/adapters/qodercn.ts'
import { extractUsage } from '../src/adapters/usage.ts'
import { DomainError } from '../src/adapters/utils.ts'
import { diagnoseClient } from '../src/config/doctor-client.ts'
import { printConfig } from '../src/config/snippets.ts'
import { scanHarnesses } from '../src/harnesses/index.ts'
import { snapshot } from '../src/mcp/monitor.ts'
import { Runner } from '../src/runner/index.ts'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'

const worker = 'qoder-worker-runtime.obf.mjs'
const models =
  'Auto Fast Qwen4-Max Qwen3.8-Max Qwen3.8-Flash Step-5 GLM-5.4 GLM-5.3 GLM-5.3-Flash Kimi-K3.1-Pro Kimi-K3.2-Flash DeepSeek-V4-Pro DeepSeek-Flash MiniMax-M4 MiniMax-M3.1-Flash MiMo-V2.6-Pro'.split(
    ' '
  )
const opts = { ephemeral: true, model: null, effort: null }
function fixture(t: TestContext) {
  const { root, cwd } = setup(t)
  const dir = join(
    root,
    'Qoder CN',
    'node_modules',
    '@qoder-ai',
    'qoder-cn-agent-sdk',
    'dist',
    '_worker'
  )
  mkdirSync(dir, { recursive: true })
  const path = join(dir, worker),
    info = join(dir, 'runtime-info.json')
  writeFileSync(info, JSON.stringify({ build: { site: 'cn', productName: 'qoderclicn' } }))
  writeFileSync(
    path,
    `import {appendFileSync} from 'node:fs'
 const args=process.argv.slice(2)
 if(args[0]==='--version')console.log('qoderclicn 1.2.2-hotfix.2')
 else if(args[0]==='status')console.log(process.env.FIXTURE_NO_LOGIN?'Account: Not logged in':'Username: test\\nAuth Source: browser')
 else if(args[0]==='--list-models')console.log('MODEL\\nAuto\\nQwen4-Max')
 else {
 let text=''
 for await(const part of process.stdin)text+=part
 appendFileSync(process.env.FIXTURE_ROOT+'/calls',JSON.stringify({args,text})+'\\n')
 if(args.includes('--resume')&&text!=='normal'){
 if(text!=='hello')console.log(JSON.stringify({type:'system',subtype:'init',session_id:'abc'}))
 if(text==='tool'||text==='unknown')console.log(JSON.stringify({type:text==='tool'?'tool_use':'unknown'}))
 console.error('Error resuming session: Invalid session identifier "abc"')
 }
 else console.log(JSON.stringify({type:'result',session_id:'abc',subtype:'success',result:'ok',usage:{input_tokens:3}}))
 }`
  )
  chmodSync(path, 0o600)
  for (const [key, value] of Object.entries({
    HARNESSCUE_ENTRY_QODERCN: path,
    QODER_CONFIG_DIR: root,
    FIXTURE_QODER: path
  }))
    env(t, key, value)
  return { root, cwd, dir, info, path }
}
const discover = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) =>
  q.discoverPaths({
    platform,
    env,
    home: platform === 'win32' ? 'C:\\Users\\test' : '/home/user',
    run: async () => ''
  })
test('Qoder CN CLI and Desktop paths on all platforms', async () => {
  const win = await discover('win32', {
    PATH: 'C:\\tools',
    LOCALAPPDATA: 'C:\\Local',
    ProgramFiles: 'D:\\Apps'
  })
  for (const path of [
    'C:\\tools\\qoderclicn.exe',
    'C:\\Users\\test\\.qoder-cn\\bin\\qoderclicn.cmd'
  ])
    assert.ok(win.some((p) => p.path === path))
  for (const root of ['C:\\Local\\Programs\\Qoder CN', 'D:\\Apps\\Qoder CN'])
    assert.ok(win.some((p) => p.path.startsWith(root + '\\resources\\') && p.path.endsWith(worker)))
  for (const platform of ['darwin', 'linux'] as const) {
    const paths = await discover(platform)
    assert.ok(paths.some((p) => p.path === '/home/user/.qoder-cn/bin/qoderclicn'))
    const desktop = paths.find((p) => p.source === 'desktop-bundled')!
    assert.ok(
      desktop.path.startsWith(
        platform === 'darwin'
          ? '/Applications/Qoder CN.app/Contents/Resources/'
          : '/opt/Qoder CN/resources/'
      )
    )
    assert.equal(desktop.sourceLabel, 'Qoder CN Desktop')
  }
})
test('launcher INI accepts only launcher.installDir and ignores links and oversized metadata', {
  skip: process.platform !== 'win32'
}, async (t) => {
  const { root } = setup(t)
  const file = win32.join(root, 'Qoder CN', 'Qoder CN Launcher', 'install.ini')
  mkdirSync(dirname(file), { recursive: true })
  const custom = join(root, 'custom')
  mkdirSync(custom)
  const found = async () =>
    (await discover('win32', { LOCALAPPDATA: root })).some((p) => p.path.startsWith(custom + '\\'))
  const ini = '[other]\ninstallDir=C:\\wrong\n[launcher]\ninstallDir=' + custom
  writeFileSync(file, ini)
  assert.ok(await found())
  writeFileSync(file, ini + '\n' + 'x'.repeat(70000))
  assert.ok(!(await found()))
  writeFileSync(file, ini)
  renameSync(file, file + '.real')
  try {
    symlinkSync(file + '.real', file)
  } catch {
    symlinkSync(custom, file, 'junction')
  }
  assert.ok(!(await found()))
})
test('worker launch checks CN metadata, exact SDK location and directory escape', (t) => {
  const { root, path, info, dir } = fixture(t)
  assert.deepEqual(q.resolveLaunch!(path), {
    executable: process.execPath,
    prefixFlags: [realpathSync.native(path)]
  })
  assert.equal(q.resolveLaunch!('qoderclicn.exe'), null)
  unlinkSync(info)
  assert.throws(() => q.resolveLaunch!(path), DomainError)
  for (const data of [
    '{',
    '{}',
    '{"build":{"site":"cn"}}',
    '{"build":{"productName":"qoderclicn"}}',
    '{"build":{"site":"cn","productName":"other"}}',
    '{"build":{"site":"global","productName":"qoderclicn"}}'
  ]) {
    writeFileSync(info, data)
    assert.throws(() => q.resolveLaunch!(path), /CN/)
  }
  writeFileSync(info, '{"build":{"site":"cn","productName":"qoderclicn"}}')
  assert.ok(q.resolveLaunch!(path))
  const other = join(root, worker)
  writeFileSync(other, '')
  assert.throws(() => q.resolveLaunch!(other))
  renameSync(dir, dir + '-old')
  symlinkSync(root, dir, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => q.resolveLaunch!(path))
})
test('version, status login guidance, model catalog and effort fallback', async (t) => {
  const { root, path } = fixture(t)
  for (const text of ['v1.2.2', '1.2.2-hotfix.2', 'qoderclicn 1.2.2-hotfix.2'])
    assert.ok(q.parseVersion(text, 'cli'))
  assert.equal(q.parseVersion('1.2.2', 'custom'), null)
  const probe = (status: string) =>
    q.verifyCandidate!(async (flags) => (flags[0] === 'status' ? status : 'v1.2.2'), 'cli')
  assert.equal(await probe('Username: test\nAuth Source: browser'), '1.2.2')
  assert.match(JSON.stringify(await probe('Account: Not logged in')), /qoderclicn login/)
  env(t, 'FIXTURE_NO_LOGIN', '1')
  const [entry] = await scanHarnesses(
    { qodercn: { mode: 'custom', customPath: path } },
    { id: 'qodercn' }
  )
  assert.equal(entry.status, 'unverified')
  assert.ok(
    entry.candidates[0].note?.includes('node "' + path + '" login'),
    entry.preferenceError ?? ''
  )
  writeFileSync(join(root, 'settings.json'), '{"model":"Auto"}')
  const catalog = await q.probeCatalog(async (flags) => {
    assert.deepEqual(flags, ['--list-models'])
    return ['MODEL', '', ...models].join('\n')
  })
  assert.deepEqual(catalog.models, models)
  assert.equal(catalog.configuredModel, 'Auto')
  const offline = await q.probeCatalog(async () => {
    throw Error()
  })
  assert.deepEqual(offline.models, ['Auto'])
  assert.deepEqual(offline.cliEfforts, qoderCnEfforts)
})
test('Qoder CN modes, references, preflight and user configuration', async (t) => {
  const { root, cwd } = fixture(t)
  const text = q.buildTextCall(opts)
  assert.ok(text.scratch)
  assert.deepEqual(text.flags, [
    '-p',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--setting-sources',
    'user',
    '--tools',
    '',
    '--permission-mode',
    'dont_ask',
    '-o',
    'stream-json'
  ])
  const read = q.buildWorkspaceReadCall({
    ...opts,
    readOnlyDirs: [cwd],
    model: 'Auto',
    effort: 'ultracode'
  })
  assert.deepEqual(read.flags.slice(6), [
    'Read,Glob,Grep',
    '--permission-mode',
    'dont_ask',
    '--add-dir',
    cwd,
    '-o',
    'stream-json',
    '--model',
    'Auto',
    '--reasoning-effort',
    'ultracode'
  ])
  assert.throws(() => q.buildWriteCall({ ...opts, readOnlyDirs: [cwd] }), /Qoder CN/)
  assert.deepEqual(q.buildWriteCall({ ...opts, ephemeral: false, resumeSessionId: 'abc' }).flags, [
    '-p',
    '--strict-mcp-config',
    '--permission-mode',
    'accept_edits',
    '-o',
    'stream-json',
    '--resume',
    'abc'
  ])
  assert.throws(() => q.preflightRead!(cwd, cwd, { QODER_CONFIG_DIR: cwd }), /QODER_CONFIG_DIR/)
  const projects = join(root, 'projects')
  mkdirSync(projects)
  symlinkSync(cwd, join(projects, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => q.preflightRead!(cwd, cwd), /projects/)
  for (const ro of [true, false]) {
    const files = JSON.parse(printConfig(['qodercn', '--json', ...(ro ? ['--read-only'] : [])]))
      .qodercn.files
    assert.equal(files['settings.json'], files['.mcp.json'])
    writeFileSync(join(root, 'settings.json'), files['settings.json'])
    const report = await diagnoseClient('qodercn')
    assert.ok(report.checks.some((c) => c.id === 'registration' && c.status === 'PASS'))
    assert.equal(report.checks.find((c) => c.id === 'readOnly')?.status, ro ? 'PASS' : 'WARN')
  }
})
test('stream frames, tool outcomes, usage and guarded missing-session recognition', () => {
  const parse = (e: object) => q.parseStreamLine!(JSON.stringify(e), 'stdout')
  assert.equal(parse({ type: 'system', subtype: 'init' })[0].label, 'Qoder CN 已启动')
  for (const subtype of ['artifacts_update', 'hook_diagnostics'])
    assert.deepEqual(parse({ type: 'system', subtype }), [])
  const events = parse({
    type: 'assistant',
    message: {
      content: [
        { type: 'reasoning', reasoning: 'check' },
        { type: 'text', text: 'ok' },
        { type: 'tool_use', name: 'Read' }
      ]
    }
  })
  assert.deepEqual(
    events.map((e) => e.kind),
    ['thinking', 'text', 'tool']
  )
  assert.equal(
    parse({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true }] } })[0]
      .status,
    'failed'
  )
  const failed = JSON.stringify({ type: 'result', is_error: true, subtype: 'error', result: 'no' })
  assert.throws(() => q.parseReply({ stdout: failed, stderr: '', code: 0 }))
  const usage = { input_tokens: 0, output_tokens: 0 }
  const terminal = { type: 'result', usage }
  assert.equal(extractUsage('qodercn', JSON.stringify(terminal)), null)
  assert.deepEqual(
    extractUsage(
      'qodercn',
      JSON.stringify({ ...terminal, modelUsage: { Auto: { inputTokens: 4, outputTokens: 2 } } })
    ),
    { inputTokens: 4, outputTokens: 2 }
  )
  const missing = {
    code: 0,
    stdout: '',
    stderr: 'Error resuming session: Invalid session identifier "abc"'
  }
  assert.ok(q.isMissingSessionError!(missing, 'abc'))
  assert.ok(q.isMissingSessionError!({ ...missing, stderr: 'session abc not found' }, 'abc'))
  for (const type of ['assistant', 'tool_result', 'tool_use', 'result'])
    assert.ok(
      !q.isMissingSessionError!(
        { ...missing, stdout: JSON.stringify({ type, num_turns: 1 }) },
        'abc'
      )
    )
})
test('non-executable worker runs through Node and rebuilds a missing read session exactly once', async (t) => {
  const { root, cwd } = fixture(t)
  const r = new Runner()
  try {
    const [entry] = await r.list({ harness: 'qodercn' })
    assert.equal(entry.status, 'ready', entry.preferenceError ?? '')
    assert.deepEqual(entry.models, ['Auto', 'Qwen4-Max'])
    const input = {
      harness: 'qodercn' as const,
      cwd,
      model: 'Auto',
      effort: 'high',
      session_key: 'key',
      prompt: 'hello'
    }
    for (let i = 0; i < 2; i++) {
      const task = await r.start(input).done
      assert.equal(task.status, 'succeeded', task.error)
      assert.equal(task.reply, 'ok')
      assert.equal(task.usage?.inputTokens, 3)
    }
    const calls = readFileSync(join(root, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    assert.deepEqual(
      calls.map((c) => c.args.includes('--resume')),
      [false, true, false]
    )
    assert.ok(calls.every((c) => c.text === 'hello'))
    assert.throws(() => r.start({ ...input, mode: 'write', read_only_dirs: [root] }), /Qoder CN/)
  } finally {
    await r.close()
  }
})
test('optional Qoder CN is visible only on explicit queries or expanded snapshot', async (t) => {
  const { root } = setup(t)
  env(t, 'HARNESSCUE_ENTRY_QODERCN', '')
  t.mock.method(q, 'discoverPaths', () => [])
  for (const name of ['CODEX', 'CLAUDE', 'ANTIGRAVITY', 'DSH', 'COPILOT', 'TOKENWORKS'])
    env(t, 'HARNESSCUE_ENTRY_' + name, join(root, 'missing'))
  const r = new Runner()
  try {
    assert.ok(!(await r.list()).some((h) => h.id === 'qodercn'))
    assert.ok(!(await snapshot(r, {}, r.shutdownSignal)).harnesses.some((h) => h.id === 'qodercn'))
    assert.ok(
      (await snapshot(r, { include_all_harnesses: true }, r.shutdownSignal)).harnesses.some(
        (h) => h.id === 'qodercn' && h.status === 'missing'
      )
    )
  } finally {
    await r.close()
  }
})

test('custom bare CLI needs CN help and distinguishes status failures from logout', async (t) => {
  const { root } = setup(t)
  env(t, 'QODER_CONFIG_DIR', join(root, 'cfg'))
  const path = join(root, 'custom tool')
  const logged = 'Username: alice\nAuth Source: browser'
  const scan = async (help: string, status: string | Error, version = 'v1.2.2') => {
    const calls: string[] = []
    const [entry] = await scanHarnesses(
      { qodercn: { mode: 'custom', customPath: path } },
      {
        id: 'qodercn',
        file: async () => ({ realPath: path, executable: true }),
        run: async (exe, [arg]) => {
          assert.equal(exe, path)
          calls.push(arg)
          if (arg === '--version') return version
          if (arg === '--help') return help
          if (arg === '--list-models') return 'Auto'
          if (status instanceof Error) throw status
          return status
        }
      }
    )
    return { entry, calls }
  }
  for (const help of ['Usage: qoder', 'Usage: qoder [options]\nSee Qoder CLI CN for China.']) {
    const wrong = await scan(help, logged)
    assert.equal(wrong.entry.status, 'unverified')
    assert.deepEqual(wrong.calls, ['--version', '--help'])
  }
  for (const help of [
    'Usage: qoderclicn [options]',
    'Qoder CLI CN - Defaults to interactive mode.'
  ]) {
    const ok = await scan(help, logged)
    assert.equal(ok.entry.status, 'ready')
    assert.deepEqual(ok.calls, ['--version', '--help', 'status', '--list-models'])
  }
  const off = await scan('', 'Not logged in', 'qoderclicn 1.2.2')
  assert.equal(off.entry.status, 'unverified')
  const expectedLogin = (process.platform === 'win32' ? '& ' : '') + '"' + path + '" login'
  assert.ok(off.entry.preferenceError?.includes(expectedLogin))
  assert.deepEqual(off.calls, ['--version', 'status'])
  for (const status of [
    '',
    new Error('unavailable'),
    'unknown',
    'Username:   \nAuth Source: cli',
    'Auth Source: browser',
    'Username: a\nAuth Source: none',
    'Username: a\nAuth Source: null'
  ]) {
    const { entry } = await scan('Qoder CLI CN', status)
    assert.equal(entry.status, 'unverified')
    assert.match(entry.preferenceError!, /入口验证失败.*status/)
    assert.doesNotMatch(entry.preferenceError!, /尚未登录|--version/)
  }
})
test('exit-zero init-only read/text replays once, writes and non-startup transcripts never replay', async (t) => {
  const { root, cwd } = fixture(t)
  const r = new Runner()
  const calls = () =>
    readFileSync(join(root, 'calls'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  try {
    for (const [mode, prompt, expected] of [
      ['read', 'init', 3],
      ['text', 'init', 3],
      ['write', 'init', 2],
      ['read', 'normal', 2],
      ['read', 'tool', 2],
      ['read', 'unknown', 2]
    ] as const) {
      const input = {
        harness: 'qodercn' as const,
        mode,
        cwd,
        model: 'Auto',
        session_key: mode + prompt,
        prompt
      }
      assert.equal((await r.start(input).done).status, 'succeeded')
      const task = await r.start(input).done
      assert.equal(
        task.status,
        expected === 3 || prompt === 'normal' ? 'succeeded' : 'failed',
        task.error
      )
      assert.deepEqual(
        calls().map((c) => c.args.includes('--resume')),
        expected === 3 ? [false, true, false] : [false, true]
      )
      writeFileSync(join(root, 'calls'), '')
    }
  } finally {
    await r.close()
  }
  const error = 'Error resuming session: Invalid session identifier "abc"'
  for (const errors of [[error], [{ message: error }], [{ message: error, statusCode: 403 }]]) {
    const stdout = JSON.stringify({
      type: 'result',
      is_error: true,
      subtype: 'error',
      num_turns: 0,
      errors
    })
    assert.equal(
      q.isMissingSessionError!({ code: 0, stdout, stderr: '' }, 'abc'),
      !stdout.includes('403')
    )
  }
})
test('live defaults fence session reuse and cached catalogs, including removal', async (t) => {
  const { root, cwd } = fixture(t)
  const settings = join(root, 'settings.json')
  writeFileSync(settings, '{"model":"A"}')
  const r = new Runner()
  const input = { harness: 'qodercn' as const, cwd, prompt: 'normal', session_key: 'model' }
  try {
    const [catalog] = await r.list({ harness: 'qodercn' })
    assert.equal(catalog.configuredModel, 'A')
    assert.equal((await r.start(input).done).model, 'A')
    assert.equal((await r.start(input).done).resumed, true)
    writeFileSync(settings, '{"model":"B"}')
    const updated = await q.probeCatalog(async () => assert.fail('do not re-probe'), cwd, catalog)
    assert.equal(updated.configuredModel, 'B')
    const changed = await r.start(input).done
    assert.equal(changed.model, 'B')
    assert.equal(changed.resumed, false)
    unlinkSync(settings)
    const cleared = await r.start(input).done
    assert.equal(cleared.model, null)
    assert.equal(cleared.resumed, false)
    assert.equal(r.db.sessions().length, 0)
    assert.deepEqual(
      await q.resolveSessionIdentity!({
        ...opts,
        workspace: cwd,
        model: 'explicit',
        effort: 'low'
      }),
      { model: 'explicit', effort: 'low' }
    )
  } finally {
    await r.close()
  }
})
test('Qoder requires an absolute config directory for adapter and client checks', async (t) => {
  const { cwd } = setup(t)
  env(t, 'QODER_CONFIG_DIR', 'relative')
  assert.throws(() => q.protectedTempRoots!(), DomainError)
  assert.throws(() => q.preflightRead!(cwd, cwd), /绝对路径/)
  await assert.rejects(
    q.probeCatalog(async () => ''),
    DomainError
  )
  await assert.rejects(diagnoseClient('qodercn'), /QODER_CONFIG_DIR/)
})
test('reasoning and top-level tool results feed observers and zero usage stays unknown', () => {
  for (const content of [
    [{ type: 'reasoning', reasoning: 'step' }],
    [{ type: 'thinking', reasoning: 'step' }]
  ]) {
    for (const frame of [
      { type: 'assistant', content },
      { type: 'assistant', message: { content } },
      { type: 'assistant', message: { content: [] }, content }
    ])
      assert.equal(classifyOutput(JSON.stringify(frame), frame).kind, 'progress')
  }
  const frame = {
    type: 'user',
    message: { content: [] },
    content: [
      { type: 'tool_result', is_error: true },
      { type: 'tool_result', is_error: false }
    ]
  }
  assert.equal(toolResults(frame).filter(toolFailed).length, 1)
  assert.equal(
    q.isMissingSessionError!(
      {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error',
          is_error: true,
          num_turns: 0,
          errors: ['Error resuming session: Invalid session identifier "abc"', { statusCode: 403 }]
        })
      },
      'abc'
    ),
    false
  )
  assert.equal(
    q.isMissingSessionError!(
      {
        code: 0,
        stderr: 'Error resuming session: Invalid session identifier "abc"\nNot logged in',
        stdout: ''
      },
      'abc'
    ),
    false
  )
  for (const msg of ['HTTP 403, please sign in.', 'HTTP 401.', 'HTTP 429.'])
    assert.equal(
      q.isMissingSessionError!(
        {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            type: 'result',
            subtype: 'error',
            is_error: true,
            num_turns: 0,
            errors: [{ message: 'session abc not found' }, { message: msg }]
          })
        },
        'abc'
      ),
      false
    )
  const zero = { input_tokens: 0, output_tokens: 0 }
  const assistant = JSON.stringify({ type: 'assistant', message: { usage: zero } })
  assert.equal(extractUsage('qodercn', assistant), null)
  assert.equal(
    extractUsage('qodercn', assistant + '\n' + JSON.stringify({ type: 'result', usage: zero })),
    null
  )
  assert.deepEqual(extractUsage('claude', assistant), { inputTokens: 0, outputTokens: 0 })
})
test('network retry never reuses an already invalidated session and stale write clears its binding', async (t) => {
  const { root, cwd } = fixture(t)
  const log = join(root, 'invocations.log')
  const runtime = join(root, 'runtime-retry.mjs')
  const countFile = join(root, 'count.txt')
  writeFileSync(
    runtime,
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('qoderclicn 1.2.2'); process.exit(0) }
if (args[0] === 'status') { console.log('Username: u\\nAuth Source: local'); process.exit(0) }
if (args[0] === '--list-models') { console.log('Auto'); process.exit(0) }
const prompt = readFileSync(0, 'utf8').trim()
const idx = args.indexOf('--resume')
const resumed = idx >= 0 ? args[idx + 1] : ''
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ prompt, resumed }) + '\\n')
if (prompt === 'seed') {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'seeded', session_id: 'stale-sess' }))
  process.exit(0)
}
if (prompt === 'write-stale' && resumed === 'stale-sess') {
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'stale-sess' }))
  console.error('Error resuming session: Invalid session identifier "stale-sess".')
  process.exit(0)
}
if (prompt === 'net-retry') {
  if (resumed === 'stale-sess') {
    console.error('Error resuming session: Invalid session identifier "stale-sess".')
    process.exit(0)
  }
  const n = existsSync(${JSON.stringify(countFile)}) ? Number(readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0
  writeFileSync(${JSON.stringify(countFile)}, String(n + 1))
  if (n === 0) {
    console.error('ECONNRESET')
    process.exit(1)
  }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'recovered', session_id: 'fresh-sess' }))
  process.exit(0)
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'fresh-write' }))`
  )
  const entryPath = join(root, process.platform === 'win32' ? 'qoder-retry.cmd' : 'qoder-retry')
  if (process.platform === 'win32')
    writeFileSync(entryPath, `@echo off\r\n"${process.execPath}" "${runtime}" %*\r\n`)
  else {
    writeFileSync(entryPath, `#!/bin/sh\nexec "${process.execPath}" "${runtime}" "$@"\n`)
    chmodSync(entryPath, 0o755)
  }
  env(t, 'HARNESSCUE_ENTRY_QODERCN', entryPath)
  env(t, 'HARNESSCUE_NETWORK_RETRY_MAX', '1')
  const r = new Runner()
  try {
    const seeded = await r.start({
      harness: 'qodercn',
      cwd,
      model: 'Auto',
      prompt: 'seed',
      session_key: 'retry-key'
    }).done
    assert.equal(seeded.status, 'succeeded')
    const recovered = await r.start({
      harness: 'qodercn',
      cwd,
      model: 'Auto',
      prompt: 'net-retry',
      session_key: 'retry-key'
    }).done
    assert.equal(recovered.status, 'succeeded')
    assert.equal(recovered.reply, 'recovered')
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line))
      .filter((item) => item.prompt === 'net-retry')
    assert.deepEqual(
      calls.map((c) => c.resumed),
      ['stale-sess', '', '']
    )

    const wSeed = await r.start({
      harness: 'qodercn',
      mode: 'write',
      cwd,
      model: 'Auto',
      prompt: 'seed',
      session_key: 'write-key'
    }).done
    assert.equal(wSeed.status, 'succeeded')
    const wFail = await r.start({
      harness: 'qodercn',
      mode: 'write',
      cwd,
      model: 'Auto',
      prompt: 'write-stale',
      session_key: 'write-key'
    }).done
    assert.equal(wFail.status, 'failed')
    assert.match(wFail.error ?? '', /写入会话已失效/)
    assert.equal(r.db.sessions({ session_key: 'write-key' }).length, 0)
  } finally {
    await r.close()
  }
})
