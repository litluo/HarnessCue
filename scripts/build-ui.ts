import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '../src/ui')
const read = (name: string) => readFileSync(join(root, name), 'utf8').replaceAll('\r\n', '\n')
const hash = (text: string) => createHash('sha256').update(text).digest('base64')
const temp = mkdtempSync(join(tmpdir(), 'hc-ui-'))
try {
  // The native CLI can inherit existing descriptors even on hosts denying new named pipes.
  const require = createRequire(import.meta.url)
  const binary =
    process.platform === 'win32'
      ? createRequire(require.resolve('esbuild')).resolve(
          '@esbuild/win32-' + process.arch + '/esbuild.exe'
        )
      : require.resolve('esbuild/bin/esbuild')
  const out = join(temp, 'monitor.js')
  const run = spawnSync(
    binary,
    [
      'monitor.ts',
      '--platform=browser',
      '--target=es2022',
      '--bundle',
      '--format=iife',
      '--minify',
      '--charset=utf8',
      '--legal-comments=inline',
      '--outfile=' + out
    ],
    { cwd: root, stdio: 'inherit', windowsHide: true }
  )
  if (run.status !== 0) throw run.error ?? new Error('esbuild failed')
  const script = readFileSync(out, 'utf8')
    .replaceAll('\r\n', '\n')
    .replace(/<\/script/gi, '<\\/script')
  const css = read('styles.css').replace(/<\/style/gi, '<\\/style')
  const html = read('template.html')
    .replace('SCRIPT_HASH', hash(script))
    .replace('STYLE_HASH', hash(css))
    .replace('/* STYLES */', () => css)
    .replace('/* SCRIPT */', () => script)
  const target = join(root, 'monitor.generated.html')
  if (process.argv.includes('--check')) {
    let existing: Buffer | undefined
    try {
      existing = readFileSync(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (existing?.equals(Buffer.from(html))) console.log('monitor.generated.html OK')
    else {
      console.error(
        'monitor.generated.html ' +
          (existing ? '与源码不一致' : '缺失') +
          '，请运行 pnpm build:ui 重新生成。'
      )
      process.exitCode = 1
    }
  } else {
    writeFileSync(target, html)
    console.log('monitor.generated.html', Buffer.byteLength(html), 'bytes')
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
