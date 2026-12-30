import assert from 'node:assert/strict'
import cp from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { parse } from 'yaml'
import { dsh } from '../src/adapters/dsh.ts'
import { tokenworks } from '../src/adapters/tokenworks.ts'
import { entryPreferences, scanHarnesses } from '../src/harnesses/index.ts'
import { execute } from '../src/runner/execute.ts'
import type { Task } from '../src/contracts/tools.ts'
import { setup } from './helpers.ts'
import { env } from './worktree-fixture.ts'

function desktop(t: TestContext) {
  const { root, cwd } = setup(t)
  const local = process.platform === 'win32' ? root : 'X:\\Test User'
  const candidate = win32.join(local, 'Programs', 'DSH Desktop', 'DSH Desktop.exe')
  const install = join(root, 'Programs', 'DSH Desktop')
  const exe = join(install, 'DSH Desktop.exe')
  const archive = join(install, 'resources', 'app.asar')
  const entry = join(archive, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const appdata = join(root, 'Roaming Profile')
  const home = join(appdata, 'dsh-desktop', 'harness')
  const config = join(home, 'profiles', 'desktop', 'cordis.patch.yml')
  fs.mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true })
  fs.writeFileSync(
    config,
    '- id: agent-default-model\n  config: {provider: local, model: desktop-model}\n'
  )
  fs.mkdirSync(join(root, 'Programs', 'DSH Desktop', 'resources'), { recursive: true })
  fs.writeFileSync(exe, 'fixture')
  fs.writeFileSync(archive, 'fixture')
  env(t, 'APPDATA', appdata)
  env(t, 'DSH_HOME', '')
  const stat = fs.lstatSync
  const paths: string[] = []
  const mock = t.mock.method(
    fs,
    'lstatSync',
    new Proxy(stat, {
      apply(fn, self, args) {
        const path = String(args[0])
        paths.push(path)
        return Reflect.apply(fn, self, args)
      }
    })
  )
  syncBuiltinESMExports()
  t.after(() => {
    mock.mock.restore()
    syncBuiltinESMExports()
  })
  const scan = (manual = false) =>
    scanHarnesses(manual ? entryPreferences({ HARNESSCUE_ENTRY_DSH: candidate }) : {}, {
      id: 'dsh',
      platform: 'win32',
      env: { LOCALAPPDATA: local, APPDATA: appdata, PATH: '' },
      file: async (path) => (path === candidate ? { realPath: exe, executable: true } : null),
      run: async (path, flags, _timeout, _signal, overrides) => {
        assert.equal(path, exe)
        assert.equal(flags[0], entry)
        assert.equal(overrides?.ELECTRON_RUN_AS_NODE, '1')
        assert.equal(overrides?.DSH_HOME, home)
        return flags[1] === '--version'
          ? '0.2.2-rc.5'
          : flags[1] === '--help'
            ? 'DeepSeek Harness'
            : ''
      }
    })
  return { root, cwd, home, config, exe, archive, entry, paths, scan }
}

test('DSH Desktop verifies both automatic and custom entries using the ASAR CLI only', async (t) => {
  const { root, home, exe, entry, archive, paths, scan } = desktop(t)
  for (const manual of [false, true]) {
    const [item] = await scan(manual)
    assert.equal(item.status, 'ready', item.preferenceError ?? '')
    assert.equal(item.path, exe)
    assert.equal(item.version, '0.2.2-rc.5')
    assert.equal(item.source, 'desktop-bundled')
    assert.equal(item.configuredModel, 'desktop-model')
    assert.ok(item.models.includes('deepseek-flash') && item.models.includes('desktop-model'))
  }
  assert.ok(
    paths.includes(archive) &&
      !paths.some((path) => path.startsWith(archive + (process.platform === 'win32' ? '\\' : '/')))
  )
  assert.equal(dsh.resolveLaunch!(exe, 'win32')?.prefixFlags[0], entry)
  assert.equal(dsh.resolveLaunch!('dsh.cmd', 'win32'), null)
  assert.equal(dsh.resolveLaunch!('dsh.exe', 'win32'), null)
  assert.equal(dsh.resolveLaunch!(exe, 'darwin'), null)
  assert.ok(!tokenworks.resolveLaunch)
  if (process.platform === 'win32') {
    assert.ok(dsh.protectedTempRoots!().includes(home))
    assert.ok(tokenworks.protectedTempRoots!().includes(home))
  }
  assert.equal(
    dsh.resolveLaunch!(exe, 'win32', { APPDATA: root })?.env?.DSH_HOME,
    join(homedir(), '.dsh')
  )
  assert.equal(dsh.resolveLaunch!(exe, 'win32', { DSH_HOME: root })?.env?.DSH_HOME, root)
  const override = join(root, 'manual')
  fs.mkdirSync(join(override, 'profiles', 'desktop'), { recursive: true })
  fs.writeFileSync(
    join(override, 'profiles', 'desktop', 'cordis.patch.yml'),
    '- id: agent-default-model\n  config: {model: deepseek-flash}\n'
  )
  process.env.DSH_HOME = override
  const launch = dsh.resolveLaunch!(exe, 'win32')
  for (const selected of [launch, null]) {
    const catalog = await dsh.probeCatalog(
      async () => '',
      undefined,
      undefined,
      undefined,
      selected
    )
    assert.equal(catalog.configuredModel, 'deepseek-flash')
    assert.ok(!catalog.models.includes('desktop-model'))
  }
  fs.unlinkSync(archive)
  assert.equal((await scan())[0].status, 'unverified')
})

