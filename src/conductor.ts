// The conductor drives one ticket's agent through the pipeline, one stage per agent turn.
// `decide` is pure; `conductTick` applies its actions; `conduct` loops until the ticket ends.
import { autoAnswer } from './autonomy.ts'
import { LEAN_SKIP, type FactoryConfig, type StageId } from './config.ts'
import { backgroundTasksForCwd, contextTokensForCwd } from './context.ts'
import { sleepMs } from './exec.ts'
import { agentSettings, tuned } from './agentsettings.ts'
import { writeHandoffNote } from './handoff.ts'
import { autoCloseTicket, reportStage, startReady, syncSidebar, type Deps } from './factory.ts'
import { mergePr } from './prflow.ts'
import { isPaused } from './supervisor.ts'
import { projectPaused } from './projectrun.ts'
import { parseQuestion, withHistory } from './question.ts'
import { contextActionBefore, firstStage, nextStage, stageDef } from './pipeline.ts'
import { chooseProvider, providerModel, providerPrompt, providerState, spillProvider, spreadProvider, unavailableReason, type ProviderId } from './providers.ts'
import type { TicketRecord } from './state.ts'
import { deriveRunningStatus, type AgentState, type TicketStatus } from './status.ts'

export type Action =
  | { kind: 'compact'; text: string } // summarize the conversation in place
  | { kind: 'relaunch'; model: string; resume: boolean; provider: ProviderId } // restart the agent (new provider/model, or fresh context)
  | { kind: 'start-stage'; stage: StageId; model: string; provider?: ProviderId }
  | { kind: 'prompt'; text: string } // submit the stage prompt
  | { kind: 'merge' } // the factory merges the ticket's PR into main itself (no agent turn)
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
  /** Provider the ticket should run on (computed only before its first stage). */
  provider?: ProviderId
}

/**
 * Move the agent into `stage`: pick its provider and model, compact or start fresh per policy,
 * relaunch when the provider/model changes, then submit the stage prompt. Switching provider
 * starts a fresh session with a hand-off prompt.
 */
export function enterStage(rec: TicketRecord, stage: StageId, tokens: number | null, cfg: FactoryConfig, next: ProviderId | undefined = undefined, factoryRoot = ''): Action[] {
  // Merging is done by the factory, not an agent: no relaunch, compaction or prompt.
  if (stage === 'merge') return [{ kind: 'start-stage', stage, model: rec.launch?.model ?? '', provider: rec.launch?.provider ?? 'claude' }, { kind: 'merge' }]
  const current = rec.launch?.provider ?? 'claude'
  const provider = next ?? current
  const switching = provider !== current
  const model = providerModel(cfg, provider, stage, rec) ?? ''
  const ctx = rec.stage && !switching ? contextActionBefore(stage, tokens, cfg) : 'none'
  const out: Action[] = []
  if (ctx === 'compact' && provider === 'claude') out.push({ kind: 'compact', text: `/compact Keep: ticket ${rec.identifier}, its plan, decisions, files changed, open issues. Next stage: ${stageDef(stage).label}.` })
  if (switching || ctx === 'clear' || model !== (rec.launch?.model ?? model)) out.push({ kind: 'relaunch', model, resume: !switching && ctx !== 'clear', provider })
  out.push({ kind: 'start-stage', stage, model, provider })
  out.push({ kind: 'prompt', text: providerPrompt(provider, rec.identifier, stage, factoryRoot, switching && Boolean(rec.stage), undefined, cfg) })
  return out
}

export function decide(rec: TicketRecord, obs: Observation, cfg: FactoryConfig, factoryRoot = ''): Action[] {
  if (rec.status === 'done' || rec.status === 'closed') return []
  if (!rec.stage) return enterStage(rec, firstStage(), obs.contextTokens, cfg, obs.provider, factoryRoot)
  const run = rec.stages[rec.stage]
  if (run?.status === 'failed') return rec.status === 'failed' ? [] : [{ kind: 'status', status: 'failed' }]
  if (run?.status === 'done' && rec.stageDoneThisTurn && obs.agent === 'done') {
    const next = nextStage(rec.stage, cfg)
    return next ? enterStage(rec, next, obs.contextTokens, cfg, obs.provider, factoryRoot) : [{ kind: 'finish' }]
  }
  // Before the agent picks up a freshly sent prompt it still reports the previous turn as done;
  // a turn that ended while background work runs is also still working.
  const settled = (obs.doneForMs ?? Infinity) >= cfg.pipeline.questionGraceMs
  const agent = obs.agent === 'done' && (!obs.turnSeen || obs.backgroundPending || !settled) ? 'working' : obs.agent
  const status = deriveRunningStatus(agent, rec.stageDoneThisTurn === true)
  return status === rec.status ? [] : [{ kind: 'status', status }]
}

