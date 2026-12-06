// The conductor drives one ticket's agent through the pipeline, one stage per agent turn.
// `decide` is pure; `conductTick` applies its actions; `conduct` loops until the ticket ends.
import type { FactoryConfig, StageId } from './config.ts'
import { contextTokensForCwd } from './context.ts'
import { sleepMs } from './exec.ts'
import { startReady, syncSidebar, type Deps } from './factory.ts'
import { contextActionBefore, firstStage, modelFor, nextStage, stageDef, stagePrompt } from './pipeline.ts'
import type { TicketRecord } from './state.ts'
import { deriveRunningStatus, type AgentState, type TicketStatus } from './status.ts'

export type Action =
  | { kind: 'send'; text: string; waitIdle: boolean } // waitIdle: wait for the TUI to settle afterwards
  | { kind: 'start-stage'; stage: StageId; model: string }
  | { kind: 'finish' }
  | { kind: 'status'; status: TicketStatus }

export interface Observation {
  agent: AgentState | null
  contextTokens: number | null
  /** The agent has been seen working since the current stage prompt was sent. */
  turnSeen: boolean
}

/** Commands that move the agent into `stage` with the right model and context. */
export function enterStage(rec: TicketRecord, stage: StageId, tokens: number | null, cfg: FactoryConfig): Action[] {
  const model = modelFor(stage, rec, cfg)
  const ctx = rec.stage === null || rec.stage === undefined ? 'none' : contextActionBefore(stage, tokens, cfg)
  const out: Action[] = []
  if (ctx === 'compact') out.push({ kind: 'send', text: `/compact Keep: ticket ${rec.identifier}, its plan, decisions, files changed, open issues. Next stage: ${stageDef(stage).label}.`, waitIdle: true })
  if (ctx === 'clear') out.push({ kind: 'send', text: '/clear', waitIdle: true })
  out.push({ kind: 'send', text: `/model ${model}`, waitIdle: true })
  out.push({ kind: 'start-stage', stage, model })
  out.push({ kind: 'send', text: stagePrompt(rec.identifier, stage), waitIdle: false })
  return out
}

export function decide(rec: TicketRecord, obs: Observation, cfg: FactoryConfig): Action[] {
  if (rec.status === 'done' || rec.status === 'closed') return []
  if (!rec.stage) return enterStage(rec, firstStage(), obs.contextTokens, cfg)
  const run = rec.stages[rec.stage]
  if (run?.status === 'failed') return rec.status === 'failed' ? [] : [{ kind: 'status', status: 'failed' }]
  if (run?.status === 'done' && rec.stageDoneThisTurn && obs.agent === 'done') {
    const next = nextStage(rec.stage, cfg)
    return next ? enterStage(rec, next, obs.contextTokens, cfg) : [{ kind: 'finish' }]
  }
  // Before the agent picks up a freshly sent prompt it still reports the previous turn as done.
  const agent = !obs.turnSeen && obs.agent === 'done' ? 'working' : obs.agent
  const status = deriveRunningStatus(agent, rec.stageDoneThisTurn === true)
  return status === rec.status ? [] : [{ kind: 'status', status }]
}

export interface TickResult {
  rec: TicketRecord
  actions: Action[]
  finished: boolean
}

/** Observe the agent, decide, and apply. turnSeen is tracked by the caller across ticks. */
export function conductTick(d: Deps, identifier: string, turnSeen: boolean, readTokens: (cwd: string) => number | null = contextTokensForCwd): TickResult & { turnSeen: boolean } {
  let rec = d.store.getTicket(identifier)
  if (!rec?.agentTerminal || !rec.worktreeSelector) throw new Error(`${identifier} has no agent terminal; start it with \`sf start ${identifier}\``)
  const agent = d.orca.agentState(rec.worktreeSelector, rec.agentTerminal)
  const tokens = rec.worktreePath ? readTokens(rec.worktreePath) : null
  const seen = turnSeen || agent?.state === 'working' || agent?.state === 'blocked' || agent?.state === 'waiting'
  const obs: Observation = { agent: agent?.state ?? null, contextTokens: tokens, turnSeen: seen }
  const actions = decide(rec, obs, d.cfg)
  rec = d.store.updateTicket(identifier, (t) => ({ ...t, agentState: obs.agent, contextTokens: tokens, sessionId: agent?.sessionId ?? t.sessionId ?? null }))
  let nextSeen = seen
  let finished = false
  for (const a of actions) {
    if (a.kind === 'send') {
      d.orca.send(rec.agentTerminal as string, a.text)
      if (a.waitIdle) d.orca.waitIdle(rec.agentTerminal as string, 10 * 60_000)
    } else if (a.kind === 'start-stage') {
      nextSeen = false
      rec = d.store.updateTicket(identifier, (t) => ({
        ...t,
        stage: a.stage,
        stageDoneThisTurn: false,
        status: 'running',
        stages: { ...t.stages, [a.stage]: { status: 'running', model: a.model, startedAt: d.store.now() } }
      }))
    } else if (a.kind === 'status') {
      rec = d.store.updateTicket(identifier, (t) => ({ ...t, status: a.status }))
    } else {
      finished = true
      d.linear.setState(identifier, d.cfg.pipeline.autoMerge ? d.cfg.linear.states.done : d.cfg.linear.states.review)
      rec = d.store.updateTicket(identifier, (t) => ({ ...t, status: 'done' }))
    }
  }
  if (actions.length) syncSidebar(d, rec)
  return { rec, actions, finished, turnSeen: nextSeen }
}

export interface ConductOptions {
  log: (line: string) => void
  sleep?: (ms: number) => void
  maxTicks?: number
  readTokens?: (cwd: string) => number | null
}

/** Loop until the pipeline finishes or the agent terminal goes away. Returns the final status. */
export function conduct(d: Deps, identifier: string, opts: ConductOptions): TicketStatus {
  const sleep = opts.sleep ?? sleepMs
  let turnSeen = false
  for (let i = 0; opts.maxTicks === undefined || i < opts.maxTicks; i++) {
    const rec = d.store.getTicket(identifier)
    if (!rec || rec.status === 'done' || rec.status === 'closed') return rec?.status ?? 'closed'
    if (rec.agentTerminal && !d.orca.terminalAlive(rec.agentTerminal)) {
      opts.log(`${identifier}: agent terminal closed; conductor stopping`)
      return rec.status
    }
    const r = conductTick(d, identifier, turnSeen, opts.readTokens)
    turnSeen = r.turnSeen
    for (const a of r.actions) opts.log(`${identifier}: ${describe(a)}`)
    if (r.finished) {
      opts.log(`${identifier}: ✅ pipeline complete`)
      if (d.cfg.pipeline.autoStartReady) for (const id of startReady(d, r.rec.projectId)) opts.log(`started ${id}`)
      return 'done'
    }
    sleep(d.cfg.pipeline.pollMs)
  }
  return (d.store.getTicket(identifier) as TicketRecord).status
}

export function describe(a: Action): string {
  if (a.kind === 'send') return `→ ${a.text.split('\n')[0].slice(0, 80)}`
  if (a.kind === 'start-stage') return `▶ stage ${stageDef(a.stage).label} on ${a.model}`
  if (a.kind === 'status') return `status ${a.status}`
  return 'finish'
}
