// The conductor drives one ticket's agent through the pipeline, one stage per agent turn.
// `decide` is pure; `conductTick` applies its actions; `conduct` loops until the ticket ends.
import type { FactoryConfig, StageId } from './config.ts'
import { backgroundTasksForCwd, contextTokensForCwd } from './context.ts'
import { sleepMs } from './exec.ts'
import { startReady, syncSidebar, type Deps } from './factory.ts'
import { isPaused } from './supervisor.ts'
import { projectPaused } from './projectrun.ts'
import { parseQuestion, withHistory } from './question.ts'
import { contextActionBefore, firstStage, modelFor, nextStage, stageDef, stagePrompt } from './pipeline.ts'
import type { TicketRecord } from './state.ts'
import { deriveRunningStatus, type AgentState, type TicketStatus } from './status.ts'

export type Action =
  | { kind: 'compact'; text: string } // summarize the conversation in place
  | { kind: 'relaunch'; model: string; resume: boolean } // restart the agent (new model, or fresh context)
  | { kind: 'start-stage'; stage: StageId; model: string }
  | { kind: 'prompt'; text: string } // submit the stage prompt
  | { kind: 'finish' }
  | { kind: 'status'; status: TicketStatus }

export interface Observation {
  agent: AgentState | null
  contextTokens: number | null
  /** The agent has been seen working since the current stage prompt was sent. */
  turnSeen: boolean
  /** Background subagents/tasks still running: an ended turn is waiting on them, not on a person. */
  backgroundPending?: boolean
  /** How long the agent has been idle; brief idle blips (skill hand-offs) are not questions. */
  doneForMs?: number
}

/**
 * Move the agent into `stage`: compact or start fresh per policy, relaunch on a different model
 * when the stage needs one, then submit the stage prompt.
 */
export function enterStage(rec: TicketRecord, stage: StageId, tokens: number | null, cfg: FactoryConfig): Action[] {
  const model = modelFor(stage, rec, cfg)
  const ctx = rec.stage ? contextActionBefore(stage, tokens, cfg) : 'none'
  const current = rec.launch?.model ?? model
  const out: Action[] = []
  if (ctx === 'compact') out.push({ kind: 'compact', text: `/compact Keep: ticket ${rec.identifier}, its plan, decisions, files changed, open issues. Next stage: ${stageDef(stage).label}.` })
  if (ctx === 'clear' || model !== current) out.push({ kind: 'relaunch', model, resume: ctx !== 'clear' })
  out.push({ kind: 'start-stage', stage, model })
  out.push({ kind: 'prompt', text: stagePrompt(rec.identifier, stage) })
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
  // Before the agent picks up a freshly sent prompt it still reports the previous turn as done;
  // a turn that ended while background work runs is also still working.
  const settled = (obs.doneForMs ?? Infinity) >= cfg.pipeline.questionGraceMs
  const agent = obs.agent === 'done' && (!obs.turnSeen || obs.backgroundPending || !settled) ? 'working' : obs.agent
  const status = deriveRunningStatus(agent, rec.stageDoneThisTurn === true)
  return status === rec.status ? [] : [{ kind: 'status', status }]
}

/** Claude's one-time folder-trust prompt; the factory created this worktree, so it accepts it. */
export const TRUST_PROMPT = /Yes, I trust this folder/

/**
 * Accept the trust prompt if shown, then report whether the agent's TUI is idle and ready for
 * input. Used before the first stage and after every relaunch.
 */
export function agentReady(d: Deps, terminal: string): boolean {
  if (TRUST_PROMPT.test(d.orca.screen(terminal))) {
    d.orca.send(terminal, '\r', false)
    return false
  }
  return d.orca.waitIdle(terminal, 5000)
}

/** Text still sitting unsent in Claude's input box (between the last two horizontal rules). */
export function pendingInput(screen: string): string {
  const lines = screen.split('\n')
  const rules = lines.flatMap((l, i) => (/^\s*─{10,}/.test(l) ? [i] : []))
  if (rules.length < 2) return ''
  const [a, b] = rules.slice(-2)
  return lines
    .slice(a + 1, b)
    .join(' ')
    .replace(/^\s*❯\s?/, '')
    .trim()
}

/** Type a prompt into the agent; if it is still sitting in the input box a moment later, press Enter again. */
export function submitPrompt(d: Deps, term: string, text: string, sleep: (ms: number) => void): void {
  d.orca.send(term, text)
  sleep(3000)
  if (pendingInput(d.orca.screen(term)).includes(text)) d.orca.send(term, '\r', false)
}

