export type ActivityKind = 'phase' | 'thinking' | 'tool' | 'text' | 'log'
export type ActivityStatus = 'running' | 'completed' | 'failed'

export interface ActivityEvent {
  seq: number
  at: string
  kind: ActivityKind
  label: string
  detail?: string | null
  tool?: string | null
  status?: ActivityStatus
}
