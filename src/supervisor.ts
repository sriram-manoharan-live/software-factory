// The supervisor watches every ticket and agent across projects. It caps concurrent agents,
// throttles before Claude usage limits are hit, pauses after a rate limit, starts ready
// tickets as slots free up, and repairs what it can: dead agents, stale conductors, failed
// stages (bounded retries) and agents parked on a rate-limit error. Its status is written to
// <state>/supervisor.json for the Action Center and plugin.
import { appendLog } from './heal.ts'
import { interactive } from './autonomy.ts'
import { acceptTrust, pidAlive, USAGE_RESET_PROMPT } from './conductor.ts'
import type { StageId } from './config.ts'
import { tuned } from './agentsettings.ts'
import { writeProgress } from './progress.ts'
import { apiErrorForCwd, codexLimitForCwd, rateLimitForCwd, resetTimeFrom, type RateLimitHit } from './context.ts'
import { spawn } from 'node:child_process'
import { sleepMs } from './exec.ts'
import { candidates, gb, leftoverRuns, listProcs, processFolders, readMemory, realKill, stopRun, testRuns, type Kill, type MemoryReading } from './memory.ts'
import { pathSelector, type Orca, type Usage } from './orca.ts'
import { ACTIVE, projectView, reportStage, sfCommand, startTicket, syncSidebar, type Deps } from './factory.ts'
import { mergePr } from './prflow.ts'
import { chooseProvider, fallbackAvailable, PROVIDER_LABEL, providerPrompt, providerState, unavailableReason, type ProviderId, type ProviderState } from './providers.ts'
import { handoff } from './handoff.ts'
import { advance } from './projectrun.ts'
import { withHistory } from './question.ts'
import { stageDef, stagePrompt } from './pipeline.ts'
import type { LaunchSpec, TicketRecord } from './state.ts'
import type { TicketStatus } from './status.ts'

export interface SupervisorEvent {
  at: number
  kind: 'started' | 'restarted-agent' | 'restarted-conductor' | 'retry' | 'gave-up' | 'rate-limited' | 'switched-provider' | 'resumed' | 'api-error-retry' | 'trusted-folder' | 'paused' | 'unpaused' | 'cleaned-up' | 'deferred' | 'undeferred' | 'error'
  ticket?: string
  project?: string
  message: string
}

export interface AgentRow {
  id: string
  project: string
  title: string
  status: TicketStatus
  stage: string | null
  stageLabel: string | null
  agentState: string | null
  provider: string
  model: string | null
  retries: number
  contextTokens: number | null
}

export interface SupervisorStatus {
  pid: number
  startedAt: number
  beat: number
  /** Last time a tick finished a step; the watchdog counts it as alive while a long tick works. */
  progressAt?: number
  maxAgents: number
  active: number
  queue: string[]
  paused: boolean
  pauseReason: string | null
  pauseUntil: number | null
  usage: Usage | null
  agents: AgentRow[]
  events: SupervisorEvent[]
  lastStartAt: number | null
  /** How full memory was at this tick (null when it cannot be read). */
  memory?: MemoryReading | null
  /** Tickets parked by the memory guard, oldest first. */
  deferred?: string[]
  /** Last time the guard parked or resumed a ticket. */
  memoryActionAt?: number | null
  /** Processes asked to stop last tick; still there next tick, they are forced. */
  stopping?: number[]
  /** When every ticket's Orca board status was last re-asserted (see BOARD_RESYNC_MS). */
  boardSyncAt?: number | null
  /** Providers that hit a rate limit, and when it lifts (conductors avoid them). */
  providerLimits: Partial<Record<ProviderId, number>>
  /** Each provider in failover order: installed, usage, and why it cannot take work (or null). */
  providers: { id: ProviderId; installed: boolean; pct: number | null; unavailable: string | null }[]
}

/** How often the supervisor re-asserts every ticket's Orca board status. */
export const BOARD_RESYNC_MS = 5 * 60_000

export interface SupervisorSettings {
  maxAgents?: number
  autoStart?: boolean
}

export function settings(d: Deps): Required<SupervisorSettings> {
  const s = d.store.getDoc<SupervisorSettings>('supervisor-settings') ?? {}
  return { maxAgents: s.maxAgents ?? d.cfg.supervisor.maxAgents, autoStart: s.autoStart ?? d.cfg.supervisor.autoStart }
}

export function setSettings(d: Deps, patch: SupervisorSettings): Required<SupervisorSettings> {
  if (patch.maxAgents !== undefined && !(Number.isInteger(patch.maxAgents) && patch.maxAgents >= 1 && patch.maxAgents <= 32)) {
    throw new Error('maxAgents must be an integer 1..32')
  }
  const cur = d.store.getDoc<SupervisorSettings>('supervisor-settings') ?? {}
  d.store.putDoc('supervisor-settings', { ...cur, ...patch })
  return settings(d)
}

