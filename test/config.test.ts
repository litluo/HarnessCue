import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, openSync, closeSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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
  const dir = mkdtempSync(join(tmpdir(), 'hc-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  function run(...args: string[]) {
    const out = join(dir, 'out'),
      err = join(dir, 'err')
    const fds = [openSync(out, 'w'), openSync(err, 'w')]
    try {
      const child = spawnSync(process.execPath, ['src/cli.ts', ...args], {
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
  assert.deepEqual(Object.keys(config).sort(), ['antigravity', 'claude', 'codex', 'copilot', 'dsh'])
  assert.deepEqual(JSON.parse(config.claude.files['.mcp.json']).mcpServers.harnesscue.args, [
    resolve('src/cli.ts')
  ])
  const readOnly = run('--print-config', 'codex', '--read-only', '--json')
  assert.equal(readOnly.status, 0, readOnly.err)
  const snippet = JSON.parse(readOnly.out).codex.files['config.toml']
  assert.deepEqual(structuredClone(toml(snippet).mcp_servers), {
    harnesscue: { command: process.execPath, args: [resolve('src/cli.ts'), '--read-only'] }
  })
  assert.match(run('--print-config', 'codex', '--read-only').out, /--read-only/)
  const text = run('--print-config').out
  for (const name of Object.keys(config)) assert.ok(text.includes('## ' + name))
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
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      env: { ...process.env, HC_QUOTES: JSON.stringify(cases) },
      windowsHide: true,
      stdio: 'inherit',
      timeout: 10000
    }
  )
  assert.equal(parsed.status, 0, parsed.error?.message)
})
