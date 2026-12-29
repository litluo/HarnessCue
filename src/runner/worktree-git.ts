import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  rmdirSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { containsPath, DomainError, gitEnvironment } from '../adapters/utils.ts'
import { stopTree } from '../adapters/shared.ts'

type Output = { text: string; truncated: boolean }
type Control = { onChunk?: (chunk: Buffer) => void; signal?: AbortSignal; timeoutMs?: number }

export class GitStopped extends DomainError {
  readonly incomplete: boolean
  constructor(reason: string, warning?: string) {
    super(reason + (warning ?? ''))
    this.incomplete = Boolean(warning)
  }
}

function command(cwd: string, args: string[]) {
  // An executable is not a directory and cannot contain a post-checkout hook.
  const flags = [
    '--no-pager',
    '--no-optional-locks',
    '-c',
    'core.hooksPath=' + process.execPath,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.quotePath=false',
    '-c',
    'color.ui=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'maintenance.auto=false',
    '-C',
    cwd,
    ...args
  ]
  const env = { ...gitEnvironment(), GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' }
  return { flags, env, windowsHide: true }
}

function denied(error: unknown) {
  return process.platform === 'win32' && (error as NodeJS.ErrnoException)?.code === 'EPERM'
}

// Only Windows hosts denying pipe creation use a private file. Never trust TEMP/TMP.
function fallback(cwd: string) {
  const root = realpathSync.native(
    join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Temp')
  )
  if (containsPath(cwd, root)) throw new DomainError('Git 输出目录位于工作区内。')
  for (let current = root; ; current = dirname(current)) {
    if (lstatSync(join(current, '.git'), { throwIfNoEntry: false }))
      throw new DomainError('Git 输出目录位于仓库内。')
    if (dirname(current) === current) break
  }
  const dir = mkdtempSync(join(root, 'hc-git-'))
  const path = join(dir, 'out')
  const fd = openSync(path, 'wx+', 0o600)
  return {
    fd,
    read(limit: number, onChunk?: Control['onChunk']) {
      const size = fstatSync(fd).size
      const length = Math.min(size, limit)
      const buffer = Buffer.alloc(onChunk ? Math.min(length, 65536) : length)
      for (let offset = 0; offset < length; ) {
        const start = onChunk ? 0 : offset
        const n = readSync(fd, buffer, start, Math.min(buffer.length, length - offset), offset)
        if (!n) throw new DomainError('Git 输出不完整。')
        onChunk?.(buffer.subarray(0, n))
        offset += n
      }
      return { text: onChunk ? '' : buffer.toString('utf8'), truncated: size > limit }
    },
    close() {
      closeSync(fd)
      unlinkSync(path)
      rmdirSync(dir)
    }
  }
}

export function revParse(cwd: string, ...args: string[]) {
  const { flags, ...options } = command(cwd, ['rev-parse', ...args])
  const run = (out: number | 'pipe') =>
    spawnSync('git', flags, {
      ...options,
      stdio: ['ignore', out, 'ignore'],
      timeout: 5000,
      maxBuffer: 65536,
      killSignal: 'SIGKILL'
    })
  let result = run('pipe')
  const file = denied(result.error) ? fallback(cwd) : undefined
  try {
    if (file) result = run(file.fd)
    if (result.status !== 0 || result.error)
      throw new DomainError(
        args.some((arg) => arg === 'HEAD' || arg.endsWith('^{commit}'))
          ? '工作树隔离需要已有提交的有效 HEAD。'
          : '无法确认 Git 仓库，请检查 cwd 和 Git 安装。'
      )
    const output = file
      ? file.read(65536)
      : { text: result.stdout.toString('utf8'), truncated: false }
    if (output.truncated) throw new DomainError('Git 路径过长。')
    return output.text.replace(/\r?\n$/, '')
  } finally {
    file?.close()
  }
}

export async function git(
  cwd: string,
  args: string[],
  limit = 65536,
  { signal, onChunk, timeoutMs = 30000 }: Control = {}
): Promise<Output> {
  signal?.throwIfAborted()
  const { flags, ...options } = command(cwd, args)
  const run = (out: number | 'pipe') =>
    spawn('git', flags, {
      ...options,
      stdio: ['ignore', out, 'ignore'],
      detached: process.platform !== 'win32'
    })
  let file: ReturnType<typeof fallback> | undefined
  let child: ChildProcess
  try {
    try {
      child = run('pipe')
    } catch (error) {
      if (!denied(error)) throw error
      file = fallback(cwd)
      child = run(file.fd)
    }
    const chunks: Buffer[] = []
    let bytes = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      if (bytes < limit) {
        const part = chunk.subarray(0, limit - bytes)
        if (onChunk) onChunk(part)
        else chunks.push(part)
      }
      bytes += chunk.length
    })
    await new Promise<void>((resolve, reject) => {
      let stopping = false
      function clear() {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      }
      function stop(reason: string) {
        if (stopping) return
        stopping = true
        clear()
        child.stdout?.destroy()
        void stopTree(child).then(
          (warning) => {
            if (warning) child.unref()
            reject(new GitStopped(reason, warning))
          },
          () => reject(new GitStopped(reason, '无法确认 Git 进程树退出。'))
        )
      }
      const abort = () => stop('Git 操作已取消。')
      const timer = setTimeout(() => stop('Git 操作超时。'), timeoutMs)
      child.stdout?.once('error', () => stop('Git 输出读取失败。'))
      child.once('error', (error) => {
        if (!stopping) {
          clear()
          reject(error)
        }
      })
      child.once('close', (code) => {
        if (stopping) return
        clear()
        if (code === 0) resolve()
        else reject(new DomainError('Git ' + args.slice(0, 2).join(' ') + ' 失败。'))
      })
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
    return file
      ? file.read(limit, onChunk)
      : { text: Buffer.concat(chunks).toString('utf8'), truncated: bytes > limit }
  } finally {
    try {
      file?.close()
    } catch {
      console.error('Git 隔离输出文件清理失败。')
    }
  }
}
