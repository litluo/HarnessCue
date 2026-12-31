import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  mkdtempSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  openSync,
  closeSync,
  unlinkSync,
  statSync
} from 'node:fs'
import { PassThrough } from 'node:stream'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import cp, { spawnSync } from 'node:child_process'
import { parse } from 'yaml'
import { setup } from './helpers.ts'
import { env, fixture as worktreeFixture } from './worktree-fixture.ts'
import { qodercn } from '../src/adapters/qodercn.ts'
import { tokenworks as tw } from '../src/adapters/tokenworks.ts'
import { Runner } from '../src/runner/index.ts'
import { invoke } from '../src/runner/process.ts'
import { monitorSummary, snapshot } from '../src/mcp/monitor.ts'
import { executeTool } from '../src/mcp/tools.ts'
import { scanHarnesses } from '../src/harnesses/index.ts'
import { modelArguments } from '../src/contracts/agents.ts'
import { tools, valid } from '../src/mcp/schema.ts'

function fixture(t: TestContext) {
  const { root, cwd } = setup(t)
  const home = join(root, 'tw'),
    other = join(root, 'original')
  mkdirSync(other)
  mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  env(t, 'TOKENWORKS_HOME', home)
  env(t, 'DSH_HOME', other)
  writeFileSync(
    join(home, 'tokenworks-bootstrap.json'),
    JSON.stringify({ lastDefaultModel: 'alpha' })
  )
  return { root, cwd, home, other, path: process.env.HARNESSCUE_ENTRY_CLAUDE! }
}
test('optional missing harness is visible only on explicit queries or custom registration', async (t) => {
  const { root, path } = fixture(t)
  process.env.HARNESSCUE_ENTRY_CLAUDE = join(root, 'absent')
  for (const id of ['CODEX', 'COPILOT', 'ANTIGRAVITY', 'DSH'])
    env(t, 'HARNESSCUE_ENTRY_' + id, join(root, 'absent'))
  env(t, 'HARNESSCUE_ENTRY_TOKENWORKS', '')
  env(t, 'LOCALAPPDATA', root)
  env(t, 'HARNESSCUE_ENTRY_QODERCN', '')
  t.mock.method(qodercn, 'discoverPaths', () => [])
  t.mock.method(tw, 'discoverPaths', () => [])
  const r = new Runner()
  try {
    const signal = r.shutdownSignal
    const list = await executeTool(r, 'harness_list', {}, signal)
    assert.ok('harnesses' in list && list.harnesses.length === 5)
    assert.equal((await snapshot(r, {}, signal)).harnesses.length, 5)
    const all = await snapshot(r, { include_all_harnesses: true }, signal)
    assert.equal(all.harnesses.length, 7)
    assert.equal(all.harnesses.find((h) => h.id === 'tokenworks')?.status, 'missing')
    assert.equal((await snapshot(r, { include_all_harnesses: false }, signal)).harnesses.length, 5)
    assert.match(await monitorSummary(r, signal), /0\/5/)
    const one = await executeTool(r, 'harness_list', { harness: 'tokenworks' }, signal)
    assert.ok('harnesses' in one && one.harnesses[0].status === 'missing')
    assert.ok(
      valid(tools.find((t) => t.name === 'harness_start')!.inputSchema, {
        harness: 'tokenworks',
        prompt: 'ok'
      })
    )
    const out = join(root, 'doctor'),
      fd = openSync(out, 'w')
    try {
      const child = spawnSync(process.execPath, ['src/cli.ts', '--doctor', '--json'], {
        env: {
          ...process.env,
          HARNESSCUE_ENTRY_QODERCN: join(root, 'absent-qoder'),
          PATH: root,
          ProgramFiles: root,
          LOCALAPPDATA: root,
          APPDATA: root,
          HOME: root,
          USERPROFILE: root,
          QODER_CONFIG_DIR: join(root, '.qoder-cn')
        },
        stdio: ['ignore', fd, 'inherit'],
        windowsHide: true,
        timeout: 30000
      })
      assert.equal(child.status, 0)
      const rows = JSON.parse(readFileSync(out, 'utf8')).harnesses
      // Pin this unrelated optional harness even on machines with /opt or /Applications installs.
      assert.equal(rows.find((h: { id: string }) => h.id === 'qodercn')?.status, 'missing')
      assert.ok(
        !rows.some(
          (h: { id: string; status: string }) => h.id === 'tokenworks' && h.status === 'missing'
        )
      )
    } finally {
      closeSync(fd)
    }
    process.env.HARNESSCUE_ENTRY_TOKENWORKS = join(root, 'absent')
    assert.ok((await r.list()).find((h) => h.id === 'tokenworks')?.preferenceError)
    process.env.HARNESSCUE_ENTRY_TOKENWORKS = path
    env(t, 'FIXTURE_TW', 'ready')
    assert.equal((await r.list()).find((h) => h.id === 'tokenworks')?.status, 'ready')
    process.env.TOKENWORKS_HOME = process.env.DSH_HOME!
    const invalid = (await r.list({ refresh: true })).find((h) => h.id === 'tokenworks')
    assert.equal(invalid?.status, 'unverified')
    assert.match(invalid?.preferenceError ?? '', /独立数据目录/)
  } finally {
    await r.close()
  }
})
test('desktop discovery never scans bare dsh and preserves unverified installations', async (t) => {
  fixture(t)
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    const paths: string[] = []
    const [result] = await scanHarnesses(
      {},
      {
        id: 'tokenworks',
        platform,
        env: { LOCALAPPDATA: 'C:/local', PATH: '/bin' },
        file: async (path) => {
          paths.push(path)
          return { realPath: path, executable: true }
        },
        run: async () => 'unrecognized'
      }
    )
    assert.equal(paths.length, platform === 'darwin' ? 3 : platform === 'win32' ? 1 : 0)
    if (platform === 'darwin')
      assert.deepEqual(
        paths,
        ['USTC TokenWorks', '词元工坊', 'TokenWorks'].map(
          (name) => '/Applications/' + name + '.app/Contents/Resources/runtime/cli/bin/dsh'
        )
      )
    assert.equal(result.status, paths.length ? 'unverified' : 'missing')
    for (const path of paths) assert.match(path, /tokenworks|词元工坊/i)
  }
})
test('isolated offline catalog, overlay, cache, permissions and workspace guards', async (t) => {
  const { root, home, cwd, other } = fixture(t)
  const patch = join(home, 'profiles/desktop/cordis.patch.yml')
  writeFileSync(
    patch,
    '- id: agent-default-model\n  config: {model: beta}\n- id: llm-pi-ai\n  config: {providers: {extra: {models: [local]}}}'
  )
  let probe = ''
  const catalog = await tw.probeCatalog(async (flags, _, overrides) => {
    probe = overrides!.DSH_HOME!
    assert.deepEqual(flags, ['--profile', 'tw', '--dump-default-config'])
    assert.ok(existsSync(join(probe, 'profiles/tw/package.json')))
    return '- id: tokenworks-bootstrap\n  config:\n    modelCatalog:\n      beta: {details: "Low、High、Max，默认 High"}\n      other: {details: "Low、Medium、High、Xhigh，默认 Medium"}'
  })
  assert.ok(probe && !existsSync(probe))
  assert.equal(catalog.configuredModel, 'beta')
  assert.deepEqual(catalog.reasoning.beta, { levels: ['low', 'high', 'max'], defaultLevel: 'high' })
  assert.deepEqual(catalog.reasoning.other.levels, ['low', 'medium', 'high', 'xhigh'])
  assert.ok(catalog.models.includes('extra/local'))
  assert.deepEqual(modelArguments({ harness: 'tokenworks', model: 'beta', effort: 'high' }), [])
  const updates = join(home, 'tokenworks/configuration-updates')
  mkdirSync(updates, { recursive: true })
  writeFileSync(join(updates, 'cache'), 'example')
  symlinkSync(
    join(home, 'profiles'),
    join(updates, 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  for (const name of ['tokenworks-account.json', '.credentials.yaml'])
    writeFileSync(join(home, name), '{}')
  const options = { workspace: cwd, model: 'beta', effort: 'high', catalog, ephemeral: true }
  const temp = () => mkdtempSync(join(root, 'scratch-'))
  for (const mode of ['text', 'read', 'write'] as const) {
    const call = await tw.prepareCall!({ ...options, tempDir: temp(), mode })
    const isolated = call.env!.DSH_HOME!
    assert.ok(call.flags.includes('tw') && !call.flags.includes('--model'))
    const rows = parse(readFileSync(call.flags[call.flags.indexOf('--patch') + 1], 'utf8'))
    const byId = (id: string) => rows.find((r: { id: string }) => r.id === id)
    for (const id of [
      'subagent',
      'tool-web',
      'tokenworks-remote',
      'eduwork-search',
      'mermaid',
      'dsh-wechat'
    ])
      assert.equal(byId(id).disabled, true)
    for (const id of ['credentials', 'authorization', 'eduwork-desktop-services'])
      assert.equal(byId(id).disabled, false)
    assert.deepEqual(byId('credentials').config, {
      dshHome: isolated.replaceAll('\\', '/'),
      watch: false
    })
    assert.deepEqual(byId('agent-default-model').config, {
      provider: 'ustc-llm',
      model: 'beta',
      reasoningEffort: 'high'
    })
    assert.equal(!!byId('tool-bash'), mode !== 'write')
    assert.equal(!!byId('tool-fs'), mode === 'text')
    assert.ok(byId('spill-local'))
    for (const file of [
      'tokenworks-account.json',
      '.credentials.yaml',
      'tokenworks-bootstrap.json',
      'tokenworks/configuration-updates/cache'
    ]) {
      const copied = join(isolated, file)
      assert.equal(readFileSync(copied, 'utf8'), readFileSync(join(home, file), 'utf8'))
      if (process.platform !== 'win32') assert.equal(statSync(copied).mode & 0o777, 0o600)
    }
    assert.ok(!existsSync(join(isolated, 'tokenworks/configuration-updates/linked')))
  }
  assert.deepEqual(readdirSync(other), [])
  writeFileSync(join(cwd, '.env.local'), 'GIT_DIR=invalid')
  await assert.rejects(tw.prepareCall!({ ...options, mode: 'read', tempDir: temp() }), /环境文件/)
  await assert.rejects(
    tw.prepareCall!({
      ...options,
      mode: 'read',
      workspace: root,
      tempDir: temp(),
      ephemeral: false
    }),
    /工作区内/
  )
})
test('TokenWorks waits for split bootstrap, parses usage and resumes only its own sessions', async (t) => {
  const { path, cwd, other } = fixture(t)
  env(t, 'HARNESSCUE_ENTRY_TOKENWORKS', path)
  env(t, 'FIXTURE_TW', 'ready')
  const r = new Runner()
  try {
    const [entry] = await r.list({ harness: 'tokenworks' })
    assert.equal(entry.status, 'ready', entry.preferenceError ?? '')
    assert.equal(entry.configuredModel, 'alpha')
    assert.deepEqual(entry.reasoning.alpha.levels, ['off', 'low', 'medium', 'high', 'xhigh'])
    const input = {
      harness: 'tokenworks' as const,
      prompt: 'question',
      cwd,
      session_key: 'review',
      effort: 'medium',
      timeout_sec: 12
    }
    const result = await r.start(input).done
    assert.equal(result.status, 'succeeded', result.error)
    assert.equal(result.reply, 'ok')
    assert.equal(result.model, 'campus/alpha')
    assert.equal(result.usage?.inputTokens, 12)
    assert.doesNotMatch(JSON.stringify(result.activity), /bootstrap/)
    assert.equal((await r.start(input).done).resumed, true)
    assert.match((await r.start({ ...input, effort: 'max' }).done).error!, /effort/)
    assert.deepEqual(readdirSync(other), [])
  } finally {
    await r.close()
  }
})
test('stdin readiness fallback, early exit and cancellation', async (t) => {
  const { path, root, cwd } = fixture(t)
  const received = join(root, 'received')
  const controller = new AbortController()
  const run = (mode: string, ms: number) =>
    invoke(
      path,
      [],
      'delayed',
      cwd,
      controller.signal,
      { ...process.env, FIXTURE_TW: mode },
      tw,
      () => {},
      () => {},
      undefined,
      undefined,
      { pattern: /never/, fallbackMs: ms }
    )
  assert.equal((await run('exit', 8000)).code, 1)
  assert.ok(!existsSync(received))
  const started = Date.now()
  await run('wait', 300)
  assert.ok(Date.now() - started >= 280)
  assert.equal(readFileSync(received, 'utf8'), 'delayed')
  const pending = run('wait', 8000)
  controller.abort()
  await assert.rejects(pending, /取消/)
})

test('TokenWorks writes only inside the mapped Worktree and disposes its temporary profile', async (t) => {
  const { root, input } = await worktreeFixture(t)
  env(t, 'HARNESSCUE_ENTRY_TOKENWORKS', process.env.HARNESSCUE_ENTRY_CLAUDE!)
  env(t, 'TOKENWORKS_HOME', join(root, 'tw'))
  env(t, 'DSH_HOME', join(root, 'original'))
  env(t, 'FIXTURE_TW', 'ready')
  const runner = new Runner()
  try {
    const task = await runner.start({ ...input, harness: 'tokenworks', model: 'alpha' }).done
    assert.equal(task.status, 'succeeded', task.error)
    assert.equal(task.worktree?.changed_files_total, 1)
    assert.ok(task.worktree?.changed_files.some((name) => name.endsWith('/tw-output')))
    assert.ok(!existsSync(join(input.cwd, 'tw-output')))
    assert.ok(!existsSync(readFileSync(join(root, 'temporary-home'), 'utf8')))
  } finally {
    await runner.close()
  }
})

test('TokenWorks rejects both directions of nesting, equality and redirected persistence or caches', async (t) => {
  const { root, home, cwd, other } = fixture(t)
  const prepare = () =>
    tw.prepareCall!({
      mode: 'read',
      model: 'alpha',
      effort: null,
      workspace: cwd,
      ephemeral: false,
      tempDir: mkdtempSync(join(root, 'scratch-'))
    })
  for (const path of [home, root, join(home, 'nested')]) {
    process.env.DSH_HOME = path
    await assert.rejects(prepare(), /DSH 数据目录分离/)
  }
  process.env.DSH_HOME = other
  await assert.rejects(
    tw.prepareCall!({
      mode: 'read',
      model: 'alpha',
      effort: null,
      workspace: cwd,
      ephemeral: true,
      tempDir: other
    }),
    /原版 DSH/
  )
  assert.deepEqual(readdirSync(other), [])
  mkdirSync(join(home, 'tokenworks'))
  for (const name of [
    'sessions',
    'storages',
    'attachments',
    'tokenworks/configuration-updates',
    '.credentials.yaml'
  ]) {
    const link = join(home, name)
    for (const target of [other, cwd]) {
      symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
      await assert.rejects(prepare(), /工作区内|独立数据目录之外/)
      unlinkSync(link)
    }
  }
  assert.deepEqual(readdirSync(other), [])
})
test('plain dsh without TokenWorks bootstrap remains unverified', async (t) => {
  const { path } = fixture(t)
  const [entry] = await scanHarnesses(
    { tokenworks: { mode: 'custom', customPath: path } },
    {
      id: 'tokenworks',
      run: async (_, args) =>
        args.includes('--version') ? 'dsh 1.0.0' : '- id: agent-default-model'
    }
  )
  assert.equal(entry.status, 'unverified')
})
test('catalog and live defaults preserve provider identity and slash models', async (t) => {
  const { home, root, cwd } = fixture(t)
  const patch = join(home, 'profiles/desktop/cordis.patch.yml')
  const routes =
    '- id: llm-pi-ai\n  config:\n    providers:\n      vendor: {models: [alpha]}\n      campus: {modelOverrides: {beta: {contextWindow: 1024}}}\n'
  const dump = async () =>
    '- id: tokenworks-bootstrap\n  config:\n    routeId: campus\n    modelCatalog:\n      vendor/alpha: {details: "Low、High，默认 Low"}\n      beta: {details: "Low、Medium high-performance，默认 Medium"}\n      "-bad": {}\n'
  const setDefault = (fields: string) =>
    writeFileSync(patch, routes + '- id: agent-default-model\n  config: {' + fields + '}\n')
  setDefault('provider: vendor, model: alpha')
  const catalog = await tw.probeCatalog(dump)
  assert.deepEqual(catalog.models.sort(), ['beta', 'campus/vendor/alpha', 'vendor/alpha'])
  assert.equal(catalog.configuredModel, 'vendor/alpha')
  assert.deepEqual(catalog.reasoning['vendor/alpha'].levels, [])
  assert.deepEqual(catalog.reasoning['campus/vendor/alpha'].levels, ['low', 'high'])
  assert.deepEqual(catalog.reasoning.beta, { levels: ['low', 'medium'], defaultLevel: 'medium' })
  const prepare = async (model: string | null = null) => {
    const call = await tw.prepareCall!({
      mode: 'text',
      model,
      effort: null,
      catalog,
      workspace: cwd,
      ephemeral: true,
      tempDir: mkdtempSync(join(root, 'scratch-'))
    })
    return parse(readFileSync(call.flags[call.flags.indexOf('--patch') + 1], 'utf8')).find(
      (row: { id: string }) => row.id === 'agent-default-model'
    ).config
  }
  assert.deepEqual(await prepare(), { provider: 'vendor', model: 'alpha' })
  assert.deepEqual(await prepare('vendor/alpha'), { provider: 'vendor', model: 'alpha' })
  assert.deepEqual(await prepare('campus/vendor/alpha'), {
    provider: 'campus',
    model: 'vendor/alpha'
  })
  setDefault('provider: campus, model: beta, reasoningEffort: low')
  assert.equal((await tw.probeCatalog(dump)).defaultReasoning?.defaultLevel, 'low')
  assert.deepEqual(await prepare(), { provider: 'campus', model: 'beta', reasoningEffort: 'low' })
  unlinkSync(patch)
  assert.deepEqual(await prepare(), { provider: 'campus', model: 'alpha' })
  unlinkSync(join(home, 'tokenworks-bootstrap.json'))
  await assert.rejects(prepare(), /默认模型/)
})
test('profile collection keys and unknown tags cannot leak YAML into stderr', (t) => {
  const { root, home } = fixture(t)
  writeFileSync(
    join(home, 'profiles/desktop/cordis.patch.yml'),
    '- id: agent-default-model\n  config:\n    ? [MOCK_KEY, test]\n    : !unknown MOCK_VALUE\n'
  )
  const file = join(root, 'stderr'),
    fd = openSync(file, 'w')
  try {
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import {profile} from './src/adapters/dsh-catalog.ts';await profile(process.env.TOKENWORKS_HOME,'desktop')"
      ],
      {
        stdio: ['ignore', 'ignore', fd],
        windowsHide: true,
        env: { ...process.env, NODE_NO_WARNINGS: '0' }
      }
    )
    assert.equal(child.status, 0)
    assert.equal(readFileSync(file, 'utf8'), '')
  } finally {
    closeSync(fd)
  }
})
test('stdin error ends readiness wait and flush filters only informational bootstrap lines', async (t) => {
  const { cwd, path } = fixture(t)
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    unref() {}
  })
  const mock = t.mock.method(cp, 'spawn', () => child)
  syncBuiltinESMExports()
  const logs: string[] = []
  const run = () =>
    invoke(
      path,
      [],
      'input',
      cwd,
      new AbortController().signal,
      {},
      tw,
      (event) => logs.push(event.detail ?? ''),
      () => {},
      undefined,
      undefined,
      { pattern: /never/, fallbackMs: 8000 }
    )
  try {
    const pending = run()
    child.stderr.write(
      'tokenworks-bootstrap: 认证失败 token=MOCK_SECRET\ntokenworks-bootstrap: 已忽略 2 个重复键'
    )
    child.emit('close', 1)
    const result = await pending
    assert.match(result.stderr, /认证失败/)
    assert.doesNotMatch(result.stderr, /已忽略/)
    assert.match(logs.join(''), /认证失败/)
    assert.doesNotMatch(logs.join(''), /已忽略|MOCK_SECRET/)
    assert.equal(logs.length, 1)
    child.removeAllListeners()
    child.stdin = new PassThrough()
    const failed = run()
    child.stdin.emit('error', new Error('pipe'))
    await assert.rejects(failed, /输入管道/)
    assert.ok(child.stdin.destroyed)
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('standalone list, scan and doctor refuse temporary profiles in cwd, repository and DSH home', async (t) => {
  const { path, cwd, other, root } = fixture(t)
  env(t, 'HARNESSCUE_ENTRY_TOKENWORKS', path)
  env(t, 'FIXTURE_TW', 'ready')
  for (const id of ['CODEX', 'DSH', 'ANTIGRAVITY', 'COPILOT', 'QODERCN'])
    env(t, 'HARNESSCUE_ENTRY_' + id, join(root, 'missing'))
  process.env.HARNESSCUE_ENTRY_CLAUDE = join(root, 'missing')
  const original = process.cwd()
  const cli = join(original, 'src/cli.ts')
  mkdirSync(join(cwd, '.git'))
  const sub = join(cwd, 'sub')
  mkdirSync(sub)
  const runner = new Runner()
  const keys = ['TEMP', 'TMP', 'TMPDIR']
  for (const key of keys) env(t, key, root)
  try {
    process.chdir(sub)
    for (const parent of [sub, cwd, other]) {
      const temp = mkdtempSync(join(parent, 'probe-'))
      for (const key of keys) process.env[key] = temp
      const before = statSync(temp, { bigint: true }).mtimeNs
      const result = await executeTool(
        runner,
        'harness_list',
        { refresh: true },
        runner.shutdownSignal
      )
      assert.ok(
        'harnesses' in result &&
          result.harnesses.some((h) => h.id === 'tokenworks' && h.status === 'unverified')
      )
      const rows = await scanHarnesses()
      assert.equal(rows.find((h) => h.id === 'tokenworks')?.status, 'unverified')
      const file = join(root, 'doctor-output'),
        fd = openSync(file, 'w')
      try {
        const child = spawnSync(process.execPath, [cli, '--doctor', '--json'], {
          stdio: ['ignore', fd, 'inherit'],
          windowsHide: true,
          timeout: 10000
        })
        assert.equal(child.status, 0)
        assert.equal(
          JSON.parse(readFileSync(file, 'utf8')).harnesses.find(
            (h: { id: string }) => h.id === 'tokenworks'
          ).status,
          'unverified'
        )
      } finally {
        closeSync(fd)
      }
      assert.equal(statSync(temp, { bigint: true }).mtimeNs, before)
      assert.deepEqual(readdirSync(temp), [])
    }
  } finally {
    process.chdir(original)
    await runner.close()
  }
})
test('qualified invalid desktop and cached defaults never reach DSH fallback', async (t) => {
  const { root, home, cwd } = fixture(t)
  const patch = join(home, 'profiles/desktop/cordis.patch.yml')
  for (const model of ['campus/-bad', 'campus/_bad']) {
    for (const desktop of [true, false]) {
      if (desktop)
        writeFileSync(patch, '- id: agent-default-model\n  config: {model: ' + model + '}')
      else {
        unlinkSync(patch)
        writeFileSync(
          join(home, 'tokenworks-bootstrap.json'),
          JSON.stringify({ lastDefaultModel: model })
        )
      }
      const catalog = await tw.probeCatalog(
        async () => '- id: tokenworks-bootstrap\n  config: {routeId: campus}'
      )
      assert.equal(catalog.configuredModel, null)
      await assert.rejects(
        tw.prepareCall!({
          catalog,
          model: null,
          effort: null,
          mode: 'text',
          workspace: cwd,
          ephemeral: true,
          tempDir: mkdtempSync(join(root, 'temp-'))
        }),
        /默认模型/
      )
    }
  }
})
test('empty replacement list still merges model overrides and their effort levels', async (t) => {
  const { home } = fixture(t)
  writeFileSync(
    join(home, 'profiles/desktop/cordis.patch.yml'),
    '- id: llm-pi-ai\n  config: {providers: {vendor: {models: [], modelOverrides: {special: {reasoningEfforts: {low: low, high: high}}}}}}'
  )
  const catalog = await tw.probeCatalog(async () => '- id: tokenworks-bootstrap\n  config: {}')
  assert.ok(catalog.models.includes('vendor/special'))
  assert.deepEqual(catalog.reasoning['vendor/special'].levels, ['low', 'high'])
})
test('live default switch reports the resolved model effort', async (t) => {
  const { path, home, cwd } = fixture(t)
  env(t, 'HARNESSCUE_ENTRY_TOKENWORKS', path)
  env(t, 'FIXTURE_TW', 'ready')
  const r = new Runner()
  try {
    const [entry] = await r.list({ harness: 'tokenworks' })
    assert.equal(entry.defaultReasoning?.defaultLevel, 'medium')
    writeFileSync(
      join(home, 'tokenworks-bootstrap.json'),
      JSON.stringify({ lastDefaultModel: 'campus/beta' })
    )
    const task = await r.start({ harness: 'tokenworks', cwd, prompt: 'question' }).done
    assert.equal(task.status, 'succeeded', task.error)
    assert.equal(task.model, 'campus/beta')
    assert.equal(task.effort, 'high')
  } finally {
    await r.close()
  }
})
test('bootstrap logging retains diagnostics appended to informational messages', () => {
  for (const message of ['生图模型 3 个', '配置已应用（2 个模型）', '已忽略 1 个配置键']) {
    const line = 'tokenworks-bootstrap: ' + message
    assert.ok(tw.ignoreLine!.test(line))
    for (const detail of ['403 forbidden', 'rate limit', '认证失败'])
      assert.ok(!tw.ignoreLine!.test(line + ' ' + detail))
  }
})
test('macOS continues to second desktop when first candidate lacks bootstrap', async (t) => {
  fixture(t)
  const [entry] = await scanHarnesses(
    {},
    {
      id: 'tokenworks',
      platform: 'darwin',
      file: async (path) => ({ realPath: path, executable: true }),
      run: async (path, args) => {
        if (args.includes('--version')) return 'dsh 1.2.3'
        return path.includes('/词元工坊.app')
          ? '- id: tokenworks-bootstrap\n  config: {routeId: campus}'
          : '- id: agent-default-model'
      }
    }
  )
  assert.deepEqual(
    entry.candidates.map((c) => c.status),
    ['unverified', 'ready', 'ready']
  )
  assert.equal(entry.status, 'ready')
  assert.equal(entry.path, entry.candidates[1].path)
  assert.equal(entry.preferenceError, null)
  assert.equal(entry.dshDefaultProvider, 'campus')
})

test('macOS prefers the USTC TokenWorks bundle when legacy names also work', async (t) => {
  fixture(t)
  const [entry] = await scanHarnesses(
    {},
    {
      id: 'tokenworks',
      platform: 'darwin',
      file: async (path) => ({ realPath: path, executable: true }),
      run: async (_, args) =>
        args.includes('--version') ? 'dsh 1.2.3' : '- id: tokenworks-bootstrap\n  config: {}'
    }
  )
  assert.equal(
    entry.path,
    '/Applications/USTC TokenWorks.app/Contents/Resources/runtime/cli/bin/dsh'
  )
  assert.equal(entry.status, 'ready')
})