/** Claude's and Codex's one-time folder-trust prompts; the factory created this worktree, so it accepts them. */
export const TRUST_PROMPT = /Yes, I trust this folder|Trust and continue/

/**
 * What to press on Claude's folder-trust prompt: Enter only while "Yes, I trust this folder" is
 * selected, otherwise move the selection down (one variant defaults to "No, exit" — Enter there
 * would quit the agent). null when no trust prompt is showing. Pure.
 */
export function trustKey(screen: string): '\r' | '\x1b[B' | null {
  if (!TRUST_PROMPT.test(screen)) return null
  // Claude marks the selected option with ❯, Codex with ›.
  const selected = screen.split('\n').find((l) => /^\s*[❯›]/.test(l)) ?? ''
  return TRUST_PROMPT.test(selected) ? '\r' : '\x1b[B'
}

/** Claude's "usage limit has reset · Press enter to continue" prompt after a rate-limit wait. */
export const USAGE_RESET_PROMPT = /usage limit has reset[\s\S]*Press enter to continue/i

/** The key that unblocks a blocking prompt the factory may answer (folder trust, usage reset). Pure. */
export function unblockKey(screen: string): '\r' | '\x1b[B' | null {
  return trustKey(screen) ?? (USAGE_RESET_PROMPT.test(screen) ? '\r' : null)
}

/** Answer a trust or usage-reset prompt one key at a time; true while one is showing. */
export function acceptTrust(d: Deps, terminal: string): boolean {
  const key = unblockKey(d.orca.screen(terminal))
  if (key) d.orca.send(terminal, key, false)
  return key !== null
}

/**
 * Accept the trust prompt if shown, then report whether the agent's TUI is idle and ready for
 * input. Used before the first stage and after every relaunch.
 */
export function agentReady(d: Deps, terminal: string): boolean {
  if (acceptTrust(d, terminal)) return false
  return d.orca.waitIdle(terminal, 5000)
}

/**
 * Text still sitting unsent in the agent's input box: Claude's sits between the last two
 * horizontal rules; Codex's is the last `›` line plus its wrapped continuation lines.
 */
export function pendingInput(screen: string): string {
  const lines = screen.split('\n')
  const rules = lines.flatMap((l, i) => (/^\s*─{10,}/.test(l) ? [i] : []))
  if (rules.length >= 2) {
    const [a, b] = rules.slice(-2)
    return lines
      .slice(a + 1, b)
      .join(' ')
      .replace(/^\s*❯\s?/, '')
      .trim()
  }
  const at = lines.findLastIndex((l) => /^\s*›\s/.test(l))
  if (at < 0) return ''
  const rest = lines.slice(at + 1)
  const end = rest.findIndex((l) => !/^\s{2,}\S/.test(l))
  return [lines[at].replace(/^\s*›\s?/, ''), ...rest.slice(0, end < 0 ? rest.length : end)].map((l) => l.trim()).join(' ').trim()
}

const squash = (s: string): string => s.replace(/\s+/g, ' ').trim()

/** Type a prompt into the agent; if it is still sitting in the input box a moment later, press Enter again. */
export function submitPrompt(d: Deps, term: string, text: string, sleep: (ms: number) => void): void {
  d.orca.send(term, text)
  sleep(3000)
  // Wrapping changes spacing (and Codex drops backticks), so compare a squashed prefix.
  const head = squash(text).replace(/`/g, '').slice(0, 60)
  const left = d.orca.draft(term) || pendingInput(d.orca.screen(term))
  if (squash(left).replace(/`/g, '').includes(head)) d.orca.send(term, '\r', false)
}

/**
 * A conductor (re)started while a stage was mid-flight (ticket restarted, conductor crashed):
 * once the agent is ready, ask it to carry on with that stage. Returns the prompt sent, if any.
 */
