import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { env } from './worktree-fixture.ts'
import { diagnoseClient } from '../src/config/doctor-client.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  realpathSync,
  symlinkSync,
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parse as toml } from 'smol-toml'
import { parse as yaml } from 'yaml'
import { printConfig, snippets } from '../src/config/snippets.ts'

test('registration templates preserve spaces, apostrophes and backslashes in injected paths', () => {
  const cli = "C:\\work dir\\Luo's $project\\src\\cli.ts",
    node = 'C:\\bin files\\node.exe'
  const config = snippets(cli, node)
  const expected = { command: node, args: [cli] }
  assert.equal(JSON.parse(config.antigravity.files['plugin.json']).name, 'harnesscue')
  assert.deepEqual(
    JSON.parse(config.antigravity.files['mcp_config.json']).mcpServers.harnesscue,
    expected
  )
  assert.deepEqual(structuredClone(toml(config.codex.files['config.toml'])), {
    mcp_servers: { harnesscue: expected }
  })
  assert.deepEqual(JSON.parse(config.claude.files['.mcp.json']).mcpServers.harnesscue, expected)
  assert.match(config.claude.command!, /^claude mcp add .* -- '/)
  assert.deepEqual(yaml(config.dsh.files['cordis.patch.yml'])[0].insert[0].config, {
    ...expected,
    serverName: 'harnesscue',
    transport: 'stdio'
  })
  assert.deepEqual(JSON.parse(config.copilot.files['mcp-config.json']).mcpServers.harnesscue, {
    ...expected,
    type: 'local',
    tools: ['*']
  })
  for (const name of Object.keys(config))
    assert.deepEqual(Object.keys(JSON.parse(printConfig([name, '--json']))), [name])
  assert.throws(() => printConfig(['all', 'claude']))
  assert.throws(() => printConfig(['__proto__']))
})

test('real CLI prints all snippets, help, machine JSON and errors on invalid targets', (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'hc-config-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function run(...args: string[]) {
    const out = join(dir, 'out'),
      err = join(dir, 'err')
    const fds = [openSync(out, 'w'), openSync(err, 'w')]
    try {
      const child = spawnSync(process.execPath, [resolve('src/cli.ts'), ...args], {
        cwd: dir,
        env: {
          ...process.env,
          CODEX_HOME: dir,
          DSH_HOME: dir,
          HOME: dir,
          USERPROFILE: dir,
          COPILOT_HOME: dir,
          QODER_CONFIG_DIR: dir,
          CLAUDE_CONFIG_DIR: dir
        },
        stdio: ['ignore', ...fds],
        windowsHide: true,
        timeout: 5000
      })
      if (child.error) throw child.error
      return {
        status: child.status,
        out: readFileSync(out, 'utf8'),
        err: readFileSync(err, 'utf8')
      }
    } finally {
      fds.forEach((fd) => closeSync(fd))
    }
  }
  const result = run('--print-config', 'all', '--json')
  assert.equal(result.status, 0, result.err)
  const config = JSON.parse(result.out)
  assert.deepEqual(Object.keys(config).sort(), [
    'antigravity',
    'claude',
    'codex',
    'copilot',
    'dsh',
    'qodercn'
  ])
  assert.deepEqual(JSON.parse(config.claude.files['.mcp.json']).mcpServers.harnesscue.args, [
    resolve('src/cli.ts')
  ])
  for (const [client, subdir, file] of [
    ['claude', '', '.claude.json'],
    ['qodercn', '', 'settings.json'],
    ['antigravity', '.gemini/antigravity', 'mcp_config.json'],
    ['copilot', '', 'mcp-config.json'],
    ['dsh', 'profiles/desktop', 'cordis.patch.yml']
  ]) {
    mkdirSync(join(dir, subdir), { recursive: true })
    const template = config[client]
    assert.match(template.instructions, /重载 MCP 或新建会话.*harness_app_snapshot/)
    writeFileSync(join(dir, subdir, file), template.files[client === 'claude' ? '.mcp.json' : file])
    const result = run('--doctor', '--client', client)
    assert.match(result.out, /\[PASS\] registration/)
    assert.match(result.out, /\[WARN\] readOnly/)
    assert.doesNotMatch(result.out, /\[FAIL\]/)
  }
  const qoder = JSON.parse(run('--print-config', 'qodercn', '--read-only', '--json').out).qodercn
  writeFileSync(join(dir, 'settings.json'), qoder.files['settings.json'])
  assert.match(run('--doctor', '--client', 'qodercn').out, /\[PASS\] readOnly/)
  rmSync(join(dir, 'settings.json'))
  writeFileSync(join(dir, '.mcp.json'), qoder.files['.mcp.json'])
  assert.match(run('--doctor', '--client', 'qodercn').out, /\[PASS\] registration/)
  rmSync(join(dir, '.mcp.json'))
  const dsh = join(dir, 'profiles/desktop/cordis.patch.yml')
  writeFileSync(dsh, '- secret: !unknown MOCK_SECRET_DO_NOT_PRINT')
  for (const flags of [[], ['--json']]) {
    const report = run('--doctor', '--client', 'dsh', ...flags)
    assert.equal(report.status, 0)
    assert.doesNotMatch(report.out + report.err, /MOCK_SECRET_DO_NOT_PRINT|YAMLWarning/)
    assert.match(report.out, /WARN/)
  }
  writeFileSync(
    dsh,
    config.dsh.files['cordis.patch.yml'].replace(
      'id: mcp-harnesscue',
      'id: mcp-harnesscue\n      disabled: true'
    )
  )
  assert.match(run('--doctor', '--client', 'dsh').out, /\[FAIL\] registration/)
  writeFileSync(
    dsh,
    config.dsh.files['cordis.patch.yml'] + '\n- id: mcp-harnesscue\n  disabled: true\n'
  )
  assert.match(run('--doctor', '--client', 'dsh').out, /\[FAIL\] registration/)
  const claude = join(dir, '.claude.json')
  const server = { command: process.execPath, args: [resolve('src/cli.ts')] }
  const project = (entry: object) =>
    writeFileSync(
      claude,
      JSON.stringify({ projects: { [dir]: { mcpServers: { harnesscue: entry } } } })
    )
  project(server)
  assert.match(run('--doctor', '--client', 'claude').out, /\[PASS\] registration/)
  const projectFile = join(dir, '.mcp.json')
  writeFileSync(projectFile, JSON.stringify({ mcpServers: { harnesscue: server } }))
  assert.doesNotMatch(run('--doctor', '--client', 'claude').out, /冲突/)
  writeFileSync(
    claude,
    JSON.stringify({
      projects: { [dir]: { mcpServers: { harnesscue: server } } },
      mcpServers: { harnesscue: { ...server, args: [...server.args, '--read-only'] } }
    })
  )
  assert.match(run('--doctor', '--client', 'claude').out, /\[WARN\] scope.*冲突/)
  rmSync(projectFile)
  project({
    ...server,
    args: [...server.args, '--doctor'],
    env: { HARNESSCUE_APP_HTML: join(dir, 'missing') }
  })
  assert.match(run('--doctor', '--client', 'claude').out, /\[FAIL\] arguments[\s\S]*\[FAIL\] html/)
  project({ ...server, args: [claude] })
  assert.match(run('--doctor', '--client', 'claude').out, /\[FAIL\] entry/)
  project({ command: '//server/share/node', args: ['\\\\?\\C:\\cli.ts'] })
  assert.match(run('--doctor', '--client', 'claude').out, /\[FAIL\] command[\s\S]*\[FAIL\] entry/)
  rmSync(claude)
  if (process.platform === 'win32') symlinkSync(join(dir, 'profiles'), claude, 'junction')
  else symlinkSync(dsh, claude)
  assert.match(run('--doctor', '--client', 'claude').out, /\[WARN\] config/)
  const readOnly = run('--print-config', 'codex', '--read-only', '--json')
  assert.equal(readOnly.status, 0, readOnly.err)
  const snippet = JSON.parse(readOnly.out).codex.files['config.toml']
  assert.deepEqual(structuredClone(toml(snippet).mcp_servers), {
    harnesscue: {
      command: process.execPath,
      args: [resolve('src/cli.ts'), '--read-only'],
      tool_timeout_sec: 180,
      enabled_tools: [
        'harness_open_monitor',
        'harness_app_snapshot',
        'harness_list',
        'harness_ask',
        'harness_start',
        'harness_status',
        'harness_cancel',
        'harness_sessions'
      ]
    }
  })
  assert.match(run('--print-config', 'codex', '--read-only').out, /--read-only/)
  const text = run('--print-config').out
  for (const name of Object.keys(config)) assert.ok(text.includes('## ' + name))
  const file = join(dir, 'config.toml')
  assert.match(run('--doctor', '--client', 'codex').out, /\[FAIL\] registration/)
  writeFileSync(file, snippet + '\n[features]\nenable_mcp_apps = true')
  const report = JSON.parse(run('--doctor', '--client', 'codex', '--json').out)
  assert.ok(report.checks.every((c: { status: string }) => ['PASS', 'INFO'].includes(c.status)))
  assert.equal(readFileSync(file, 'utf8'), snippet + '\n[features]\nenable_mcp_apps = true')
  writeFileSync(file, snippet.replace('harness_app_snapshot', 'other'))
  assert.match(run('--doctor', '--client', 'codex').out, /\[WARN\] tools.*harness_app_snapshot/)
  assert.match(run('--help').out, /--print-config/)
  const bad = run('--print-config', 'invalid', '--json')
  assert.equal(bad.status, 2)
  assert.equal(bad.out, '')
  assert.match(bad.err, /--print-config/)
})