export function activeTickets(d: Deps): TicketRecord[] {
  return d.store.listTickets().filter((t) => ACTIVE.includes(t.status) && t.agentTerminal)
}

/**
 * Why new work should wait right now, or null. Pure. While another provider can take over,
 * Claude's own usage does not pause anything: new tickets start on that provider instead.
 */
export function throttle(usage: Usage | null, cooldownUntil: number | null, now: number, cfg: Deps['cfg'], fallback = false): { reason: string; until: number | null } | null {
  if (cooldownUntil !== null && cooldownUntil > now) return { reason: 'rate limit hit; cooling down', until: cooldownUntil }
  if (fallback) return null
  if (usage?.weeklyPct != null && usage.weeklyPct >= cfg.supervisor.weeklyPausePct) return { reason: `weekly usage ${usage.weeklyPct}% ≥ ${cfg.supervisor.weeklyPausePct}%`, until: usage.weeklyResetsAt }
  if (usage?.sessionPct != null && usage.sessionPct >= cfg.supervisor.sessionPausePct) return { reason: `session usage ${usage.sessionPct}% ≥ ${cfg.supervisor.sessionPausePct}%`, until: usage.sessionResetsAt }
  return null
}

/** Whether conductors should hold off starting new stages (read by every conductor tick). */
export function isPaused(d: Deps, now: number): boolean {
  const s = d.store.getDoc<SupervisorStatus>('supervisor')
  // A supervisor that stopped beating long ago no longer speaks for the current state.
  if (!s?.paused || now - s.beat > 10 * d.cfg.supervisor.tickMs) return false
  return s.pauseUntil === null || s.pauseUntil > now
}

