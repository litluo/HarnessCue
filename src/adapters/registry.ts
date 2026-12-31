import type { HarnessId } from '../contracts/agents.ts'
import { antigravity } from './antigravity.ts'
import { claude } from './claude.ts'
import { codex } from './codex.ts'
import { copilot } from './copilot.ts'
import { qodercn } from './qodercn.ts'
import { tokenworks } from './tokenworks.ts'
import { dsh } from './dsh.ts'
import type { HarnessAdapter } from './types.ts'

const registry: Record<HarnessId, HarnessAdapter> = {
  codex,
  claude,
  copilot,
  dsh,
  antigravity,
  tokenworks,
  qodercn
}
export const harnessAdapters = Object.values(registry)
export const harnessAdapter = (id: HarnessId) => registry[id]