test('PowerShell parser preserves ASCII and Unicode apostrophes in both arguments', () => {
  const paths = [
    'D:\\O’Neil\\src\\cli.ts',
    ...["'", '‘', '’', '‚', '‛'].map((mark) => 'D:\\O' + mark + 'Neil $project; test\\src\\cli.ts')
  ]
  const cases = paths.map((cli) => {
    const node = cli.replace('src\\cli.ts', 'node.exe')
    return { cli, node, command: snippets(cli, node).claude.command! }
  })
  if (process.platform !== 'win32') {
    assert.match(cases[0].command, /O’Neil/)
    return
  }
  // Parse the generated source as data. Never execute the registration command.
  const script = `
    $ErrorActionPreference='Stop'
    foreach ($case in ($env:HC_QUOTES | ConvertFrom-Json)) {
      $tokens=$null
      $errors=$null
      $ast=[System.Management.Automation.Language.Parser]::ParseInput($case.command,[ref]$tokens,[ref]$errors)
      if ($errors.Count -or $ast.EndBlock.Statements.Count -ne 1) {throw 'invalid syntax'}
      $parts=$ast.EndBlock.Statements[0].PipelineElements[0].CommandElements
      if ($parts[-2].Value -cne $case.node -or $parts[-1].Value -cne $case.cli) {throw 'argument mismatch'}
    }
  `
  const parsed = spawnSync(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    {
      env: { ...process.env, HC_QUOTES: JSON.stringify(cases) },
      windowsHide: true,
      stdio: 'inherit',
      timeout: 30000
    }
  )
  assert.equal(parsed.status, 0, parsed.error?.message)
})