test('DSH Desktop launches without a shell and keeps isolated execution separate from its profile', async (t) => {
  const { root, cwd, home, config, exe, entry, scan } = desktop(t)
  const [catalog] = await scan()
  const previous = process.env.ELECTRON_RUN_AS_NODE
  const resolve = dsh.resolveLaunch!
  if (process.platform !== 'win32') {
    dsh.resolveLaunch = (path) => resolve(path, 'win32')
    t.after(() => {
      dsh.resolveLaunch = resolve
    })
  }
  let flags: string[] = [],
    childEnv: NodeJS.ProcessEnv = {},
    overlay = ''
  const spawn = t.mock.method(
    cp,
    'spawn',
    (command: string, args: string[], options: cp.SpawnOptions) => {
      assert.equal(command, exe)
      assert.ok(!options.shell)
      flags = args
      childEnv = options.env!
      overlay = fs.readFileSync(args[args.indexOf('--patch') + 1], 'utf8')
      const child = Object.assign(new EventEmitter(), {
        exitCode: null,
        signalCode: null,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough()
      })
      child.stdin.on('finish', () => {
        child.stdout.write('{"type":"final","reason":{"kind":"completed"},"text":"ok"}\n')
        child.emit('close', 0)
      })
      return child
    }
  )
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
  })
  const original = fs.readFileSync(config)
  for (const ephemeral of [true, false]) {
    const task: Task = {
      harness: 'dsh',
      task_id: 'test',
      cwd,
      mode: 'read',
      effective_mode: 'read',
      status: 'running',
      duration_ms: 0,
      created_at: 1
    }
    await execute(
      task,
      { harness: 'dsh', prompt: 'hello', ephemeral },
      catalog,
      {},
      new AbortController().signal,
      () => {}
    )
    assert.equal(task.reply, 'ok')
    assert.deepEqual(flags.slice(0, 3), [entry, '--profile', 'headless'])
    assert.ok(flags.includes('--json') && flags.includes('read-only'))
    assert.equal(childEnv.ELECTRON_RUN_AS_NODE, '1')
    assert.notEqual(childEnv.DSH_HOME, home)
    assert.ok(!fs.existsSync(childEnv.DSH_HOME!))
    const rows = parse(overlay)
    const row = (id: string) => rows.find((r: { id: string }) => r.id === id)
    assert.equal(row('credentials').config.dshHome, home.replaceAll('\\', '/'))
    assert.equal(
      row('session-persistence-jsonl').config.root === join(home, 'sessions').replaceAll('\\', '/'),
      !ephemeral
    )
    assert.equal(row('tool-bash').disabled, true)
    assert.equal(row('agent-default-model').config.model, 'desktop-model')
    assert.deepEqual(fs.readFileSync(config), original)
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, previous)
  }
  const launch = resolve(exe, 'win32')
  await assert.rejects(
    dsh.prepareCall!({
      launch,
      workspace: home,
      tempDir: fs.mkdtempSync(join(root, 'tmp-')),
      ephemeral: true,
      mode: 'read',
      model: null,
      effort: null
    }),
    /工作区内/
  )
})

const linkDir = (target: string, link: string) =>
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
test('DSH rejects both nesting directions, equal roots and redirected data before reading a profile', async (t) => {
  const { root, home, cwd } = desktop(t)
  const tw = join(root, 'tokenworks')
  fs.mkdirSync(tw)
  env(t, 'TOKENWORKS_HOME', tw)
  const check = async () => {
    await assert.rejects(
      dsh.probeCatalog(async () => ''),
      /TokenWorks.*重叠/
    )
    for (const mode of ['read', 'write'] as const) {
      await assert.rejects(
        dsh.prepareCall!({
          mode,
          workspace: cwd,
          tempDir: fs.mkdtempSync(join(root, 'tmp-')),
          model: null,
          effort: null,
          ephemeral: false
        }),
        /TokenWorks.*重叠/
      )
    }
  }
  for (const path of [tw, root, join(tw, 'child')]) {
    process.env.DSH_HOME = path
    await check()
  }
  const alias = join(root, 'alias')
  linkDir(tw, alias)
  process.env.DSH_HOME = alias
  await check()
  process.env.DSH_HOME = home
  for (const name of ['sessions', 'storages', 'attachments', 'attachment']) {
    const link = join(home, name)
    linkDir(tw, link)
    await check()
    fs.unlinkSync(link)
  }
  await assert.rejects(
    dsh.prepareCall!({
      mode: 'read',
      workspace: cwd,
      tempDir: tw,
      model: null,
      effort: null,
      ephemeral: true
    }),
    /临时目录.*TokenWorks/
  )
  assert.deepEqual(fs.readdirSync(tw), [])
})

