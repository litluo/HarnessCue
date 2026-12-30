import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'

const modelFileLimit = 8 * 1024 * 1024
const readFlags =
  process.platform !== 'win32' && typeof constants.O_NONBLOCK === 'number'
    ? constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0)
    : 'r'

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:@/+[\]-]{0,255}$/.test(value)
}

export function isEffortId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,23}$/.test(value)
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export async function readModelFile(root: string, relative: string) {
  const bytes = await readLocalBytes(root, relative)
  if (!bytes) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}
export async function readLocalBytes(root: string, relative: string) {
  try {
    const path = join(await realpath(root), relative)
    const before = await lstat(path)
    if (!before.isFile() || before.size > modelFileLimit || (await realpath(path)) !== path)
      return null
    const file = await open(path, readFlags)
    try {
      const info = await file.stat()
      if (
        !info.isFile() ||
        info.dev !== before.dev ||
        info.ino !== before.ino ||
        info.size > modelFileLimit
      )
        return null
      const bytes = Buffer.alloc(info.size + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      if (length !== info.size) return null
      return bytes.subarray(0, length)
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}
export async function jsonFile(root: string, relative: string) {
  try {
    return record(JSON.parse((await readModelFile(root, relative)) ?? '{}'))
  } catch {
    return {}
  }
}