test('client diagnostics reject remote roots and device names before filesystem calls', async (t) => {
  const original = process.env.CODEX_HOME
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'hc-path-')))
  const touched: string[] = []
  try {
    for (const name of ['statSync', 'accessSync', 'lstatSync', 'openSync'] as const) {
      const native = fs[name]
      t.mock.method(
        fs,
        name,
        new Proxy(native, {
          apply(fn, self, args) {
            if (
              typeof args[0] === 'string' &&
              (/^[\\/]{2}/.test(args[0]) || args[0].includes('hc-remote.invalid'))
            ) {
              touched.push(name)
              throw new Error('unexpected remote lookup')
            }
            return Reflect.apply(fn, self, args)
          }
        })
      )
    }
    syncBuiltinESMExports()
    for (const path of [
      '//hc-remote.invalid/share',
      '\\\\hc-remote.invalid\\share',
      '\\\\?\\C:\\node.exe',
      '\\\\.\\pipe\\node'
    ]) {
      process.env.CODEX_HOME = path
      assert.ok(
        (await diagnoseClient('codex')).checks.some((c) => c.id === 'config' && c.status === 'WARN')
      )
      process.env.CODEX_HOME = dir
      writeFileSync(join(dir, 'config.toml'), snippets(path, path).codex.files['config.toml'])
      const { checks } = await diagnoseClient('codex')
      for (const id of ['entry', 'command'])
        assert.ok(checks.some((c) => c.id === id && c.status === 'FAIL'))
    }
    const link = join(dir, 'local-link')
    symlinkSync(dirname(process.execPath), link, process.platform === 'win32' ? 'junction' : 'dir')
    const binary = join(link, basename(process.execPath))
    writeFileSync(
      join(dir, 'config.toml'),
      snippets(resolve('src/cli.ts'), binary).codex.files['config.toml']
    )
    const commandStatus = async () =>
      (await diagnoseClient('codex')).checks.find((c) => c.id === 'command')!.status
    assert.equal(await commandStatus(), 'PASS')
    const readlink = fs.readlinkSync
    t.mock.method(
      fs,
      'readlinkSync',
      new Proxy(readlink, {
        apply(fn, self, args) {
          return args[0] === link ? '//hc-remote.invalid/share' : Reflect.apply(fn, self, args)
        }
      })
    )
    syncBuiltinESMExports()
    assert.equal(await commandStatus(), 'FAIL')
    assert.deepEqual(touched, [])
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (original === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = original
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH doctor checks desktop profiles only after the default root and respects explicit DSH_HOME', async (t) => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'hc-dsh-doctor-')))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA']) env(t, key, home)
  env(t, 'DSH_HOME', '')
  function register(root: string, profile: string, readOnly: boolean) {
    const dir = join(root, 'profiles', profile)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'cordis.patch.yml'),
      snippets(undefined, undefined, readOnly).dsh.files['cordis.patch.yml']
    )
  }
  const status = async (id: string, platform: NodeJS.Platform = 'win32') =>
    (await diagnoseClient('dsh', platform)).checks.find((check) => check.id === id)?.status
  register(join(home, 'dsh-desktop', 'harness'), 'desktop', true)
  assert.equal(await status('registration'), 'PASS')
  assert.equal(await status('readOnly'), 'PASS')
  assert.equal(await status('registration', 'linux'), 'FAIL')
  register(join(home, '.dsh'), 'web', false)
  assert.equal(await status('readOnly'), 'WARN')
  process.env.DSH_HOME = join(home, 'explicit')
  assert.equal(await status('registration'), 'FAIL')
  register(process.env.DSH_HOME, 'headless', true)
  assert.equal(await status('readOnly'), 'PASS')
})
