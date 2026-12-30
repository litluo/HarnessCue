import { rename, mkdtemp, realpath, lstat, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { containsPath, DomainError } from '../adapters/utils.ts'
import { deadProcess } from '../storage/owner.ts'

const marker = '.harnesscue-owner.json'
const refused = () => new DomainError('无法确认临时目录所有者已退出，保留目录并拒绝调用。')

async function metadata(dir: string, original = dir) {
  const file = join(dir, marker)
  const info = await lstat(dir)
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (await realpath(dir)) !== dir ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw refused()
  const stat = await lstat(file)
  if (!stat.isFile() || stat.size > 4096) throw refused()
  const entry = JSON.parse(await readFile(file, 'utf8'))
  if (
    entry.app !== 'HarnessCue' ||
    entry.dir !== original ||
    typeof entry.owner !== 'string' ||
    !/^[0-9a-f-]{36}$/i.test(entry.owner) ||
    !Number.isSafeInteger(entry.pid)
  )
    throw refused()
  return entry
}

async function isolate(dir: string, owner: string) {
  const isolated = dir + '.reclaim-' + randomUUID()
  await rename(dir, isolated)
  // Never delete a different generation if another owner won the race.
  const moved = await metadata(isolated, dir).catch(() => null)
  if (moved?.owner !== owner) {
    await rename(isolated, dir).catch(() => {})
    throw refused()
  }
  return isolated
}

export async function safeTempRoot(workspace: string | readonly string[] = []) {
  const root = await realpath(tmpdir())
  const roots = typeof workspace === 'string' ? [workspace] : workspace
  if (roots.some((path) => containsPath(path, root)))
    throw new DomainError('临时目录位于主仓或工作区内，无法隔离调用。')
  return root
}
export async function scratch(
  workspace: string | readonly string[],
  key?: string,
  ops = { writeFile, rm }
) {
  const root = await safeTempRoot(workspace)
  const dir = key
    ? join(root, 'harnesscue-' + createHash('sha256').update(key).digest('hex'))
    : await mkdtemp(join(root, 'harnesscue-'))
  const owner = randomUUID()
  if (key) {
    const existing = await lstat(dir).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (existing) {
      const old = await metadata(dir).catch(() => null)
      if (!old || !deadProcess(old.pid) || dirname(dir) !== root) throw refused()
      const isolated = await isolate(dir, old.owner)
      await ops.rm(isolated, { recursive: true, maxRetries: 3 }).catch(() => {
        console.error('旧会话目录已隔离，清理失败', isolated)
      })
    }
    const staging = await mkdtemp(dir + '.new-')
    try {
      await ops.writeFile(
        join(staging, marker),
        JSON.stringify({ app: 'HarnessCue', dir, owner, pid: process.pid }),
        { flag: 'wx', mode: 0o600 }
      )
      await rename(staging, dir)
    } catch (error) {
      if (dirname(staging) === root && (await realpath(staging)) === staging)
        await rm(staging, { recursive: true, force: true, maxRetries: 3 })
      throw error
    }
  }
  return {
    dir,
    async dispose() {
      if (
        dirname(dir) !== root ||
        (await realpath(dir)) !== dir ||
        (key && (await metadata(dir)).owner !== owner)
      )
        throw refused()
      const target = key ? await isolate(dir, owner) : dir
      await rm(target, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}
