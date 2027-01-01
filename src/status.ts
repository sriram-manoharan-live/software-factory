// Ticket status vocabulary shared by the CLI, Action Center, conductor and Orca plugin.

export type TicketStatus =
  | 'blocked' // dependencies not done
  | 'ready' // dependencies done, not started
  | 'running' // agent working on a stage
  | 'needs_input' // agent waiting on a person (permission prompt or question)
  | 'failed' // a stage reported failure
  | 'done' // pipeline finished
  | 'closed' // done and its workspace removed

export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

export const STATUS_COLOR: Record<TicketStatus, string> = {
  blocked: '#8b8b8b',
  ready: '#3b82f6',
  running: '#f59e0b',
  needs_input: '#ef4444',
  failed: '#b91c1c',
  done: '#22c55e',
  closed: '#15803d'
}

export const STATUS_ICON: Record<TicketStatus, string> = {
  blocked: '⏸',
  ready: '⚪',
  running: '🟡',
  needs_input: '🔴',
  failed: '❌',
  done: '✅',
  closed: '✅'
}

/** Name shown for the ticket's workspace in Orca's left pane. */
export function sidebarName(identifier: string, title: string, status: TicketStatus, stageLabel?: string | null, provider?: string | null): string {
  const short = title.length > 40 ? `${title.slice(0, 39)}…` : title
  const live = status === 'running' || status === 'needs_input'
  const stage = stageLabel && live ? ` · ${stageLabel}` : ''
  // Name the agent when it is not the default one (Claude), so a failover is visible in the pane.
  const agent = provider && provider !== 'claude' && live ? ` · ${provider}` : ''
  return `${STATUS_ICON[status]} ${identifier} ${short}${stage}${agent}`
}

/**
 * Status of a ticket that has an agent: combines the factory's stage record with
 * Orca's live agent state. `stageDoneThisTurn` says whether the agent reported the
 * current stage finished before its turn ended.
 */
export function deriveRunningStatus(agent: AgentState | null, stageDoneThisTurn: boolean): TicketStatus {
  if (agent === 'blocked' || agent === 'waiting') return 'needs_input'
  // A turn that ended without reporting the stage done means the agent stopped to ask something.
  if (agent === 'done' && !stageDoneThisTurn) return 'needs_input'
  return 'running'
}

/** Map a tracker workflow state type to a factory status for tickets without an agent. */
export function statusFromLinear(stateType: string, depsDone: boolean): TicketStatus {
  if (stateType === 'completed') return 'done'
  if (stateType === 'canceled' || stateType === 'duplicate') return 'closed'
  return depsDone ? 'ready' : 'blocked'
}