test('DSH Desktop checks the canonical data root and redirected desktop installation', (t) => {
  const { root, home, exe } = desktop(t)
  const native = join(root, 'Roaming Profile', 'tokenworks-desktop-harness')
  fs.mkdirSync(native)
  fs.renameSync(home, home + '-old')
  linkDir(native, home)
  assert.throws(() => dsh.resolveLaunch!(exe, 'win32'), /TokenWorks.*重叠/)
})

test('canonical Electron alias never runs a bare probe with missing or escaped ASAR', async (t) => {
  const { root, exe, archive } = desktop(t)
  let probes = 0
  const alias = win32.join(process.platform === 'win32' ? root : 'X:/Test User', 'dsh.exe')
  const scan = async () => {
    const [entry] = await scanHarnesses(
      { dsh: { mode: 'custom', customPath: alias } },
      {
        id: 'dsh',
        platform: 'win32',
        file: async (path) => (path === alias ? { realPath: exe, executable: true } : null),
        run: async () => {
          probes++
          return 'dsh 1.2.3'
        }
      }
    )
    assert.equal(entry.status, 'unverified')
    assert.match(entry.preferenceError ?? '', /app\.asar/)
    assert.equal(probes, 0)
  }
  fs.unlinkSync(archive)
  await scan()
  const outside = join(root, 'other')
  fs.mkdirSync(outside)
  fs.writeFileSync(join(outside, 'app.asar'), 'outside')
  if (process.platform !== 'win32') {
    const realAlias = join(root, 'dsh.exe')
    fs.symlinkSync(exe, realAlias)
    assert.throws(() => dsh.resolveLaunch!(realAlias, 'win32'), /app\.asar/)
    fs.symlinkSync(join(outside, 'app.asar'), archive)
    await scan()
    fs.unlinkSync(archive)
  }
  fs.rmdirSync(join(root, 'Programs', 'DSH Desktop', 'resources'))
  linkDir(outside, join(root, 'Programs', 'DSH Desktop', 'resources'))
  await scan()
  assert.throws(() => dsh.resolveLaunch!(exe, 'win32'), /app\.asar/)
})

test('DSH rejects overlapping CLI home and linked Electron probe cwd before spawning', async (t) => {
  const { root, exe, home } = desktop(t)
  const tw = join(root, 'tw')
  fs.mkdirSync(tw)
  env(t, 'TOKENWORKS_HOME', tw)
  let probes = 0
  const scan = async (electron: boolean) => {
    const path = win32.join(process.platform === 'win32' ? root : 'X:/Test User', 'dsh.exe')
    const [item] = await scanHarnesses(
      { dsh: { mode: 'custom', customPath: path } },
      {
        id: 'dsh',
        platform: 'win32',
        file: async () => ({ realPath: electron ? exe : path, executable: true }),
        run: async (_, flags) => {
          probes++
          return flags.includes('--version') ? '0.2.2-rc.5' : 'DeepSeek Harness'
        }
      }
    )
    assert.equal(probes, 0)
    assert.equal(item.status, 'unverified')
    assert.match(item.preferenceError ?? '', /TokenWorks/)
  }
  process.env.DSH_HOME = tw
  await scan(false)
  process.env.DSH_HOME = home
  const alias = join(root, 'redirected-temp')
  linkDir(tw, alias)
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) env(t, key, alias)
  await scan(true)
})

test('broken DSH sessions junction cannot abort other candidates or a full scan', async (t) => {
  const { root, home } = desktop(t)
  process.env.DSH_HOME = home
  const target = join(root, 'removed')
  fs.mkdirSync(target)
  linkDir(target, join(home, 'sessions'))
  fs.rmdirSync(target)
  await assert.rejects(
    dsh.probeCatalog(async () => ''),
    /无法解析 DSH/
  )
  const dshPath = join(root, 'dsh'),
    claudePath = join(root, 'claude')
  let probes = 0
  const entries = await scanHarnesses(
    {
      dsh: { mode: 'custom', customPath: dshPath },
      claude: { mode: 'custom', customPath: claudePath }
    },
    {
      file: async (path) =>
        [dshPath, claudePath].includes(path) ? { realPath: path, executable: true } : null,
      run: async (path, flags) => {
        if (path === dshPath) {
          probes++
          return 'dsh 1.2.3'
        }
        return path === claudePath && flags.includes('--version') ? 'Claude Code 1.2.3' : ''
      }
    }
  )
  assert.equal(probes, 0)
  const item = entries.find((h) => h.id === 'dsh')
  assert.equal(item?.status, 'unverified')
  assert.match(item?.preferenceError ?? '', /无法解析 DSH/)
  assert.equal(entries.find((h) => h.id === 'claude')?.status, 'ready')
  assert.ok(entries.some((h) => h.id === 'codex'))
})
