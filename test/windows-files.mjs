// Only used by the fake CLI on Windows hosts where libuv cannot create named pipes.
// Redirect fixture stdio to private temporary files. Preserve the actual process and exit code.
import { fileURLToPath } from 'node:url'
import cp from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough, Writable } from 'node:stream'
import {
  appendFileSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  rmSync
} from 'node:fs'
import { join } from 'node:path'
const spawn = cp.spawn
if (process.platform === 'win32') {
  cp.spawn = function (command, args, options) {
    const retryFixture =
      options?.env?.FIXTURE_ROOT &&
      args?.at(-1)?.startsWith('""' + join(options.env.FIXTURE_ROOT, 'qoder-retry.cmd') + '" ')
    const worker =
      command === process.execPath &&
      options?.env?.FIXTURE_QODER === args?.[0] &&
      typeof args?.[0] === 'string'
    try {
      return spawn(command, args, options)
    } catch (e) {
      if (e.code !== 'EPERM' || (!worker && !retryFixture && !args.at(-1)?.includes('fixture.cmd')))
        throw e
    }
    const dir = mkdtempSync(join(process.env.FIXTURE_ROOT, 'io-'))
    const files = ['in', 'out', 'err'].map((name) => join(dir, name))
    writeFileSync(files[0], '')
    const stdio = files.map((path, i) => openSync(path, i ? 'w' : 'r'))
    // Run the fixture directly so child.kill() also works when taskkill /T is unavailable.
    const fixture = worker
      ? args[0]
      : retryFixture
        ? join(options.env.FIXTURE_ROOT, 'runtime-retry.mjs')
        : fileURLToPath(new URL('./fixture.mjs', import.meta.url))
    const flags = worker
      ? args.slice(1)
      : Array.from(
          args
            .at(-1)
            .slice(1, -1)
            .matchAll(/"([^"]*)"/g),
          (m) => m[1]
        ).slice(1)
    const rpc = flags.includes('app-server') && options.env.FIXTURE_CODEX
    const env =
      rpc || options.env.FIXTURE_TW ? { ...options.env, FIXTURE_INPUT: files[0] } : options.env
    const child = spawn(process.execPath, [fixture, ...flags], {
      ...options,
      env,
      windowsVerbatimArguments: false,
      stdio
    })
    stdio.forEach((fd) => closeSync(fd))
    child.stdin = new Writable({
      write(data, encoding, done) {
        try {
          appendFileSync(files[0], data)
          done()
        } catch (error) {
          done(error)
        }
      },
      final(done) {
        if (rpc)
          try {
            appendFileSync(files[0], 'EOF\n')
          } catch {}
        done()
      }
    })
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    const offsets = [0, 0, 0]
    function pump() {
      for (const i of [1, 2]) {
        const stream = i === 1 ? child.stdout : child.stderr
        if (stream.destroyed) continue
        const data = readFileSync(files[i])
        if (data.length > offsets[i]) stream.write(data.subarray(offsets[i]))
        offsets[i] = data.length
      }
    }
    const timer =
      rpc || options.env.FIXTURE_TW || options.env.FIXTURE_STREAM
        ? setInterval(pump, 15)
        : undefined
    child.prependOnceListener('close', () => {
      clearInterval(timer)
      pump()
      child.stdout.end()
      child.stderr.end()
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    })
    return child
  }
  syncBuiltinESMExports()
}
