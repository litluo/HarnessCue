import { randomUUID } from 'node:crypto'

const active = new Set<string>()
// Workers share a PID, but not this module's registry. Absence cannot prove retirement.
const retired = new Set<string>()
export function registerOwner() {
  const owner = process.pid + ':' + randomUUID()
  active.add(owner)
  return owner
}
export function retireOwner(owner: string) {
  if (active.delete(owner)) retired.add(owner)
}

export function deadProcess(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

export function inactive(owner: string) {
  const pid = Number(owner.split(':')[0])
  return pid === process.pid ? retired.has(owner) : deadProcess(pid)
}