/** The conductor process in its pane has ended (normal exit, crash, or shell prompt back). */
/** `sf agent` printed its exit line and the pane is back at a shell prompt. Pure. */
export function agentLoopEnded(screen: string): boolean {
  const lines = screen.split('\n').map((l) => l.trimEnd()).filter(Boolean)
  const at = lines.findLastIndex((l) => /agent exited after \d+ launch/.test(l))
  return at >= 0 && lines.slice(at + 1).every((l) => /[%$#]\s*$/.test(l))
}

export const CONDUCTOR_ENDED = /(conductor for \S+ exited|^sf: |[%$#]\s*$)/

export interface TickOptions {
  /** Provider state for failover (tests inject it). */
  providers?: (d: Deps) => ProviderState
  now?: () => number
  readRateLimit?: (cwd: string) => RateLimitHit | null
  /** Whether a process id is alive (a conductor process still running is not restarted). */
  pidAlive?: (pid: number) => boolean
  readApiError?: (cwd: string) => RateLimitHit | null
  kill?: Kill
  readCodexLimit?: (cwd: string) => (RateLimitHit & { until: number | null }) | null
}

export interface TickReport {
  status: SupervisorStatus
  events: SupervisorEvent[]
}

/** How long one tick trusts a terminal's alive/screen read (Orca calls take seconds under load). */
export const TERMINAL_MEMO_MS = 10_000
/** How long one `terminal list` answers alive checks within a tick. */
export const TERMINAL_LIST_MS = 60_000

/**
 * An Orca whose terminalAlive/screen answers are reused for a few seconds: a tick checks each
 * ticket's panes several times (pane gone, loop ended, usage prompt, trust prompt), and each read
 * is a CLI call. Typing into a terminal forgets what was read from it.
 */
export function memoTerminals(o: Orca, clock: () => number = Date.now, ttlMs = TERMINAL_MEMO_MS, listMs = TERMINAL_LIST_MS): Orca {
  const alive = new Map<string, { at: number; v: boolean }>()
  const screens = new Map<string, { at: number; v: string }>()
  const memo = <T>(m: Map<string, { at: number; v: T }>, h: string, read: () => T): T => {
    const hit = m.get(h)
    if (hit && clock() - hit.at < ttlMs) return hit.v
    const v = read()
    m.set(h, { at: clock(), v })
    return v
  }
  // One `terminal list` answers every alive check; if the list call fails, each terminal is
  // asked on its own.
  let listed: { at: number; states: Map<string, boolean> | null } | null = null
  const created = new Set<string>()
  const fromList = (h: string): boolean => {
    if (!listed || clock() - listed.at >= listMs) {
      let states: Map<string, boolean> | null = null
      try {
        states = o.terminalStates()
      } catch {
        // fall back to per-terminal reads
      }
      listed = { at: clock(), states }
    }
    if (!listed.states) return o.terminalAlive(h)
    // The list includes exited terminals, so a handle it lacks is gone, unless it was created
    // after the list was read: ask for that one directly.
    return listed.states.get(h) ?? (created.has(h) ? o.terminalAlive(h) : false)
  }
  const m = Object.create(o) as Orca
  m.terminalAlive = (h) => memo(alive, h, () => fromList(h))
  m.screen = (h) => memo(screens, h, () => o.screen(h))
  m.createTerminal = (...args) => {
    listed = null
    const h = o.createTerminal(...args)
    created.add(h)
    return h
  }
  m.send = (h, text, enter) => {
    alive.delete(h)
    screens.delete(h)
    listed = null
    return o.send(h, text, enter)
  }
  return m
}

export function superviseTick(base: Deps, opts: TickOptions = {}): TickReport {
  const tunedDeps = tuned(base)
  const d = { ...tunedDeps, orca: memoTerminals(tunedDeps.orca) }
  const now = (opts.now ?? Date.now)()
  const readRateLimit = opts.readRateLimit ?? rateLimitForCwd
  const prev = d.store.getDoc<SupervisorStatus>('supervisor')
  const conf = settings(d)
  const events: SupervisorEvent[] = []
  const ev = (e: Omit<SupervisorEvent, 'at'>) => {
    events.push({ at: now, ...e })
    const pid = e.project ?? (e.ticket ? d.store.getTicket(e.ticket)?.projectId : undefined)
    if (pid) appendLog(d, pid, `supervisor:${e.kind}`, e.message)
  }
  // Recomputed every tick from live rate-limit hits (a hit stays the agent's latest turn until it
  // resumes), so a stale or miscomputed cooldown can never outlive its cause.
  let cooldownUntil: number | null = null
  const usage = d.orca.usage()
  const limits: Partial<Record<ProviderId, number>> = Object.fromEntries(Object.entries(prev?.providerLimits ?? {}).filter(([, until]) => (until as number) > now))
  const pstate = (opts.providers ?? providerState)(d)
  const readCodexLimit = opts.readCodexLimit ?? ((cwd: string) => codexLimitForCwd(cwd, d.orca.codexHome() ?? undefined, now))
  const live = (): ProviderState => ({ ...pstate, limitedUntil: { ...pstate.limitedUntil, ...limits } })

  // A tick can take minutes when Orca is slow; mark each finished step so the watchdog (which
  // exits a supervisor wedged in one call) does not kill a tick that is working through tickets.
  const clock = opts.now ?? Date.now
  const progress = () => {
    const doc = d.store.getDoc<SupervisorStatus>('supervisor')
    if (doc) d.store.putDoc('supervisor', { ...doc, progressAt: clock() })
  }
  // Building the ready queue reads every ticket (and its relations) from the tracker, seconds each:
  // each read counts as progress too.
  const baseLinear = d.linear
  const linear = Object.create(baseLinear) as typeof baseLinear
  const marked = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
    const r = f.apply(baseLinear, a)
    progress()
    return r
  }
  linear.relations = marked(baseLinear.relations)
  linear.getIssue = marked(baseLinear.getIssue)
  linear.listProjectIssues = marked(baseLinear.listProjectIssues)
  d.linear = linear
  const mem = guardMemory(d, prev, now, opts.kill ?? realKill, ev)
  progress()
  for (const t of activeTickets(d).filter((x) => !x.deferredAt)) {
    try {
      cooldownUntil = repair(d, t, now, cooldownUntil, readRateLimit, opts.pidAlive ?? pidAlive, ev, limits, live, opts.readApiError ?? apiErrorForCwd, readCodexLimit)
    } catch (e) {
      ev({ kind: 'error', ticket: t.identifier, project: t.projectId, message: (e as Error).message })
    }
    progress()
  }

  // Scope / plan / replan agents have no conductor, and a ticket agent can sit on the
  // usage-reset prompt after a rate-limit wait: answer folder-trust and usage-reset prompts here.
  for (const p of d.store.listProjects()) {
    for (const term of p.helperTerminals ?? []) {
      if (d.orca.terminalAlive(term) && acceptTrust(d, term)) ev({ kind: 'trusted-folder', project: p.id, message: `${p.name}: answered a blocking prompt (folder trust / usage reset) in ${term}` })
    }
  }
  for (const t of activeTickets(d)) {
    if (!t.agentTerminal || !d.orca.terminalAlive(t.agentTerminal)) continue
    if (USAGE_RESET_PROMPT.test(d.orca.screen(t.agentTerminal))) {
      d.orca.send(t.agentTerminal, '\r', false)
      ev({ kind: 'resumed', ticket: t.identifier, project: t.projectId, message: `${t.identifier}: usage limit reset, continued the agent` })
    }
  }
  const hold = throttle(usage, cooldownUntil, now, d.cfg, fallbackAvailable(d.cfg, live(), 'claude', now))
  if (hold && !prev?.paused) ev({ kind: 'paused', message: hold.reason })
  if (!hold && prev?.paused) ev({ kind: 'unpaused', message: 'usage back under limits' })

  // Fill free slots, one start per tick and spaced out, so agents do not burst the API. Building
  // the queue reads the tracker, so it is only rebuilt when a start is actually possible.
  let lastStartAt = prev?.lastStartAt ?? null
  const active = activeTickets(d).length
  const spaced = lastStartAt === null || now - lastStartAt >= d.cfg.supervisor.minStartGapMs
  const canStart = conf.autoStart && !hold && !mem.full && active < conf.maxAgents && spaced
  const queue = canStart ? readyQueue(d) : (prev?.queue ?? []).map((id) => ({ id, project: d.store.getTicket(id)?.projectId ?? '' }))
  if (canStart && queue.length) {
    const next = queue.shift() as { id: string; project: string }
    try {
      startTicket(d, next.id)
      lastStartAt = now
      ev({ kind: 'started', ticket: next.id, project: next.project, message: `started ${next.id} (${active + 1}/${conf.maxAgents})` })
    } catch (e) {
      ev({ kind: 'error', ticket: next.id, project: next.project, message: (e as Error).message })
    }
  }

  // Re-assert each ticket's board status now and then: only stage changes set it, so a workspace
  // that drifted (e.g. marked completed while still in QA) would otherwise keep the wrong colour.
  // Done tickets are left alone: a slow Orca would spend every tick renaming dozens of finished ones.
  let boardSyncAt = prev?.boardSyncAt ?? null
  if (boardSyncAt === null || now - boardSyncAt >= BOARD_RESYNC_MS) {
    for (const t of d.store.listTickets().filter((x) => x.worktreeSelector && x.status !== 'closed' && x.status !== 'done')) {
      try {
        syncSidebar(d, t)
      } catch (e) {
        ev({ kind: 'error', ticket: t.identifier, project: t.projectId, message: (e as Error).message })
      }
      progress()
    }
    boardSyncAt = now
  }

  // Marker files: where each project and its tickets stand.
  for (const p of d.store.listProjects().filter((x) => x.run)) {
    try {
      writeProgress(d, p.id)
    } catch (e) {
      ev({ kind: 'error', project: p.id, message: (e as Error).message })
    }
  }

  const status: SupervisorStatus = {
    pid: process.pid,
    startedAt: prev?.pid === process.pid ? prev.startedAt : now,
    beat: now,
    progressAt: clock(),
    maxAgents: conf.maxAgents,
    active: activeTickets(d).length,
    queue: queue.map((q) => q.id),
    paused: hold !== null,
    pauseReason: hold?.reason ?? null,
    pauseUntil: hold?.until ?? null,
    usage,
    agents: activeTickets(d).map(agentRow),
    events: [...events, ...(prev?.events ?? [])].slice(0, 200),
    lastStartAt,
    boardSyncAt,
    memory: mem.memory,
    deferred: mem.deferred,
    memoryActionAt: mem.actionAt,
    stopping: mem.stopping,
    providerLimits: limits,
    providers: d.cfg.providers.order.map((id) => ({ id, installed: live().installed[id] === true, pct: live().usage[id].pct, unavailable: unavailableReason(d.cfg, id, live(), now) }))
  }
  d.store.putDoc('supervisor', status)
  return { status, events }
}

const oldestFirst = (a: TicketRecord, b: TicketRecord) => (a.deferredAt as number) - (b.deferredAt as number)

/**
 * Stop test runs left behind by finished work. Near the memory ceiling, park the ticket whose tests
 * use the most memory and let the others carry on; resume parked tickets one at a time as memory frees up.
 */
function guardMemory(d: Deps, prev: SupervisorStatus | null, now: number, kill: Kill, ev: (e: Omit<SupervisorEvent, 'at'>) => void) {
  const cfg = d.cfg.supervisor.memory
  const memory = readMemory(d.run, cfg)
  const tickets = d.store.listTickets()
  const procs = cfg.guard ? listProcs(d.run) : []
  const runs = testRuns(procs, processFolders(d.run, candidates(procs).map((p) => p.pid)), tickets)
  const asked = prev?.stopping ?? []
  const stopping: number[] = []
  const rec = (id: string) => tickets.find((t) => t.identifier === id) as TicketRecord
  const leftover = leftoverRuns(runs, tickets, now)
  for (const r of leftover) {
    const again = asked.includes(r.pids[0])
    stopping.push(...stopRun(r, asked, kill))
    if (!again) ev({ kind: 'cleaned-up', ticket: r.ticket, message: `${r.ticket}: stopped a ${r.server ? 'server' : 'test run'} ${rec(r.ticket).deferredAt ? 'of a parked ticket' : 'left over from finished work'} (${r.pids.length} processes, ${gb(r.rssKb)})` })
  }

  let actionAt = prev?.memoryActionAt ?? null
  const settled = actionAt === null || now - actionAt >= cfg.gapMs
  const parked = () => activeTickets(d).filter((t) => t.deferredAt).sort(oldestFirst)
  const working = activeTickets(d).filter((t) => !t.deferredAt)
  if (memory?.level === 'critical' && settled && working.length > 1) {
    const load = working
      .map((t) => ({ t, runs: runs.filter((r) => r.ticket === t.identifier && !r.server && !leftover.includes(r)) }))
      .map((x) => ({ ...x, rssKb: x.runs.reduce((n, r) => n + r.rssKb, 0) }))
      .sort((a, b) => b.rssKb - a.rssKb)[0]
    // Only tests are worth parking a ticket for: an agent on its own uses little.
    if (load.runs.length) {
      const { t } = load
      for (const r of load.runs) stopping.push(...stopRun(r, asked, kill))
      const message = `${t.identifier}: parked, memory is nearly full (${memory.reason}); its tests were using ${gb(load.rssKb)}`
      d.store.updateTicket(t.identifier, (r) => ({ ...withHistory(r, { at: now, stage: r.stage ?? null, event: 'defer', note: message }), deferredAt: now, ...(r.status === 'needs_input' ? { status: 'running' as const, question: null } : {}) }))
      tell(d, t, `The factory parked this ticket because memory is nearly full, and stopped its local test run. Stop any other test run or server you started, start nothing new, and end your turn without reporting the stage. You will be prompted when there is room to continue.`)
      ev({ kind: 'deferred', ticket: t.identifier, message })
      actionAt = now
    }
  } else if (settled && memory?.level !== 'critical') {
    const next = parked()[0]
    const waited = next ? now - (next.deferredAt as number) : 0
    if (next && (memory?.level !== 'high' || !working.length || waited >= cfg.maxDeferMs)) {
      const provider = next.launch?.provider ?? 'claude'
      const t = d.store.updateTicket(next.identifier, (r) => ({ ...withHistory(r, { at: now, stage: r.stage ?? null, event: 'resume', note: `memory has room again after ${Math.round(waited / 60_000)} min` }), deferredAt: null }))
      if (t.stage && t.stages[t.stage]?.status === 'running') tell(d, t, `${providerPrompt(provider, t.identifier, t.stage, d.factoryRoot, false, undefined, d.cfg)} (continue: memory has room again. Run tests with few workers, and only the ones you still need.)`)
      ev({ kind: 'undeferred', ticket: next.identifier, message: `${next.identifier}: memory has room again; resumed` })
      actionAt = now
    }
  }
  const deferred = parked().map((t) => t.identifier)
  return { memory, stopping, deferred, actionAt, full: deferred.length > 0 || (memory !== null && memory.level !== 'ok') }
}

/** Prompt a ticket's agent, if its pane is there. */
function tell(d: Deps, t: TicketRecord, text: string): void {
  const term = t.agentTerminal as string
  if (!d.orca.terminalAlive(term)) return
  d.orca.send(term, text)
  // Codex keeps a long pasted prompt in its input box until a second Enter.
  if ((t.launch?.provider ?? 'claude') !== 'claude') d.orca.send(term, '\r', false)
}

function agentRow(t: TicketRecord): AgentRow {
  return {
    id: t.identifier,
    project: t.projectId,
    title: t.title,
    status: t.status,
    stage: t.stage ?? null,
    stageLabel: t.stage ? stageDef(t.stage).label : null,
    agentState: t.agentState ?? null,
    provider: t.launch?.provider ?? 'claude',
    model: t.launch?.model || null,
    retries: Object.values(t.retries ?? {}).reduce((a: number, b) => a + (b as number), 0),
    contextTokens: t.contextTokens ?? null
  }
}

/**
 * Tickets to start now: for each running project (oldest first), the ready tickets of its current
 * dependency stage. Advancing also records stage changes and finishes runs that are complete.
 */
export function readyQueue(d: Deps): { id: string; project: string }[] {
  const out: { id: string; project: string }[] = []
  for (const p of d.store.listProjects().filter((x) => x.run?.state === 'running')) {
    try {
      for (const id of advance(d, projectView(d, p.id))) out.push({ id, project: p.id })
    } catch {
      // a project the tracker cannot list right now is skipped this tick
    }
  }
  return out
}

/** Fix one active ticket. Returns the (possibly extended) rate-limit cooldown. */
function repair(
  d: Deps,
  t: TicketRecord,
  now: number,
  cooldownUntil: number | null,
  readRateLimit: (cwd: string) => RateLimitHit | null,
  alive: (pid: number) => boolean,
  ev: (e: Omit<SupervisorEvent, 'at'>) => void,
  limits: Partial<Record<ProviderId, number>>,
  live: () => ProviderState,
  readApiError: (cwd: string) => RateLimitHit | null,
  readCodexLimit: (cwd: string) => (RateLimitHit & { until: number | null }) | null
): number | null {
  const id = t.identifier
  const base = { ticket: id, project: t.projectId }
  // 1. Agent pane gone: start again (continues the conversation, keeps the stage).
  if (!d.orca.terminalAlive(t.agentTerminal as string)) {
    startTicket(d, id, { force: true })
    ev({ kind: 'restarted-agent', ...base, message: `${id}: agent pane was gone; restarted (conversation continues)` })
    return cooldownUntil
  }
  // 1c. The ticket runs on a provider that cannot work at all (signed out, uninstalled): move it to
  // one that can, mid-stage, with a hand-off prompt. Ctrl-C twice leaves a CLI's login screen too.
  const provider = t.launch?.provider ?? 'claude'
  const onProvider = provider
  const blocked = unavailableReason(d.cfg, onProvider, live(), now)
  if (blocked === 'not signed in' || blocked === 'not installed') {
    const alt = chooseProvider(d.cfg, live(), onProvider, now)
    if (alt !== onProvider) {
      handoff(d, id, alt, { reason: `${onProvider} ${blocked}`, state: live(), retries: 0 })
      ev({ kind: 'switched-provider', ...base, message: `${id}: ${PROVIDER_LABEL[onProvider]} is ${blocked}; continuing on ${PROVIDER_LABEL[alt]}` })
      return cooldownUntil
    }
  }
  // 1b. The agent loop gave up (its CLI kept exiting, e.g. on a login screen): start it again.
  if (agentLoopEnded(d.orca.screen(t.agentTerminal as string))) {
    // Run it again in the same pane (it is at a shell prompt); the conversation continues.
    d.orca.send(t.agentTerminal as string, `${sfCommand(d)} agent ${id}`)
    d.store.updateTicket(id, (r) => ({ ...r, status: r.status === 'needs_input' ? 'running' : r.status, question: null, launch: { ...(r.launch as LaunchSpec), resume: true, seq: (r.launch as LaunchSpec).seq + 1 } }))
    ev({ kind: 'restarted-agent', ...base, message: `${id}: agent loop had ended; restarted` })
    return cooldownUntil
  }
  // 2. Conductor stalled or ended: run it again.
  const stale = now - (t.conductorBeat ?? now) > d.cfg.supervisor.conductorStaleMs
  // A conductor whose process is alive is running, whatever its pane shows (never type a second
  // command into a pane that already runs one).
  const running = t.conductorPid !== undefined && alive(t.conductorPid)
  const ended = !running && (!t.conductorTerminal || !d.orca.terminalAlive(t.conductorTerminal) || CONDUCTOR_ENDED.test(lastLine(d.orca.screen(t.conductorTerminal))))
  if (stale || ended) {
    restartConductor(d, t)
    ev({ kind: 'restarted-conductor', ...base, message: `${id}: conductor ${stale ? 'stalled' : 'had exited'}; restarted` })
  }
  // 3. Rate limit (read from Claude's transcript or Codex's session log): this ticket keeps its agent and waits for the
  // reset, then is nudged on. Tickets started meanwhile go to another provider; only when none can
  // take them does everything pause.
  const codexHit = t.worktreePath && provider === 'codex' ? readCodexLimit(t.worktreePath) : null
  const hit = t.worktreePath && provider === 'claude' ? readRateLimit(t.worktreePath) : codexHit
  if (hit) {
    // The reset time is relative to when the limit was hit: once it has passed, the same message
    // must not be read as "tomorrow at that time".
    const until = codexHit?.until ?? resetTimeFrom(hit.text, hit.at || now) ?? hit.at + d.cfg.supervisor.rateLimitCooldownMs
    if (until > now) {
      limits[provider] = Math.max(limits[provider] ?? 0, until)
      if (t.rateLimitedUntil !== until) {
        d.store.updateTicket(id, (r) => ({ ...r, rateLimitedUntil: until }))
        ev({ kind: 'rate-limited', ...base, message: `${id}: ${hit.text}` })
      }
      // A long wait: carry on with another agent that has room (the hand-off note keeps the context).
      if (until - now > d.cfg.providers.switchOnLimitMs) {
        const state = live()
        const load = (p: ProviderId) => activeTickets(d).filter((x) => (x.launch?.provider ?? 'claude') === p).length
        const alt = d.cfg.providers.order.find((p) => p !== provider && unavailableReason(d.cfg, p, state, now) === null && load(p) < d.cfg.providers.maxPerProvider)
        if (alt) {
          handoff(d, id, alt, { reason: `${provider} usage limit until ${new Date(until).toISOString()}`, state, retries: 0 })
          ev({ kind: 'switched-provider', ...base, message: `${id}: ${PROVIDER_LABEL[provider]} is limited for ${Math.round((until - now) / 60_000)} min; continuing on ${PROVIDER_LABEL[alt]}` })
          return cooldownUntil
        }
      }
      return fallbackAvailable(d.cfg, live(), provider, now) ? cooldownUntil : Math.max(cooldownUntil ?? 0, until)
    }
    if (t.stage) {
      d.orca.send(t.agentTerminal as string, providerPrompt(provider, id, t.stage, d.factoryRoot, false))
      ev({ kind: 'resumed', ...base, message: `${id}: rate limit lifted; resumed ${stageDef(t.stage).label}` })
    }
    return cooldownUntil
  }
  // 4. A transient API error ended the agent's turn (machine slept, overloaded): carry on, once per error.
  const apiErr = t.worktreePath && provider === 'claude' && t.stage && t.agentState !== 'working' ? readApiError(t.worktreePath) : null
  if (apiErr && t.apiErrorRetriedAt !== apiErr.at) {
    const stage = t.stage as StageId
    d.store.updateTicket(id, (r) => ({ ...r, apiErrorRetriedAt: apiErr.at, status: r.status === 'needs_input' ? 'running' : r.status, question: null }))
    d.orca.send(t.agentTerminal as string, `${stagePrompt(id, stage)} (continue: the previous response was cut off by an API error: ${apiErr.text.slice(0, 120)})`)
    ev({ kind: 'api-error-retry', ...base, message: `${id}: ${apiErr.text.slice(0, 100)}; continued ${stageDef(stage).label}` })
    return cooldownUntil
  }
  // 5. Failed stage: retry with the failure note, up to maxRetries.
  const run = t.stage ? t.stages[t.stage] : undefined
  if (t.stage && run?.status === 'failed') {
    const used = t.retries?.[t.stage] ?? 0
    if (used < d.cfg.supervisor.maxRetries) {
      const stage = t.stage
      let note = run.note
      // Merging is the factory's own step: try it again directly first (the PR may be mergeable,
      // or merged already, now); only a merge that still fails goes to the agent to fix.
      if (stage === 'merge') {
        try {
          const m = mergePr(d, id, sleepMs)
          reportStage(d, id, 'merge', 'done', m.already ? `PR already merged: ${m.url}` : `merged into ${d.cfg.github.baseBranch}: ${m.url}`)
          ev({ kind: 'retry', ...base, message: `${id}: merge retried by the factory and succeeded` })
          return cooldownUntil
        } catch (e) {
          note = (e as Error).message
        }
      }
      const rec = d.store.updateTicket(id, (r) => ({
        ...withHistory(r, { at: now, stage, event: 'retry', note }),
        status: 'running',
        stageDoneThisTurn: false,
        retries: { ...r.retries, [stage]: used + 1 },
        stages: { ...r.stages, [stage]: { ...run, status: 'running' } }
      }))
      d.orca.send(t.agentTerminal as string, `${providerPrompt(provider, id, stage, d.factoryRoot, false)} (retry ${used + 1}/${d.cfg.supervisor.maxRetries}; it failed with: ${note ?? 'no note'}. Diagnose the cause, fix it, then report the stage.)`)
      // Codex keeps a long pasted prompt in its input box until a second Enter.
      if (provider !== 'claude') d.orca.send(t.agentTerminal as string, '\r', false)
      syncSidebar(d, rec)
      ev({ kind: 'retry', ...base, message: `${id}: retrying ${stageDef(stage).label} (${used + 1}/${d.cfg.supervisor.maxRetries})` })
    } else if (!interactive(d, t.projectId) && nextUntried(d, t, live(), now)) {
      // Nobody is asked: give the failing stage to an agent that has not tried it, with fresh retries.
      const stage = t.stage
      const next = nextUntried(d, t, live(), now) as ProviderId
      d.store.updateTicket(id, (r) => ({ ...r, retries: { ...r.retries, [stage]: 0 }, triedProviders: { ...r.triedProviders, [stage]: [...(r.triedProviders?.[stage] ?? []), provider] } }))
      handoff(d, id, next, { reason: `${stageDef(stage).label} still failing`, state: live(), retries: 0 })
      ev({ kind: 'switched-provider', ...base, message: `${id}: ${stageDef(stage).label} still failing; trying ${PROVIDER_LABEL[next]}` })
    } else if (d.cfg.supervisor.retryUntilFixed && used > d.cfg.supervisor.maxRetries && t.retryAfter && now >= t.retryAfter) {
      // Every agent has had its turn and the cooldown passed: start the whole cycle over.
      const stage = t.stage
      d.store.updateTicket(id, (r) => ({ ...r, retryAfter: null, retries: { ...r.retries, [stage]: 0 }, triedProviders: { ...r.triedProviders, [stage]: [] } }))
      ev({ kind: 'retry', ...base, message: `${id}: ${stageDef(stage).label} still failing; starting a new retry cycle` })
    } else if (used === d.cfg.supervisor.maxRetries && d.cfg.supervisor.retryUntilFixed) {
      d.store.updateTicket(id, (r) => ({ ...r, retries: { ...r.retries, [t.stage as string]: used + 1 }, retryAfter: now + d.cfg.supervisor.retryCooldownMs }))
      ev({ kind: 'retry', ...base, message: `${id}: ${stageDef(t.stage).label} failed on every agent; trying again in ${Math.round(d.cfg.supervisor.retryCooldownMs / 60000)} min` })
    } else if (used === d.cfg.supervisor.maxRetries) {
      d.store.updateTicket(id, (r) => ({ ...r, retries: { ...r.retries, [t.stage as string]: used + 1 } }))
      ev({ kind: 'gave-up', ...base, message: `${id}: ${stageDef(t.stage).label} still failing after ${used} retries; needs a person` })
    }
  }
  return cooldownUntil
}

/** The next usable agent that has not yet had a go at this ticket's current stage. */
function nextUntried(d: Deps, t: TicketRecord, s: ProviderState, now: number): ProviderId | undefined {
  const used = [...(t.triedProviders?.[t.stage as string] ?? []), t.launch?.provider ?? 'claude']
  return d.cfg.providers.order.find((p) => !used.includes(p) && unavailableReason(d.cfg, p, s, now) === null)
}

const lastLine = (screen: string): string =>
  screen
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .pop() ?? ''

function restartConductor(d: Deps, t: TicketRecord): void {
  const cmd = `${sfCommand(d)} conduct ${t.identifier}`
  if (t.conductorTerminal && d.orca.terminalAlive(t.conductorTerminal)) d.orca.send(t.conductorTerminal, cmd)
  else {
    const handle = d.orca.splitTerminal(t.agentTerminal as string, cmd)
    d.store.updateTicket(t.identifier, (r) => ({ ...r, conductorTerminal: handle }))
  }
  d.store.updateTicket(t.identifier, (r) => ({ ...r, conductorBeat: d.store.now() }))
}

/** Starts a background process and returns a way to stop it. */
export type Background = (cmd: string, args: string[]) => { stop: () => void }

export const realBackground: Background = (cmd, args) => {
  const child = spawn(cmd, args, { stdio: 'ignore' })
  child.on('error', () => {}) // e.g. caffeinate missing on non-macOS hosts
  // Only signal a child that really started and still runs: with no pid, kill() would signal this
  // whole process group (the supervisor's own terminal).
  return { stop: () => void (child.pid !== undefined && child.exitCode === null && child.signalCode === null && child.kill()) }
}

/**
 * Keeps the machine from idle-sleeping while the factory has work (a sleeping Mac freezes every
 * agent mid-stage and the supervisor between stages). Released when idle; never prevents
 * lid-close sleep.
 */
export class KeepAwake {
  private handle: { stop: () => void } | null = null
  readonly start: Background
  readonly pid: number
  constructor(start: Background = realBackground, pid = process.pid) {
    this.start = start
    this.pid = pid
  }
  update(active: boolean): 'held' | 'released' | 'unchanged' {
    if (active && !this.handle) {
      this.handle = this.start('caffeinate', ['-i', '-w', String(this.pid)])
      return 'held'
    }
    if (!active && this.handle) {
      this.handle.stop()
      this.handle = null
      return 'released'
    }
    return 'unchanged'
  }
}

export interface SuperviseOptions extends TickOptions {
  log: (line: string) => void
  sleep?: (ms: number) => void
  maxTicks?: number
  keepAwake?: KeepAwake
}

export function supervise(d: Deps, opts: SuperviseOptions): void {
  const sleep = opts.sleep ?? sleepMs
  const awake = d.cfg.supervisor.keepAwake ? (opts.keepAwake ?? new KeepAwake()) : null
  for (let i = 0; opts.maxTicks === undefined || i < opts.maxTicks; i++) {
    const r = superviseTick(d, opts)
    // Between stages no agent is active, but the next stage still has to start: a running project
    // run counts as work, or an idle-sleeping Mac freezes the supervisor before it starts them.
    const working = r.status.active > 0 || d.store.listProjects().some((p) => p.run?.state === 'running')
    const change = awake?.update(working)
    if (change === 'held') opts.log('keeping the Mac awake while the factory has work (caffeinate -i)')
    if (change === 'released') opts.log('no agents active and no project running; idle sleep allowed again')
    for (const e of r.events) opts.log(`${e.kind.padEnd(19)} ${e.message}`)
    if (i === 0 || r.events.length) opts.log(`agents ${r.status.active}/${r.status.maxAgents} · queue ${r.status.queue.length}${r.status.paused ? ` · PAUSED: ${r.status.pauseReason}` : ''}`)
    sleep(d.cfg.supervisor.tickMs)
  }
}

/** Shell command that keeps the supervisor running (Ctrl-C stops the loop). */
export function supervisorLoop(d: Deps): string {
  return `while true; do ${sfCommand(d)} supervise; echo "supervisor exited; restarting in 5s (Ctrl-C to stop)"; sleep 5; done`
}

/** Open the supervisor in its own Orca terminal in the factory workspace. */
export function startSupervisorPane(d: Deps): string {
  // Runs in a loop: its watchdog exits a wedged supervisor and the loop starts a fresh one.
  return d.orca.createTerminal(pathSelector(d.factoryRoot), 'Factory supervisor', supervisorLoop(d), false)
}