export function resumeInterrupted(d: Deps, identifier: string, opts: TickOptions = {}): string | null {
  const sleep = opts.sleep ?? sleepMs
  const rec = d.store.getTicket(identifier)
  if (!rec?.agentTerminal || !rec.worktreeSelector || rec.pendingPrompt || rec.deferredAt || !rec.stage || rec.stages[rec.stage]?.status !== 'running' || rec.stageDoneThisTurn) return null
  const term = rec.agentTerminal
  // Still busy with the stage (or a prompt is pending): nothing was interrupted.
  const live = d.orca.agentState(rec.worktreeSelector, term)
  if (live && live.state !== 'done') return null
  waitFor(() => agentReady(d, term), opts.waitMs ?? 90_000, sleep)
  const text = providerPrompt(rec.launch?.provider ?? 'claude', identifier, rec.stage, d.factoryRoot, false, undefined, d.cfg)
  submitPrompt(d, term, text, sleep)
  return text
}

export interface TickOptions {
  /** Provider state for failover decisions (tests inject it). */
  providers?: (d: Deps) => import('./providers.ts').ProviderState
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
  /** A new stage was due but the project or the supervisor is paused. */
  held?: boolean
  heldBy?: string | null
}

/** Observe the agent, decide, and apply. turnSeen is tracked by the caller across ticks. */
export function conductTick(base: Deps, identifier: string, turnSeen: boolean, opts: TickOptions = {}): TickResult & { turnSeen: boolean } {
  const d = tuned(base)
  const readTokens = opts.readTokens ?? contextTokensForCwd
  const sleep = opts.sleep ?? sleepMs
  const waitMs = opts.waitMs ?? 90_000
  let rec = d.store.getTicket(identifier)
  if (!rec?.agentTerminal || !rec.worktreeSelector) throw new Error(`${identifier} has no agent terminal; start it with \`sf start ${identifier}\``)
  // Parked by the memory guard: keep beating, start nothing and answer nothing until it is resumed.
  if (rec.deferredAt) return { rec: d.store.updateTicket(identifier, (t) => ({ ...t, conductorBeat: d.store.now() })), actions: [], finished: false, turnSeen, held: true, heldBy: 'memory nearly full' }
  const term = rec.agentTerminal
  const agent = d.orca.agentState(rec.worktreeSelector, term)
  if (!agent && !rec.stage && !agentReady(d, term)) return { rec, actions: [], finished: false, turnSeen }
  const tokens = rec.worktreePath ? readTokens(rec.worktreePath) : null
  const background = rec.worktreePath ? (opts.readBackground ?? backgroundTasksForCwd)(rec.worktreePath) : []
  const seen = turnSeen || agent?.state === 'working' || agent?.state === 'blocked' || agent?.state === 'waiting'
  const now = d.store.now()
  // A relaunched agent (e.g. a resumed Codex session) reports nothing to Orca until its next turn.
  // When it has already reported the stage done, an idle pane is enough to move on.
  const reported = Boolean(rec.stage && rec.stages[rec.stage]?.status === 'done' && rec.stageDoneThisTurn)
  const state = agent?.state ?? (reported && d.orca.waitIdle(term, 2000) ? 'done' : null)
  const doneAt = state === 'done' ? (rec.agentDoneAt ?? now) : null
  const obs: Observation = { agent: state, contextTokens: tokens, turnSeen: seen, backgroundPending: background.length > 0, doneForMs: doneAt === null ? 0 : now - doneAt }
  // A prompt queued by the supervisor for a freshly relaunched agent goes in once it is ready.
  if (rec.pendingPrompt && agent?.state !== 'working' && agentReady(d, term)) {
    submitPrompt(d, term, rec.pendingPrompt, sleep)
    rec = d.store.updateTicket(identifier, (t) => ({ ...t, pendingPrompt: null }))
    return { rec, actions: [], finished: false, turnSeen: false }
  }
  // A stage prompt still sitting unsent (the CLI was not ready for the Enter) is submitted again.
  if (rec.stage && rec.stages[rec.stage]?.status === 'running' && !rec.stageDoneThisTurn && agent?.state !== 'working') {
    const left = d.orca.draft(term)
    // The current stage only: Claude also shows its suggestion for the next command here.
    if (left.includes('sf-stage') && left.includes(identifier) && new RegExp(`(^|[\\s"])${rec.stage}($|[\\s"])`).test(left)) {
      d.orca.send(term, '\r', false)
      return { rec, actions: [], finished: false, turnSeen }
    }
  }
  // A ticket's provider is chosen once, before its first stage; usage limits move later tickets only.
  // New tickets carry on round the cycle from the agent the last new ticket got, and overflow to
  // the next one while that agent is full.
  let cycleAt: ProviderId | null = null
  if (!rec.stage) {
    const state = (opts.providers ?? providerState)(d)
    const last = d.store.getDoc<{ provider: ProviderId }>('rotation')?.provider
    cycleAt = chooseProvider(d.cfg, state, last ?? d.cfg.providers.order[0], now)
    const load: Partial<Record<ProviderId, number>> = {}
    for (const t of d.store.listTickets()) {
      if (t.identifier === identifier || !t.stage || (t.status !== 'running' && t.status !== 'needs_input')) continue
      const p = t.launch?.provider ?? 'claude'
      load[p] = (load[p] ?? 0) + 1
    }
    const pin = agentSettings(d).pins[identifier]
    if (pin && unavailableReason(d.cfg, pin, state, now) === null) {
      obs.provider = pin
      cycleAt = null
    } else if (d.cfg.providers.strategy === 'spread') {
      cycleAt = obs.provider = spreadProvider(d.cfg, state, last ?? d.cfg.providers.order.at(-1)!, load, now)
    } else obs.provider = spillProvider(d.cfg, state, cycleAt, load, now)
  }
  const lean = d.store.getProject(rec.projectId)?.lean
  const ticketCfg = lean ? { ...d.cfg, pipeline: { ...d.cfg.pipeline, skipStages: [...LEAN_SKIP] } } : d.cfg
  let actions = decide(rec, obs, ticketCfg, d.factoryRoot)
  // While the supervisor is pausing for usage limits, do not open a new stage (that is a new burst
  // of API calls); finishing the pipeline and status changes still go through.
  const wantsStage = actions.some((a) => a.kind === 'start-stage')
  // A ticket whose own provider hit its limit waits for the reset rather than changing agent.
  const limitedUntil = d.store.getDoc<{ providerLimits?: Partial<Record<ProviderId, number>> }>('supervisor')?.providerLimits?.[rec.launch?.provider ?? 'claude'] ?? 0
  const waiting = Boolean(rec.stage) && limitedUntil > now
  const heldBy = !wantsStage ? null : projectPaused(d, rec.projectId) ? 'project paused' : isPaused(d, now) ? 'supervisor paused for usage limits' : waiting ? 'agent rate limited' : null
  const held = heldBy !== null
  if (held) actions = []
  // A turn cut short by a usage limit is not a question: nobody, person or factory, answers it.
  else if (waiting) actions = actions.filter((a) => !(a.kind === 'status' && a.status === 'needs_input'))
  if (!held && cycleAt) d.store.putDoc('rotation', { provider: cycleAt })
  rec = d.store.updateTicket(identifier, (t) => ({ ...t, conductorBeat: now, agentState: obs.agent, agentDoneAt: doneAt, contextTokens: tokens, sessionId: agent?.sessionId ?? t.sessionId ?? null }))
  let nextSeen = seen
  let finished = false
  for (const a of actions) {
    if (a.kind === 'compact') {
      d.orca.send(term, a.text)
      d.orca.waitIdle(term, 10 * 60_000)
    } else if (a.kind === 'relaunch') {
      const seq = (rec.launch?.seq ?? 0) + 1
      const from = rec.launch?.provider ?? 'claude'
      rec = d.store.updateTicket(identifier, (t) => {
        const next = { ...t, launch: { provider: a.provider, model: a.model, resume: a.resume, seq } }
        return a.provider !== from ? withHistory(next, { at: now, stage: t.stage ?? null, event: 'switch', provider: a.provider, model: a.model || undefined, note: `${from} → ${a.provider}` }) : next
      })
      d.orca.send(term, '/exit')
      // `sf agent` in the pane notices the new seq when Claude exits and starts the next one.
      waitFor(() => d.store.getTicket(identifier)?.agentSeq === seq, waitMs, sleep)
      sleep(1500)
      waitFor(() => agentReady(d, term), waitMs, sleep)
    } else if (a.kind === 'start-stage') {
      nextSeen = false
      rec = d.store.updateTicket(identifier, (t) => ({
        ...withHistory(t, { at: d.store.now(), stage: a.stage, event: 'start', model: a.model || undefined, provider: a.provider }),
        question: null,
        stage: a.stage,
        stageDoneThisTurn: false,
        status: 'running',
        stages: { ...t.stages, [a.stage]: { status: 'running', model: a.model || undefined, provider: a.provider, startedAt: d.store.now() } }
      }))
    } else if (a.kind === 'prompt') {
      writeHandoffNote(d, rec)
      submitPrompt(d, term, a.text, sleep)
    } else if (a.kind === 'merge') {
      // On failure (e.g. conflicts) the stage fails; the supervisor's retry asks the agent to merge
      // main into the branch, and the merge runs again when the pipeline finishes.
      try {
        const m = mergePr(d, identifier, sleep)
        rec = reportStage(d, identifier, 'merge', 'done', m.already ? `PR already merged: ${m.url}` : `merged into ${d.cfg.github.baseBranch}: ${m.url}`)
      } catch (e) {
        rec = reportStage(d, identifier, 'merge', 'fail', (e as Error).message)
      }
    } else if (a.kind === 'status') {
      // Waiting on a person: capture what is being asked for the decision panel.
      rec = d.store.updateTicket(identifier, (t) => {
        // A design question the agent raised with `sf ask` is already recorded (and may have landed
        // just now): keep it as it is.
        const design = a.status === 'needs_input' && t.question?.kind === 'design'
        const question = design ? t.question : a.status === 'needs_input' ? parseQuestion(d.orca.screen(term), d.orca.lastMessage(t.worktreeSelector as string), d.store.now()) : null
        const base = { ...t, status: a.status, question }
        if (design) return base
        return a.status === 'needs_input' ? withHistory(base, { at: d.store.now(), stage: t.stage as StageId, event: 'needs-input', note: question?.prompt.split('\n')[0].slice(0, 200) }) : base
      })
    } else {
      // The merge stage may have been finished by an agent fixing conflicts: make sure it merged.
      if (d.cfg.pipeline.autoMerge && rec.prUrl) {
        try {
          mergePr(d, identifier, sleep)
        } catch (e) {
          rec = reportStage(d, identifier, 'merge', 'fail', (e as Error).message)
          continue
        }
      }
      finished = true
      d.linear.setState(identifier, d.cfg.pipeline.autoMerge ? d.cfg.linear.states.done : d.cfg.linear.states.review)
      rec = d.store.updateTicket(identifier, (t) => ({ ...t, status: 'done' }))
    }
  }
  if (actions.length) syncSidebar(d, rec)
  // Includes tickets that were already waiting. The next turn has to be seen working again before
  // an idle pane can count as another question.
  if (autoAnswer(d, rec)) {
    rec = d.store.updateTicket(identifier, (t) => ({ ...t, agentDoneAt: null }))
    syncSidebar(d, rec)
    nextSeen = false
  }
  return { rec, actions, finished, held, heldBy, turnSeen: nextSeen }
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
    if (r.held && !wasHeld) opts.log(`${identifier}: next stage waiting — ${r.heldBy}`)
    if (!r.held && wasHeld && r.actions.length) opts.log(`${identifier}: supervisor resumed; continuing`)
    wasHeld = r.held === true
    turnSeen = r.turnSeen
    for (const a of r.actions) opts.log(`${identifier}: ${describe(a)}`)
    if (r.finished) {
      opts.log(`${identifier}: ✅ pipeline complete`)
      if (d.cfg.pipeline.autoStartReady) for (const id of startReady(d, r.rec.projectId)) opts.log(`started ${id}`)
      if (d.cfg.pipeline.autoClose) {
        opts.log(`${identifier}: closing the agent pane; the workspace is removed if all of its work is on GitHub`)
        // Removing the workspace ends this conductor's own pane, so it is the last thing done.
        if (autoCloseTicket(d, identifier) === 'removed') return 'closed'
        opts.log(`${identifier}: workspace kept — it has work that is not on GitHub (sf close ${identifier} removes it)`)
      }
      return 'done'
    }
    sleep(d.cfg.pipeline.pollMs)
  }
  return (d.store.getTicket(identifier) as TicketRecord).status
}

export function describe(a: Action): string {
  if (a.kind === 'compact') return '→ /compact'
  if (a.kind === 'relaunch') return `↻ relaunch on ${a.provider !== 'claude' ? `${a.provider} ` : ''}${a.model || 'default model'}${a.resume ? '' : ' (fresh context)'}`
  if (a.kind === 'prompt') return `→ ${a.text}`
  if (a.kind === 'start-stage') return `▶ stage ${stageDef(a.stage).label} on ${a.provider && a.provider !== 'claude' ? `${a.provider} ` : ''}${a.model || 'default model'}`
  if (a.kind === 'status') return `status ${a.status}`
  if (a.kind === 'merge') return '⇢ merge PR into main'
  return 'finish'
}
