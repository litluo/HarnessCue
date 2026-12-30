import { statusBudget } from '../storage/tasks.ts'
import { once } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { Runner } from '../runner/index.ts'
import { batchError, createProtocol, rpcError } from './protocol.ts'
import { preloadMonitor } from './resources.ts'
import { record } from './schema.ts'

export const frameLimit = 2 * 1024 * 1024
export const requestLimit = 64

// A single fixed buffer also bounds one-byte chunks and unterminated lines.
export async function* frames(input: Readable) {
  const buffer = Buffer.allocUnsafe(frameLimit)
  let length = 0,
    discard = false
  for await (const data of input) {
    const chunk: Buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
    for (let start = 0; start < chunk.length; ) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      if (!discard && length + end - start > frameLimit) {
        discard = true
        yield null
      }
      if (!discard) length += chunk.copy(buffer, length, start, end)
      if (newline < 0) break
      if (!discard) yield buffer.toString('utf8', 0, length)
      start = newline + 1
      length = 0
      discard = false
    }
  }
  if (length && !discard) yield buffer.toString('utf8', 0, length)
}

function overload(message: unknown) {
  const errors = []
  for (const item of Array.isArray(message) ? message : [message]) {
    if (!record(item) || item.id === undefined) continue
    const id =
      (typeof item.id === 'string' &&
        Buffer.byteLength(JSON.stringify(item.id)) <= statusBudget - 1024) ||
      typeof item.id === 'number'
        ? item.id
        : null
    errors.push(rpcError(id, -32001, 'Too many in-flight requests'))
  }
  return Array.isArray(message) ? errors : errors[0]
}

export async function serve(
  input: Readable,
  output: Writable,
  runner: Runner,
  signal?: AbortSignal,
  drainMs = 5000
) {
  const handle = createProtocol(runner)
  const pending = new Set<Promise<void>>()
  const shutdown = new AbortController()
  let closing: ReturnType<Runner['close']> | undefined
  let count = 0,
    queued = 0,
    tail = Promise.resolve()

  function close() {
    shutdown.abort()
    closing ??= runner.close()
  }
  function stop() {
    close()
    input.destroy()
  }
  async function write(response: unknown) {
    if (output.destroyed) return
    if (output.write(JSON.stringify(response) + '\n')) return
    const timer = setTimeout(stop, drainMs)
    try {
      await once(output, 'drain', { signal: shutdown.signal })
    } catch {
      output.destroy()
      stop()
    } finally {
      clearTimeout(timer)
    }
  }
  function send(response: unknown) {
    if (response === undefined || output.destroyed) return
    // Never block the input loop on stdout. Bound queued errors as well as normal responses.
    if (queued >= requestLimit + 1) {
      stop()
      return
    }
    queued++
    tail = tail
      .then(() => write(response))
      .catch(stop)
      .finally(() => {
        queued--
      })
    return tail
  }
  output.once('error', stop)
  output.once('close', stop)
  input.once('close', close)
  signal?.addEventListener('abort', stop, { once: true })
  try {
    if (signal?.aborted) {
      stop()
      return
    }
    for await (const line of frames(input)) {
      if (shutdown.signal.aborted) break
      if (line === null) {
        void send(rpcError(null, -32600, 'Frame exceeds 2 MiB'))
        continue
      }
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        void send(rpcError(null, -32700, 'Parse error'))
        continue
      }
      const items = Array.isArray(message) ? message : [message]
      const error = Array.isArray(message) && batchError(message)
      if (error) {
        void send(error)
        continue
      }
      const slots = items.filter((item) => !record(item) || item.id !== undefined).length
      if (!slots) {
        void send(await handle(message))
        continue
      }
      if (count + slots > requestLimit) {
        void send(overload(message))
        continue
      }
      count += slots
      const work = handle(message)
        .catch(() => rpcError(null, -32603, 'Internal error'))
        .then((response) => {
          void send(response)
        })
      pending.add(work)
      void work.finally(() => {
        pending.delete(work)
        count -= slots
      })
    }
  } catch (error) {
    if (!shutdown.signal.aborted) throw error
  } finally {
    close()
    await Promise.allSettled(pending)
    await tail
    const result = await closing
    if (result?.unpersisted) {
      console.error(
        '关闭时仍有 ' + result.unpersisted + ' 条记录未写入 SQLite。',
        result.fallbackPath ? '应急记录：' + result.fallbackPath : '未生成应急记录。'
      )
      process.exitCode = 1
    }
    signal?.removeEventListener('abort', stop)
    input.off('close', close)
    output.off('error', stop)
    output.off('close', stop)
  }
}

export async function stdio(readOnly?: boolean) {
  const shutdown = new AbortController()
  const stop = () => shutdown.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    await preloadMonitor()
    await serve(process.stdin, process.stdout, new Runner({ readOnly }), shutdown.signal)
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
