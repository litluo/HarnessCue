import type {Harness,HarnessId} from './agents.ts'
import type {ActivityEvent} from './activity.ts'
import type {TokenUsage} from './runs.ts'

export const appVersion='0.1.0'
export type Mode='text'|'read'|'write'
export type TaskState='queued'|'running'|'succeeded'|'failed'|'cancelled'|'interrupted'

export interface Request {
  harness:HarnessId
  prompt:string
  cwd?:string
  model?:string
  effort?:string
  session_key?:string
  ephemeral?:boolean
  timeout_sec?:number
}
export type Start=Request & ({mode?:'write';cwd:string}|{mode:'read'|'text'})
export interface Task {
  task_id:string
  harness:HarnessId
  cwd:string
  mode:Mode
  effective_mode:Mode
  status:TaskState
  created_at:number
  started_at?:number
  finished_at?:number
  duration_ms:number
  phase?:string
  activity?:ActivityEvent[]
  usage?:TokenUsage|null
  reply?:string
  error?:string
  resumed?:boolean
  warning?:string
  cleanup_incomplete?:boolean
  truncated?:boolean
}
export type SessionFilter={session_key?:string;harness?:HarnessId;cwd?:string}
export type Session=Required<SessionFilter> & {
  nativeSessionId:string
  mode:Mode
  model:string|null
  effort:string|null
  requestedModel:string|null
  requestedEffort:string|null
  updated_at:number
}
export interface Inputs {
  harness_list:{refresh?:boolean;harness?:HarnessId}
  harness_ask:Request & {mode?:'text'|'read'}
  harness_run:Request & {cwd:string}
  harness_start:Start
  harness_status:{task_id?:string;task_ids?:string[];wait_ms?:number;include_activity?:boolean;limit?:number}
  harness_cancel:{task_id:string}
  harness_sessions:SessionFilter & {action:'list'|'reset'}
}
export interface Outputs {
  harness_list:{harnesses:Harness[]}
  harness_ask:Task
  harness_run:Task
  harness_start:Pick<Task,'task_id'>
  harness_status:{tasks:Task[]}
  harness_cancel:Task
  harness_sessions:{sessions:Session[]}|{reset:number}
}
