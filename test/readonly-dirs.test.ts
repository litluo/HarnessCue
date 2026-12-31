import assert from 'node:assert/strict'
import { readFileSync, readdirSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { harnessAdapter } from '../src/adapters/registry.ts'
import { availableTools, valid } from '../src/mcp/schema.ts'
import { Runner } from '../src/runner/index.ts'
import { setup } from './helpers.ts'
import { absoluteEntry, executableCommand } from '../src/adapters/shared.ts'
import { codexPlatformPolicy } from '../src/adapters/codex-platform-policy.ts'
import { env, fixture, isolatedRef } from './worktree-fixture.ts'

const opts = { model: null, effort: null, ephemeral: true }
test('reference directories are bounded in both MCP modes', () => {
  for (const ro of [true, false])
    for (const tool of availableTools(true, ro)) {
      if (tool.name === 'harness_app_snapshot') {
        assert.ok(valid(tool.inputSchema, { include_all_harnesses: true }))
        assert.ok(!valid(tool.inputSchema, { include_all_harnesses: 1 }))
      }
      if (!['harness_ask', 'harness_start', 'harness_run'].includes(tool.name)) continue
      assert.match(tool.description, /read_only_dirs/)
      const check = (read_only_dirs: unknown) =>
        valid(tool.inputSchema, { harness: 'codex', prompt: 'ok', cwd: '.', read_only_dirs })
      assert.ok(check(Array(16).fill('.')))
      for (const dirs of [[], [null], [' '], ['a'.repeat(4097)], Array(17).fill('.'), '.'])
        assert.ok(!check(dirs))
    }
})
test('native permissions grant no external write roots', () => {
  const readOnlyDirs = ['/tmp/ref', 'C:\\foo\\bar\\']
  for (const id of ['codex', 'dsh', 'tokenworks'] as const) {
    const a = harnessAdapter(id)
    for (const build of [a.buildWorkspaceReadCall, a.buildWriteCall])
      assert.ok(!build({ ...opts, readOnlyDirs }).flags.includes('--add-dir'))
  }
  const claude = harnessAdapter('claude')
  const read = claude.buildWorkspaceReadCall({ ...opts, readOnlyDirs }).flags
  for (const flag of ['--safe-mode', 'Read,Glob,Grep', 'plan', ...readOnlyDirs])
    assert.ok(read.includes(flag))
  assert.equal(read.filter((f) => f === '--add-dir').length, 2)
  assert.throws(() => claude.buildWriteCall({ ...opts, readOnlyDirs }), /操作系统级/)
  assert.ok(!claude.buildWriteCall(opts).flags.includes('--add-dir'))
})
test('Runner normalizes references, guards scope and isolates native session bindings', async (t) => {
  const { root, cwd } = setup(t)
  const one = join(root, 'one'),
    two = join(root, 'two'),
    inside = join(cwd, 'inside')
  for (const dir of [one, two, inside]) mkdirSync(dir)
  const r = new Runner()
  const base = { harness: 'claude' as const, cwd, prompt: 'original', read_only_dirs: [one] }
  try {
    for (const harness of ['antigravity', 'copilot'] as const)
      assert.throws(() => r.start({ ...base, harness, allow_fallback: true }), /read_only_dirs/)
    assert.throws(() => r.start({ ...base, mode: 'text' }), /text/)
    for (const read_only_dirs of [[], [join(root, 'absent')], Array(17).fill(one)])
      assert.throws(() => r.start({ ...base, read_only_dirs }))
    for (const dir of [root, cwd, inside])
      assert.throws(
        () => r.start({ ...base, harness: 'codex', mode: 'write', read_only_dirs: [dir] }),
        /重叠/
      )
    const run = (dirs: string[]) =>
      r.start({
        ...base,
        session_key: 'refs',
        effort: 'low',
        model: 'claude-sonnet-4-6',
        read_only_dirs: dirs
      }).done
    const first = await run([two, cwd, one, join(one, '.')])
    assert.equal(first.status, 'succeeded', first.error)
    assert.deepEqual(
      first.read_only_dirs,
      [one, two].map((p) => realpathSync.native(p))
    )
    assert.equal(first.prompt, 'original')
    const { prompt, args } = JSON.parse(first.reply!)
    assert.match(prompt, /严禁修改、创建或删除/)
    assert.ok(prompt.includes(one) && prompt.includes(two) && prompt.endsWith('original'))
    assert.equal(args.filter((f: string) => f === '--add-dir').length, 2)
    assert.ok((await run([one, two])).resumed)
    assert.equal((await run([two])).resumed, false)
    const self = await run([cwd])
    assert.equal(self.read_only_dirs, undefined)
    assert.equal(self.resumed, false)
    assert.throws(() => r.start({ ...base, mode: 'write' }), /操作系统级/)
    env(t, 'CLAUDE_CONFIG_DIR', one)
    const scan = t.mock.fn(r['scans'].get('claude')!)
    const original = r['scans'].get('claude')!
    r['scans'].set('claude', scan)
    const denied = await r.start(base).done
    r['scans'].set('claude', original)
    assert.equal(scan.mock.callCount(), 0)
    assert.match(denied.error!, /CLAUDE_CONFIG_DIR/)
  } finally {
    await r.close()
  }
})
test('worktree excludes its repository and permits a separate reference', async (t) => {
  const { input, repo, root, run, source } = await fixture(t)
  const ref = isolatedRef(t, root)
  writeFileSync(join(ref, 'verify'), 'unchanged')
  const home = join(root, 'codex')
  mkdirSync(home)
  for (const [key, value] of Object.entries({
    CODEX_HOME: home,
    HARNESSCUE_ENTRY_CODEX: process.env.HARNESSCUE_ENTRY_CLAUDE!,
    FIXTURE_CODEX: '1',
    FIXTURE_VERSION: 'codex-cli 1.2.3'
  }))
    env(t, key, value)
  t.mock.method(codexPlatformPolicy, 'read', async () => ({ systemDirectory: root }))
  writeFileSync(
    join(home, 'models_cache.json'),
    JSON.stringify({ models: [{ slug: 'alpha', visibility: 'list' }] })
  )
  const write = { ...input, harness: 'codex' as const, read_only_dirs: [ref] }
  const r = new Runner()
  try {
    const sibling = join(repo, 'sibling')
    mkdirSync(sibling)
    for (const dir of [sibling, repo, root])
      assert.throws(() => r.start({ ...write, read_only_dirs: [dir] }), /重叠/)
    const linked = join(root, 'linked')
    await run('worktree', 'add', '--detach', linked, 'HEAD')
    assert.throws(
      () => r.start({ ...write, cwd: linked, read_only_dirs: [join(repo, '.git')] }),
      /公共管理目录/
    )
    const before = await run('status', '--porcelain')
    const task = await r.start(write).done
    assert.equal(task.status, 'succeeded', task.error)
    assert.deepEqual(task.read_only_dirs, [ref])
    assert.ok(task.worktree!.changed_files_total >= 3)
    assert.equal(
      readFileSync(
        join(task.worktree!.worktree_path, '子目录 with spaces', 'tracked file.txt'),
        'utf8'
      ),
      'worktree-change\n'
    )
    assert.equal(readFileSync(source, 'utf8'), 'unstaged\n')
    assert.equal(await run('status', '--porcelain'), before)
    assert.deepEqual(readdirSync(ref), ['verify'])
    assert.equal(readFileSync(join(ref, 'verify'), 'utf8'), 'unchanged')
  } finally {
    await r.close()
  }
})
test('references fence Codex home and scratch, DSH storage and dotenv', async (t) => {
  const { cwd, root } = setup(t)
  const ref = join(root, 'ref'),
    tempDir = join(root, 'scratch')
  mkdirSync(ref)
  mkdirSync(tempDir)
  const input = { ...opts, mode: 'read' as const, workspace: cwd, tempDir, readOnlyDirs: [ref] }
  env(t, 'CODEX_HOME', ref)
  await assert.rejects(harnessAdapter('codex').prepareCall!(input), /CODEX_HOME/)
  await assert.rejects(harnessAdapter('codex').prepareCall!({ ...input, tempDir: ref }), /临时/)
  env(t, 'DSH_HOME', ref)
  await assert.rejects(harnessAdapter('dsh').prepareCall!(input), /DSH_HOME/)
  process.env.DSH_HOME = join(root, 'home')
  env(t, 'TOKENWORKS_HOME', ref)
  await assert.rejects(harnessAdapter('tokenworks').prepareCall!(input), /只读/)
  writeFileSync(join(ref, '.env'), 'GIT_DIR=bad')
  await assert.rejects(harnessAdapter('dsh').prepareCall!(input), /环境文件/)
})

test('reference schemas gate explicit and inferred mode by harness', () => {
  for (const ro of [true, false])
    for (const tool of availableTools(true, ro)) {
      if (!['harness_start', 'harness_ask', 'harness_run'].includes(tool.name)) continue
      for (const harness of [
        'codex',
        'dsh',
        'tokenworks',
        'qodercn',
        'claude',
        'copilot',
        'antigravity'
      ]) {
        const check = (args: object) =>
          valid(tool.inputSchema, { harness, prompt: 'ok', read_only_dirs: ['ref'], ...args })
        const write = ['codex', 'dsh', 'tokenworks'].includes(harness)
        const read = write || harness === 'claude' || harness === 'qodercn'
        assert.ok(!check({}))
        assert.ok(!check({ mode: 'text', cwd: '.' }))
        assert.equal(check({ cwd: '.' }), tool.name === 'harness_run' ? write : read)
        if (tool.name !== 'harness_run')
          assert.equal(check({ mode: 'read', allow_fallback: true }), read)
        if (tool.name === 'harness_start')
          assert.equal(check({ mode: 'write', cwd: '.', isolation: 'worktree' }), !ro && write)
      }
    }
})
test('batch command limit includes quoting and executable', () => {
  for (const extension of ['.cmd', '.bat']) {
    const path = 'C:\\entry' + extension
    const build = (arg: string) => executableCommand(path, ['--add-dir', arg], 'win32', {})
    const length = 8000 - build('').args.at(-1)!.length
    assert.equal(build('x'.repeat(length)).args.at(-1)!.length, 8000)
    assert.throws(() => build('x'.repeat(length + 1)), /Windows 批处理限制/)
  }
})
test('write reference policy rejects writable roots and implicit temp directories', async (t) => {
  const { root, cwd } = setup(t)
  const ref = isolatedRef(t, root)
  const home = join(root, 'home')
  mkdirSync(home)
  env(t, 'CODEX_HOME', home)
  env(t, 'DSH_HOME', join(root, 'dsh'))
  t.mock.method(codexPlatformPolicy, 'read', async () => ({ systemDirectory: root }))
  const options = {
    ...opts,
    mode: 'write' as const,
    readOnlyDirs: [ref],
    workspace: cwd,
    tempDir: join(root, 'scratch')
  }
  const codex = harnessAdapter('codex')
  for (const path of ['\\refs', '/refs', 'C:refs'])
    assert.equal(absoluteEntry(path, 'win32'), false)
  const rootRelative =
    process.platform === 'win32' ? [cwd.slice(2), cwd.slice(2).replaceAll('\\', '/')] : []
  for (const path of [ref, 'relative', 42, ...rootRelative]) {
    writeFileSync(
      join(home, 'config.toml'),
      '[sandbox_workspace_write]\nwritable_roots = [' + JSON.stringify(path) + ']'
    )
    await assert.rejects(codex.prepareCall!(options), /writable_roots/)
  }
  writeFileSync(join(home, 'config.toml'), '')
  const nested = join(ref, 'tmp')
  mkdirSync(nested)
  const tw = join(root, 'tw')
  mkdirSync(tw)
  env(t, 'TOKENWORKS_HOME', tw)
  for (const id of ['dsh', 'codex', 'tokenworks'] as const) {
    await assert.rejects(
      harnessAdapter(id).prepareCall!({ ...options, model: 'alpha', childEnv: { TMPDIR: nested } }),
      /可写临时/
    )
    if (id === 'tokenworks') continue
    const adapter = harnessAdapter(id)
    await assert.rejects(
      adapter.prepareCall!({ ...options, readOnlyDirs: [process.env.TEMP!] }),
      /可写临时/
    )
    await assert.rejects(
      adapter.prepareCall!({ ...options, childEnv: { TMPDIR: ref } }),
      /可写临时/
    )
  }
})
test('SQLite stores redacted reference directories without mutating execution paths', async (t) => {
  const { root, cwd } = setup(t)
  const ref = join(root, 'token=MOCKSECRET')
  mkdirSync(ref)
  const r = new Runner()
  try {
    const task = await r.start({
      harness: 'claude',
      prompt: 'original',
      cwd,
      read_only_dirs: [ref]
    }).done
    assert.equal(task.status, 'succeeded', task.error)
    assert.ok(readFileSync(join(root, 'invocations'), 'utf8').includes(ref))
    const row = r.db['db'].prepare('SELECT snapshot FROM tasks WHERE id=?').get(task.task_id)!
    assert.match(JSON.parse(String(row.snapshot)).read_only_dirs[0], /REDACTED/)
  } finally {
    await r.close()
  }
})
