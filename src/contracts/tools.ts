import pkg from '../../package.json' with { type: 'json' }
import type { Harness, HarnessId } from './agents.ts'
import type { ActivityEvent } from './activity.ts'
import type { TokenUsage } from './runs.ts'

export const appVersion: string = pkg.version
export const maxWaitMs = 150000
export type Mode = 'text' | 'read' | 'write'
export type TaskState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'

export interface Request {
  read_only_dirs?: string[]
  harness: HarnessId
  prompt: string
  cwd?: string
  model?: string
  fast?: boolean
  effort?: string
  session_key?: string
  ephemeral?: boolean
  timeout_sec?: number
  network_timeout_sec?: number
  idle_timeout_sec?: number
}
export type Isolation = 'inplace' | 'worktree'
export interface WorktreeSummary {
  worktree_id: string
  repo_root: string
  worktree_path: string
  base_commit: string
  state_unverified?: string
  head_commit?: string
  commits_ahead?: number
  base_diff_files_total?: number
  status: 'active' | 'retained' | 'removed' | 'failed'
  changed_files: string[]
  changed_files_total: number
  diff_stat: string
  diff_truncated?: boolean
  cleaned_at?: number
  error?: string
}
export type ManagedWorktree = WorktreeSummary & { task_id: string; cleanup_incomplete?: boolean }
export interface WorktreeResult {
  confirm_token?: string
  worktrees: ManagedWorktree[]
  dry_run?: boolean
  would_remove?: string[]
  would_remove_count?: number
  skipped_dirty?: string[]
  skipped_dirty_count?: number
  removed?: number
  skipped?: number
  pending_updates?: number
  truncated?: boolean
}
export type Start = Request & { allow_fallback?: boolean; isolation?: Isolation } & (
    | { mode: 'write'; cwd: string }
    | { mode?: 'read' | 'text' }
  )
export interface Task {
  read_only_dirs?: string[]
  network_issue?: { degraded: boolean; retries: number; since: number; last_message?: string }
  prompt?: string
  task_id: string
  harness: HarnessId
  cwd: string
  mode: Mode
  effective_mode: Mode
  isolation?: Isolation
  worktree?: WorktreeSummary
  model?: string | null
  fast?: boolean
  effort?: string | null
  status: TaskState
  created_at: number
  started_at?: number
  finished_at?: number
  duration_ms: number
  phase?: string
  activity?: ActivityEvent[]
  usage?: TokenUsage | null
  reply?: string
  degraded?: true
  reply_offset?: number
  reply_total_chars?: number
  reply_has_more?: boolean
  error?: string
  resumed?: boolean
  warning?: string
  cleanup_incomplete?: boolean
  truncated?: boolean
}
export type SessionFilter = { session_key?: string; harness?: HarnessId; cwd?: string }
export type Session = Required<SessionFilter> & {
  readOnlyDirs?: string[]
  nativeSessionId: string
  transport?: 'app-server'
  mode: Mode
  model: string | null
  fast?: boolean
  effort: string | null
  requestedModel: string | null
  requestedEffort: string | null
  updated_at: number
}
export const monitorUri = 'ui://harnesscue/monitor.html'
export type MonitorTab = 'tasks' | 'harnesses' | 'sessions'
export type MonitorHarness = Pick<
  Harness,
  | 'id'
  | 'status'
  | 'path'
  | 'version'
  | 'capabilities'
  | 'models'
  | 'reasoning'
  | 'cliEfforts'
  | 'configuredModel'
  | 'defaultReasoning'
> & { note?: string; truncated?: boolean }
export type MonitorSession = Pick<
  Session,
  'harness' | 'session_key' | 'cwd' | 'model' | 'effort' | 'fast' | 'updated_at'
> & { masked?: boolean }
export type SessionPolicy = 'auto' | 'always' | 'never'
export interface Snapshot {
  persistSessions: SessionPolicy
  harnessOrder: HarnessId[]
  serverVersion: string
  readOnly?: boolean
  tasks: Task[]
  worktrees: ManagedWorktree[]
  detail?: Task
  harnesses: MonitorHarness[]
  sessions: MonitorSession[]
  sessionsTruncated?: boolean
  truncated: boolean
}
export type ThreadQuery = { harness: 'codex'; cursor?: string } & (
  | { action: 'list'; query?: string; cwd?: string; limit?: number }
  | {
      action: 'read'
      thread_id: string
      turn_limit?: number
      order?: 'desc' | 'asc'
      include_outputs?: boolean
    }
)
export interface ThreadSummary {
  thread_id: string
  name?: string
  preview?: string
  cwd?: string
  model?: string
  effort?: string
  status?: string
  source?: string
  ephemeral?: boolean
  created_at?: number
  updated_at?: number
  git_branch?: string
}
export interface ThreadTurn {
  turn_id: string
  status?: string
  started_at?: number
  completed_at?: number
  duration_ms?: number
  messages: { role: 'user' | 'assistant'; text: string; phase?: string }[]
  outputs?: {
    type: string
    command?: string
    name?: string
    status?: string
    exit_code?: number
    output?: string
  }[]
}
export type ThreadPage = { next_cursor?: string; truncated: boolean } & (
  | { threads: ThreadSummary[] }
  | { thread: ThreadSummary; turns: ThreadTurn[] }
)
export interface Inputs {
  harness_threads: ThreadQuery
  harness_open_monitor: { tab?: MonitorTab; task_id?: string }
  harness_app_snapshot: {
    harness_order?: HarnessId[]
    include_all_harnesses?: boolean
    refresh_harness?: HarnessId
    refresh_harnesses?: boolean
    task_id?: string
    limit?: number
  }
  harness_list: { refresh?: boolean; harness?: HarnessId }
  harness_ask: Request & { allow_fallback?: boolean; mode?: 'text' | 'read' }
  harness_run: Request & { cwd: string; isolation?: Isolation }
  harness_worktrees: {
    action: 'list' | 'remove' | 'prune'
    worktree_id?: string
    repo_root?: string
    dry_run?: boolean
    confirm_token?: string
    force?: boolean
    all_repos?: boolean
  }
  harness_start: Start
  harness_status: {
    task_id?: string
    task_ids?: string[]
    reply_offset?: number
    reply_length?: number
    wait_ms?: number
    include_activity?: boolean
    limit?: number
  }
  harness_cancel: { task_id: string }
  harness_sessions: SessionFilter & { action: 'list' | 'reset' }
}
export interface Outputs {
  harness_threads: ThreadPage
  harness_open_monitor: Snapshot & { tab: MonitorTab; task_id?: string }
  harness_app_snapshot: Snapshot
  harness_list: { harnesses: (Harness | MonitorHarness)[]; truncated?: boolean }
  harness_ask: Task
  harness_run: Task
  harness_worktrees: WorktreeResult
  harness_start: Pick<Task, 'task_id' | 'effective_mode' | 'degraded' | 'warning'> & {
    requested_mode: Mode
  }
  harness_status: { tasks: Task[] }
  harness_cancel: Task
  harness_sessions: { sessions: MonitorSession[]; truncated?: boolean } | { reset: number }
}
