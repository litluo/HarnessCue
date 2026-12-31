import {
  classifyOutput,
  networkSignal,
  failedSandboxOutput,
  sandboxFailure,
  systemSandboxFailure,
  toolFailed,
  toolResults
} from '../adapters/network.ts'
import { activityObject, flushActivity } from '../adapters/activity.ts'
import { spawn } from 'node:child_process'
import { streamMask, createPrivateKeyMasker, type ActivityInput } from '../adapters/redaction.ts'
import { executableCommand, stopTree } from '../adapters/shared.ts'
import { DomainError } from '../adapters/utils.ts'
import type {
  Launch,
  ExecutionObservers,
  HarnessAdapter,
  PreparedCall,
  InvocationResult
} from '../adapters/types.ts'
type Emit = (event: ActivityInput) => void
function activityLines(
  adapter: HarnessAdapter,
  stream: 'stdout' | 'stderr',
  emit: Emit,
  observe: (
    line: string,
    stream: 'stdout' | 'stderr',
    partial: boolean,
    alreadyReported: boolean
  ) => boolean,
  onLine?: (line: string) => void
) {
  const structured = stream === 'stdout' && adapter.streamJson
  // Plain output is already subject to the invocation's 1 MiB limit. Scan the
  // whole line before truncating its display, even if a key marker is far in.
  const limit = structured ? 64 * 1024 : 1024 * 1024
  const recent = new Set<string>()
  let chunks: Buffer[] = []
  let bytes = 0
  let partial = '',
    json = false,
    observedIssue = false
  const structuredMasker = structured ? createPrivateKeyMasker() : undefined
  const maskKeyLine = streamMask()
  function add(part: Buffer) {
    if (!part.length) return
    chunks.push(part)
    bytes += part.length
  }
  function send(terminated: boolean) {
    // Input is already bounded by invoke's 8 MiB stdout / 1 MiB stderr cap.
    const line = Buffer.concat(chunks).toString('utf8')
    if (terminated) onLine?.(line)
    const noise = observe(line, stream, false, observedIssue)
    if (structured && bytes > limit) {
      structuredMasker?.taint()
    } else {
      const log = !structured && adapter.logPrefix ? line.replace(adapter.logPrefix, '[$1] ') : line
      const lines = structured ? [line] : maskKeyLine(terminated ? log + '\n' : log).split('\n')
      for (const visible of lines)
        if (!adapter.ignoreLine?.test(visible))
          for (const event of adapter.parseStreamLine?.(visible, stream, structuredMasker?.mask) ??
            []) {
            if (noise) continue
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
    partial = ''
    json = false
    observedIssue = false
  }
  function write(chunk: Buffer) {
    let from = 0
    for (let end = 0; end < chunk.length; end++) {
      if (chunk[end] !== 10 && chunk[end] !== 13) continue
      add(chunk.subarray(from, end))
      if (bytes) send(true)
      from = end + 1
    }
    const tail = chunk.subarray(from)
    if (!tail.length) return
    const fragment = tail.toString()
    if (!bytes) json = Boolean(structured && fragment.trimStart().startsWith('{'))
    add(tail)
    if (observedIssue) {
      if (networkSignal(fragment)) observe(fragment, stream, true, false)
      return // Only a new line can signal recovery.
    }
    // Inspect split transport markers without repeatedly decoding an entire growing line.
    if (json) {
      if (bytes <= limit && fragment.trimEnd().endsWith('}'))
        observedIssue ||= observe(Buffer.concat(chunks).toString(), stream, true, false)
      return
    }
    const window = partial + fragment
    // Keep a short suffix only to recognize diagnostics split across writes.
    const sample = networkSignal(window) ? window : fragment
    const issue = observe(sample, stream, true, false)
    observedIssue ||= issue
    partial = issue ? '' : window.slice(-128)
  }
  return {
    write,
    end() {
      if (bytes) send(false)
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
  stdinReady?: PreparedCall['stdinReady'],
  observers: ExecutionObservers = {},
  launch?: Launch | null
) {
  const { command, args, script } = executableCommand(launch?.executable ?? path, [
    ...(launch?.prefixFlags ?? []),
    ...flags
  ])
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
    function observe(
      line: string,
      stream: 'stdout' | 'stderr',
      partial: boolean,
      alreadyReported: boolean
    ) {
      if (!line.trim()) return false
      const event =
        stream === 'stdout' && adapter.streamJson && line.trimStart().startsWith('{')
          ? activityObject(line)
          : undefined
      if (!partial) {
        const results = event ? toolResults(event) : []
        for (const result of results) {
          if (toolFailed(result)) observers.onToolFailure?.()
          if (failedSandboxOutput(result)) observers.onSandboxFailure?.()
        }
        if (
          stream === 'stderr'
            ? sandboxFailure.test(line)
            : event && !results.length && systemSandboxFailure(event)
        )
          observers.onSandboxFailure?.()
      }
      if (alreadyReported) return true
      if (adapter.ignoreLine?.test(line)) return false
      const observed = classifyOutput(line, event)
      if (observed.kind === 'issue') {
        observers.onNetworkIssue?.(observed.detail)
        return true
      }
      if (partial && !event && 'reconnecting'.startsWith(line.trim().toLowerCase())) return false
      if (observed.kind === 'progress') {
        pulse?.()
        observers.onNetworkRecovered?.()
      }
      return false
    }
    const stdout = activityLines(adapter, 'stdout', onActivity, observe, (line) => {
      if (pending && stdinReady?.pattern.test(line)) sendInput()
    })
    const stderr = activityLines(adapter, 'stderr', onActivity, observe)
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
      outputBytes += b.length
      if ((adapter.streamJson ? outputBytes : outputBytes + errorBytes) > limit * 1024 * 1024)
        return stop(new DomainError('Harness 输出超过 ' + limit + ' MiB，已终止。'))
      output.push(b)
      stdout.write(b)
    })
    child.stderr.on('data', (b: Buffer) => {
      if (stopped) return
      errorBytes += b.length
      if ((adapter.streamJson ? errorBytes : outputBytes + errorBytes) > 1024 * 1024)
        return stop(
          new DomainError(
            'Harness ' + (adapter.streamJson ? '错误输出' : '输出') + '超过 1 MiB，已终止。'
          )
        )
      errors.push(b)
      stderr.write(b)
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
        stdout.end()
        stderr.end()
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
