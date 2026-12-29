import { constants } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { lstat, open, realpath } from 'node:fs/promises'
import { monitorUri } from '../contracts/tools.ts'

export const monitorResource = {
  uri: monitorUri,
  name: 'HarnessCue Monitor',
  description: 'HarnessCue 实时任务、模型与会话监控面板',
  mimeType: 'text/html;profile=mcp-app',
  _meta: { ui: { prefersBorder: false } }
}
const maxBytes = 10 * 1024 * 1024

async function checkPath(path: string) {
  for (let current = path; ; current = dirname(current)) {
    if ((await lstat(current)).isSymbolicLink()) throw new Error('Linked monitor path')
    if (current === dirname(current)) break
  }
  if ((await realpath(path)) !== path) throw new Error('Redirected monitor path')
}

export async function readMonitor(openFile = open) {
  const override = process.env.HARNESSCUE_APP_HTML
  const path =
    override === undefined
      ? new URL('../ui/monitor.generated.html', import.meta.url)
      : resolve(override)
  if (typeof path === 'string') await checkPath(path)
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || !before.size || before.size >= maxBytes)
    throw new Error('Invalid monitor file')
  const file = await openFile(
    path,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
  )
  try {
    const info = await file.stat({ bigint: true })
    if (
      !info.isFile() ||
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size !== before.size ||
      info.size >= maxBytes
    )
      throw new Error('Monitor changed')
    const size = Number(info.size)
    const bytes = Buffer.alloc(size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const text = new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(0, offset))
    if (typeof path === 'string') {
      await checkPath(path)
      const after = await lstat(path, { bigint: true })
      if (after.dev !== info.dev || after.ino !== info.ino || after.size !== info.size)
        throw new Error('Monitor replaced')
    }
    if (offset !== size || !text.trim()) throw new Error('Invalid monitor HTML')
    const { uri, mimeType, _meta } = monitorResource
    return { contents: [{ uri, mimeType, text, _meta }] }
  } finally {
    await file.close()
  }
}
