/// <reference lib="es2024.string" />
import { tmpdir } from 'node:os'
import { realpathSync, lstatSync, statSync } from 'node:fs'
import { relative, dirname, basename, join, isAbsolute, sep, win32, posix } from 'node:path'

export class DomainError extends Error {}
const pathKey = (path: string) => (process.platform === 'win32' ? path.toLowerCase() : path)
export function containsPath(root: string, path: string) {
  const rel = relative(pathKey(root), pathKey(path))
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}
// Resolve existing ancestors too, so a missing child cannot hide a junction into a repository.
export function diskPath(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync.native(path)
  const parent = dirname(path)
  if (parent === path) return path
  return join(diskPath(parent), basename(path))
}
export function absoluteEntry(path: string, platform: NodeJS.Platform) {
  const api = platform === 'win32' ? win32 : posix
  return api.isAbsolute(path) && (platform !== 'win32' || api.parse(path).root.length > 1)
}
export function guardWritableRoot(refs: string[], value: unknown, temporary = false) {
  const label = temporary ? '可写临时目录' : 'sandbox_workspace_write.writable_roots'
  const invalid = () =>
    new DomainError('无法核验 ' + label + ' 的有效路径，已拒绝 read_only_dirs。')
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    !absoluteEntry(value, process.platform) ||
    /[\x00-\x1f]/.test(value)
  )
    throw invalid()
  let actual: string
  try {
    actual = diskPath(value)
    if (!temporary && !statSync(actual).isDirectory()) throw invalid()
  } catch {
    throw invalid()
  }
  if (
    refs.some((dir) =>
      [value, actual].some((root) => containsPath(root, dir) || containsPath(dir, root))
    )
  )
    throw new DomainError('read_only_dirs 与 ' + label + ' 重叠，无法保证只读。')
}
export function guardWritableTemp(
  refs: string[],
  env: NodeJS.ProcessEnv,
  policy: Record<string, unknown> = {}
) {
  if (policy.exclude_tmpdir_env_var !== true) {
    const roots = new Set([
      tmpdir(),
      ...Object.entries(env)
        .filter(([key]) => /^(TMPDIR|TEMP|TMP)$/i.test(key))
        .map(([, v]) => v)
    ])
    for (const path of roots) if (path) guardWritableRoot(refs, path, true)
  }
  if (process.platform !== 'win32' && policy.exclude_slash_tmp !== true)
    guardWritableRoot(refs, '/tmp', true)
}
export const nativeSessionPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
export function isNativeSessionId(value: unknown): value is string {
  return typeof value === 'string' && nativeSessionPattern.test(value)
}
// Keep Git attached to the checkout chosen by the caller, with no injected config.
export function gitEnvironment(source = process.env): NodeJS.ProcessEnv {
  const env = { ...source }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key]
  }
  return env
}
