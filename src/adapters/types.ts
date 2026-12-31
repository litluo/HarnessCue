import type {
  Harness,
  HarnessCapabilities,
  HarnessCandidate,
  HarnessEntrySource,
  HarnessId
} from '../contracts/agents.ts'

import type { Mode } from '../contracts/tools.ts'
import type { ActivityEvent } from '../contracts/activity.ts'

export type Catalog = Pick<
  Harness,
  | 'models'
  | 'reasoning'
  | 'cliEfforts'
  | 'configuredModel'
  | 'defaultReasoning'
  | 'copilotEffortFlag'
  | 'dshDefaultProvider'
>
export type ProbeQuery = (
  flags: string[],
  timeoutMs?: number,
  env?: NodeJS.ProcessEnv
) => Promise<string>
export type DiscoveryEnvironment = {
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  home: string
  signal?: AbortSignal
  run: (
    path: string,
    flags: string[],
    timeoutMs: number,
    signal?: AbortSignal,
    env?: NodeJS.ProcessEnv
  ) => Promise<string>
}
export type CandidatePath = Pick<HarnessCandidate, 'path' | 'source' | 'sourceLabel'> & {
  skipVerifyReason?: string
}
export type InvocationResult = {
  stdout: string
  stderr: string
  code: number | null
  streamJson?: boolean
}
export type ProbeInteraction = {
  initial: unknown
  onLine: (line: string, send: (message: unknown) => void) => boolean
  env?: NodeJS.ProcessEnv
}
export type CallProbe = (
  flags: string[],
  cwd: string,
  interaction: ProbeInteraction
) => Promise<void>
export type SessionIdentity = { fast?: boolean; model: string | null; effort: string | null }
type ModelOptions = SessionIdentity
export type Launch = { executable?: string; prefixFlags: string[]; env?: NodeJS.ProcessEnv }
export type CallOptions = ModelOptions & {
  childEnv?: NodeJS.ProcessEnv
  readOnlyDirs?: string[]
  launch?: Launch | null
  ephemeral: boolean
  appServer?: boolean
  catalog?: Catalog
  resumeSessionId?: string
}
export type { Mode as CallMode } from '../contracts/tools.ts'
export type AgentCall = { flags: string[]; scratch?: boolean }
export type ServerPolicy = {
  excludeTmpdirEnvVar?: boolean
  excludeSlashTmp?: boolean
  flags: string[]
  fingerprint: string
  verify: () => Promise<void>
}
export type PreparedCall = AgentCall & {
  stdinReady?: { pattern: RegExp; fallbackMs: number }
  serverPolicy?: ServerPolicy
  env?: NodeJS.ProcessEnv
  sessionIdentity?: SessionIdentity
  resumeFlags?: (id: string) => string[]
}

export interface ExecutionObservers {
  onNetworkIssue?: (detail: string) => void
  onNetworkRecovered?: () => void
  onToolFailure?: () => void
  onSandboxFailure?: () => void
}

export interface HarnessAdapter {
  optional?: boolean
  id: HarnessId
  name: string
  capabilities: HarnessCapabilities
  discoverPaths(env: DiscoveryEnvironment): CandidatePath[] | Promise<CandidatePath[]>
  classifyPath?(entry: CandidatePath, realPath: string, env: DiscoveryEnvironment): CandidatePath
  resolveLaunch?(path: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): Launch | null
  parseVersion(stdout: string, source: HarnessEntrySource): string | null
  protectedTempRoots?(): string[]
  verifyCandidate?(
    run: ProbeQuery,
    source: HarnessEntrySource,
    probeRoot?: string,
    launch?: Launch | null,
    candidatePath?: string
  ): Promise<string | null | { version: string; note: string }>
  probeCatalog(
    query: ProbeQuery,
    workspace?: string,
    base?: Catalog,
    probeRoot?: string,
    launch?: Launch | null
  ): Promise<Catalog>
  modelArguments(model: string | null, effort: string | null, catalog?: Catalog): string[]
  catalogForEffort?: boolean
  buildTextCall(options: CallOptions): AgentCall
  buildWorkspaceReadCall(options: CallOptions): AgentCall
  buildWriteCall(options: CallOptions): AgentCall
  preflightRead?(workspace: string, cwd: string, env?: NodeJS.ProcessEnv): void
  prepareCallNeedsTempDir?: boolean
  prepareCall?(
    options: CallOptions & { mode: Mode; workspace: string; tempDir?: string; probe?: CallProbe }
  ): Promise<PreparedCall>
  streamJson?: boolean
  ignoreLine?: RegExp
  logPrefix?: RegExp
  parseStreamLine?(
    line: string,
    stream: 'stdout' | 'stderr',
    maskText?: (text: string) => string
  ): Omit<ActivityEvent, 'seq' | 'at'>[]
  extractSessionId?(result: InvocationResult): string | null
  isMissingSessionError?(result: InvocationResult, resumeSessionId: string): boolean
  resolveSessionIdentity?(options: CallOptions & { workspace: string }): Promise<SessionIdentity>
  parseReply(result: InvocationResult, allowEmpty?: boolean): string
  prepareEnvironment?(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv>
}
