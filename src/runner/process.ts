import { flushActivity } from '../adapters/activity.ts'
import { spawn } from 'node:child_process'
import { streamMask, createPrivateKeyMasker, type ActivityInput } from '../adapters/redaction.ts'
import { executableCommand, stopTree } from '../adapters/shared.ts'
import { DomainError } from '../adapters/utils.ts'
import type { HarnessAdapter, PreparedCall, InvocationResult } from '../adapters/types.ts'
type Emit = (event: ActivityInput) => void
function activityLines(
  adapter: HarnessAdapter,
  stream: 'stdout' | 'stderr',
  emit: Emit,
  onLine?: (line: string) => void
) {
  const structured = stream === 'stdout' && adapter.streamJson
  // Plain output is already subject to the invocation's 1 MiB limit. Scan the
  // whole line before truncating its display, even if a key marker is far in.
  const limit = structured ? 64 * 1024 : 1024 * 1024
  const recent = new Set<string>()
  let chunks: Buffer[] = [],
    bytes = 0,
    overflow = false
  const structuredMasker = structured ? createPrivateKeyMasker() : undefined
  const maskKeyLine = streamMask()
  function add(part: Buffer) {
    if (overflow || !part.length) return
    if (bytes + part.length > limit) {
      if (!structured) {
        const available = limit - bytes
        if (available > 0) chunks.push(part.subarray(0, available))
      }
      overflow = true
      return
    }
    chunks.push(part)
    bytes += part.length
  }
  function send(terminated: boolean) {
    if (overflow && structured) {
      structuredMasker?.taint()
    } else {
      const line = Buffer.concat(chunks).toString('utf8')
      if (terminated) onLine?.(line)
      const log = !structured && adapter.logPrefix ? line.replace(adapter.logPrefix, '[$1] ') : line
      const lines = structured ? [line] : maskKeyLine(terminated ? log + '\n' : log).split('\n')
      for (const visible of lines)
        if (!adapter.ignoreLine?.test(visible))
          for (const event of adapter.parseStreamLine?.(visible, stream, structuredMasker?.mask) ??
            []) {
            if (!structured) {
              const key = event.label + '\0' + (event.detail ?? '')
              if (recent.has(key)) continue
              recent.add(key)
              if (recent.size > 32) recent.delete(recent.values().next().value!)
            }
            emit(event)
          }
    }
    chunks = []
    bytes = 0
    overflow = false
  }
  function write(chunk: Buffer) {
    let from = 0,
      end = chunk.indexOf(0x0a)
    while (end !== -1) {
      add(chunk.subarray(from, end))
      send(true)
      from = end + 1
      end = chunk.indexOf(0x0a, from)
    }
    add(chunk.subarray(from))
  }
  return {
    write,
    end() {
      if (bytes || overflow) send(false)
      const rest = structuredMasker
        ? flushActivity(structuredMasker.mask)
        : maskKeyLine
            .flush()
            .split('\n')
            .filter((line) => !adapter.ignoreLine?.test(line))
            .flatMap((line) => adapter.parseStreamLine?.(line, stream) ?? [])
      for (const event of rest) emit(event)
    }
  }
}

// Only enumerated flags and validated identifiers enter argv.
// Prompts (including arbitrary native instructions) always travel over stdin.
export function invoke(
  path: string,
  flags: string[],
  input: string,
  cwd: string,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  adapter: HarnessAdapter,
  onActivity: Emit,
  onWarning: (text: string, pid: number | undefined) => void,
  onLaunch?: () => void,
  pulse?: () => void,
  stdinReady?: PreparedCall['stdinReady']
) {
  const { command, args, script } = executableCommand(path, flags)
  return new Promise<InvocationResult>((resolve, reject) => {
    if (signal.aborted) return reject(new DomainError('调用已取消。'))
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: 'pipe',
      windowsHide: true,
      windowsVerbatimArguments: script,
      detached: process.platform !== 'win32'
    })
    child.once('spawn', () => {
      onLaunch?.()
      pulse?.()
    })
    const output: Buffer[] = [],
      errors: Buffer[] = []
    const limit = adapter.streamJson ? 8 : 1
    let timer: NodeJS.Timeout | undefined,
      pending = true
    function cancelInput() {
      pending = false
      clearTimeout(timer)
    }
    function sendInput() {
      if (!pending) return
      cancelInput()
      if (
        !signal.aborted &&
        child.exitCode === null &&
        child.signalCode === null &&
        child.stdin.writable
      )
        child.stdin.end(input, 'utf8')
    }
    child.once('exit', cancelInput)
    const stdout =
      adapter.parseStreamLine || stdinReady
        ? activityLines(adapter, 'stdout', onActivity, (line) => {
            if (pending && stdinReady?.pattern.test(line)) sendInput()
          })
        : undefined
    const stderr = adapter.parseStreamLine
      ? activityLines(adapter, 'stderr', onActivity)
      : undefined
    let outputBytes = 0,
      errorBytes = 0,
      stopped: DomainError | undefined,
      treeStopping: Promise<void> | undefined
    function stop(reason: DomainError) {
      if (stopped) return
      cancelInput()
      stopped = reason
      // A surviving descendant must not hold the parent open via inherited pipes.
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      treeStopping = stopTree(child).then((warning) => {
        if (warning) onWarning(warning, child.pid)
        if (child.exitCode === null && child.signalCode === null) {
          child.unref()
          reject(reason)
        }
      })
    }
    const abort = () => stop(new DomainError('调用已取消。'))
    signal.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (b: Buffer) => {
      if (stopped) return
      pulse?.()
      outputBytes += b.length
      if ((adapter.streamJson ? outputBytes : outputBytes + errorBytes) > limit * 1024 * 1024)
        return stop(new DomainError('Harness 输出超过 ' + limit + ' MiB，已终止。'))
      output.push(b)
      stdout?.write(b)
    })
    child.stderr.on('data', (b: Buffer) => {
      if (stopped) return
      pulse?.()
      errorBytes += b.length
      if ((adapter.streamJson ? errorBytes : outputBytes + errorBytes) > 1024 * 1024)
        return stop(
          new DomainError(
            'Harness ' + (adapter.streamJson ? '错误输出' : '输出') + '超过 1 MiB，已终止。'
          )
        )
      errors.push(b)
      stderr?.write(b)
    })
    child.stdin.on('error', () => {
      if (pending && stdinReady) stop(new DomainError('Harness 输入管道已关闭，无法等待就绪。'))
    })
    child.on('error', () => {
      cancelInput()
      stopped ??= new DomainError('无法启动 Harness，请重新扫描并检查本机安装。')
    })
    child.on('close', async (code) => {
      cancelInput()
      signal.removeEventListener('abort', abort)
      await treeStopping
      if (stopped) reject(stopped)
      else {
        stdout?.end()
        stderr?.end()
        function transcript(chunks: Buffer[]) {
          const text = Buffer.concat(chunks).toString('utf8')
          return adapter.ignoreLine
            ? text
                .split('\n')
                .filter((line) => !adapter.ignoreLine!.test(line))
                .join('\n')
            : text
        }
        resolve({
          stdout: transcript(output),
          stderr: transcript(errors),
          code,
          streamJson: adapter.streamJson
        })
      }
    })
    if (stdinReady) timer = setTimeout(sendInput, stdinReady.fallbackMs)
    else sendInput()
  })
}
