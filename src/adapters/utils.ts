/// <reference lib="es2024.string" />
import { realpathSync, lstatSync } from 'node:fs'
import { relative, dirname, basename, join, isAbsolute, sep } from 'node:path'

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