/**
 * A conductor (re)started while a stage was mid-flight (ticket restarted, conductor crashed):
 * once the agent is ready, ask it to carry on with that stage. Returns the prompt sent, if any.
 */
export function resumeInterrupted(d: Deps, identifier: string, opts: TickOptions = {}): string | null {
  const sleep = opts.sleep ?? sleepMs
  const rec = d.store.getTicket(identifier)
  if (!rec?.agentTerminal || !rec.worktreeSelector || !rec.stage || rec.stages[rec.stage]?.status !== 'running' || rec.stageDoneThisTurn) return null
  const term = rec.agentTerminal
  // Still busy with the stage (or a prompt is pending): nothing was interrupted.
  const live = d.orca.agentState(rec.worktreeSelector, term)
  if (live && live.state !== 'done') return null
  waitFor(() => agentReady(d, term), opts.waitMs ?? 90_000, sleep)
  const text = stagePrompt(identifier, rec.stage)
  submitPrompt(d, term, text, sleep)
  return text
}

export interface TickOptions {
  readTokens?: (cwd: string) => number | null
  readBackground?: (cwd: string) => string[]
  sleep?: (ms: number) => void
  /** Upper bound for waiting on a relaunch (ms). */
  waitMs?: number
}

/** Poll cond every 500 ms (via sleep) until it holds or waitMs has passed. */
export function waitFor(cond: () => boolean, waitMs: number, sleep: (ms: number) => void): boolean {
  let waited = 0
  while (!cond()) {
    if (waited >= waitMs) return false
    sleep(500)
    waited += 500
  }
  return true
}

export interface TickResult {
  rec: TicketRecord
  actions: Action[]
  finished: boolean
  /** A new stage was due but the supervisor is pausing for usage limits. */
  held?: boolean
}

/** Observe the agent, decide, and apply. turnSeen is tracked by the caller across ticks. */
export function conductTick(d: Deps, identifier: string, turnSeen: boolean, opts: TickOptions = {}): TickResult & { turnSeen: boolean } {
  const readTokens = opts.readTokens ?? contextTokensForCwd
  const sleep = opts.sleep ?? sleepMs
  const waitMs = opts.waitMs ?? 90_000
  let rec = d.store.getTicket(identifier)
  if (!rec?.agentTerminal || !rec.worktreeSelector) throw new Error(`${identifier} has no agent terminal; start it with \`sf start ${identifier}\``)
  const term = rec.agentTerminal
  const agent = d.orca.agentState(rec.worktreeSelector, term)
  if (!agent && !rec.stage && !agentReady(d, term)) return { rec, actions: [], finished: false, turnSeen }
  const tokens = rec.worktreePath ? readTokens(rec.worktreePath) : null
  const background = rec.worktreePath ? (opts.readBackground ?? backgroundTasksForCwd)(rec.worktreePath) : []
  const seen = turnSeen || agent?.state === 'working' || agent?.state === 'blocked' || agent?.state === 'waiting'
  const now = d.store.now()
  const doneAt = agent?.state === 'done' ? (rec.agentDoneAt ?? now) : null
  const obs: Observation = { agent: agent?.state ?? null, contextTokens: tokens, turnSeen: seen, backgroundPending: background.length > 0, doneForMs: doneAt === null ? 0 : now - doneAt }
  let actions = decide(rec, obs, d.cfg)
  // While the supervisor is pausing for usage limits, do not open a new stage (that is a new burst
  // of API calls); finishing the pipeline and status changes still go through.
  const held = actions.some((a) => a.kind === 'start-stage') && (isPaused(d, now) || projectPaused(d, rec.projectId))
  if (held) actions = []
  rec = d.store.updateTicket(identifier, (t) => ({ ...t, conductorBeat: now, agentState: obs.agent, agentDoneAt: doneAt, contextTokens: tokens, sessionId: agent?.sessionId ?? t.sessionId ?? null }))
  let nextSeen = seen
  let finished = false
  for (const a of actions) {
    if (a.kind === 'compact') {
      d.orca.send(term, a.text)
      d.orca.waitIdle(term, 10 * 60_000)
    } else if (a.kind === 'relaunch') {
      const seq = (rec.launch?.seq ?? 0) + 1
      rec = d.store.updateTicket(identifier, (t) => ({ ...t, launch: { model: a.model, resume: a.resume, seq } }))
      d.orca.send(term, '/exit')
      // `sf agent` in the pane notices the new seq when Claude exits and starts the next one.
      waitFor(() => d.store.getTicket(identifier)?.agentSeq === seq, waitMs, sleep)
      sleep(1500)
      waitFor(() => agentReady(d, term), waitMs, sleep)
    } else if (a.kind === 'start-stage') {
      nextSeen = false
      rec = d.store.updateTicket(identifier, (t) => ({
        ...withHistory(t, { at: d.store.now(), stage: a.stage, event: 'start', model: a.model }),
        question: null,
        stage: a.stage,
        stageDoneThisTurn: false,
        status: 'running',
        stages: { ...t.stages, [a.stage]: { status: 'running', model: a.model, startedAt: d.store.now() } }
      }))
    } else if (a.kind === 'prompt') {
      submitPrompt(d, term, a.text, sleep)
    } else if (a.kind === 'status') {
      // Waiting on a person: capture what is being asked for the decision panel.
      const question = a.status === 'needs_input' ? parseQuestion(d.orca.screen(term), d.orca.lastMessage(rec.worktreeSelector as string), d.store.now()) : null
      rec = d.store.updateTicket(identifier, (t) => {
        const base = { ...t, status: a.status, question }
        return a.status === 'needs_input' ? withHistory(base, { at: d.store.now(), stage: t.stage as StageId, event: 'needs-input', note: question?.prompt.split('\n')[0].slice(0, 200) }) : base
      })
    } else {
      finished = true
      d.linear.setState(identifier, d.cfg.pipeline.autoMerge ? d.cfg.linear.states.done : d.cfg.linear.states.review)
      rec = d.store.updateTicket(identifier, (t) => ({ ...t, status: 'done' }))
    }
  }
  if (actions.length) syncSidebar(d, rec)
  return { rec, actions, finished, held, turnSeen: nextSeen }
}

export interface ConductOptions extends TickOptions {
  log: (line: string) => void
  maxTicks?: number
  /** Whether a process id is alive (single-conductor guard). */
  pidAlive?: (pid: number) => boolean
  pid?: number
}

export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Loop until the pipeline finishes or the agent terminal goes away. Returns the final status. */
export function conduct(d: Deps, identifier: string, opts: ConductOptions): TicketStatus {
  const sleep = opts.sleep ?? sleepMs
  const me = opts.pid ?? process.pid
  const other = d.store.getTicket(identifier)?.conductorPid
  if (other && other !== me && (opts.pidAlive ?? pidAlive)(other)) {
    opts.log(`${identifier}: another conductor (pid ${other}) is already running; exiting`)
    return (d.store.getTicket(identifier) as TicketRecord).status
  }
  if (d.store.getTicket(identifier)) d.store.updateTicket(identifier, (t) => ({ ...t, conductorPid: me }))
  let turnSeen = false
  let wasHeld = false
  for (let i = 0; opts.maxTicks === undefined || i < opts.maxTicks; i++) {
    const rec = d.store.getTicket(identifier)
    if (!rec || rec.status === 'done' || rec.status === 'closed') return rec?.status ?? 'closed'
    if (rec.agentTerminal && !d.orca.terminalAlive(rec.agentTerminal)) {
      opts.log(`${identifier}: agent terminal closed; conductor stopping`)
      return rec.status
    }
    const resumed = i === 0 ? resumeInterrupted(d, identifier, opts) : null
    if (resumed) opts.log(`${identifier}: resumed interrupted stage → ${resumed}`)
    const r = conductTick(d, identifier, turnSeen, opts)
    if (r.held && !wasHeld) opts.log(`${identifier}: next stage waiting — supervisor paused for usage limits`)
    if (!r.held && wasHeld && r.actions.length) opts.log(`${identifier}: supervisor resumed; continuing`)
    wasHeld = r.held === true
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
  if (a.kind === 'compact') return '→ /compact'
  if (a.kind === 'relaunch') return `↻ relaunch on ${a.model}${a.resume ? '' : ' (fresh context)'}`
  if (a.kind === 'prompt') return `→ ${a.text}`
  if (a.kind === 'start-stage') return `▶ stage ${stageDef(a.stage).label} on ${a.model}`
  if (a.kind === 'status') return `status ${a.status}`
  return 'finish'
}
