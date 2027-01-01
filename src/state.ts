// Durable factory state: one JSON file per project and per ticket under <home>/state.
// Writes are atomic (tmp + rename) and read-modify-write runs under a mkdir lock, so the
// conductor, the agent's `sf stage` calls and the Action Center can share a ticket safely.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { StageId } from './config.ts'
import { sleepMs } from './exec.ts'
import type { AgentState, TicketStatus } from './status.ts'

export interface RunLogEntry {
  at: number
  kind: 'started' | 'stage' | 'paused' | 'resumed' | 'replan' | 'finished' | 'qa' | 'preprod'
  message: string
}

/** A project run: the supervisor walks the dependency tree stage by stage while it is running. */
export interface ProjectRun {
  state: 'idle' | 'running' | 'paused' | 'done'
  runs: number
  startedAt?: number
  finishedAt?: number
  /** Dependency stage (0-based level) currently being worked. */
  level?: number | null
  log: RunLogEntry[]
  /** Final QA of the whole project, started when every ticket is done (or by hand). */
  qa?: ProjectQa
}

/** End-to-end manual QA of a finished project: every scenario, with screenshots and video. */
export interface ProjectQa {
  state: 'running' | 'passed' | 'failed'
  startedAt: number
  finishedAt?: number
  terminal?: string
  passed?: number
  failed?: number
  summary?: string
  /** Linear ticket the results were posted to (the project's summary ticket). */
  ticket?: string
  assets?: { name: string; url: string }[]
}

/** Self-healing: logs analysed into fix tickets that run as a final stage. */
export interface ProjectHeal {
  state: 'planning' | 'planned' | 'clean' | 'fixing'
  at: number
  terminal?: string
  tickets?: string[]
  summary?: string
}

/**
 * Pre-prod ready phase: project-wide reviews (architecture, security, code, adversarial, PR
 * comments) then simplify, run once on the finished repo (skill sf-preprod).
 */
export interface ProjectPreprod {
  state: 'running' | 'done'
  startedAt: number
  finishedAt?: number
  terminal?: string
  /** Started by the "Prod ready" button: the run was paused for it and resumes afterwards. */
  demand?: boolean
  resumeAfter?: boolean
  summary?: string
}

export interface ProjectRecord {
  /** Lean per-ticket pipeline: reviews move to the pre-prod phase at the end of the run. */
  lean?: boolean
  preprod?: ProjectPreprod
  heal?: ProjectHeal
  /** Agents' questions wait for a person; otherwise the factory answers them itself. */
  interact?: boolean
  /** Which design decisions wait for a person (overrides pipeline.askLevel). */
  askLevel?: AskLevel
  /** Dependency tree as last built by the scheduler, for the plugin (which cannot ask Linear). */
  tree?: { levels: string[][]; blockedBy: Record<string, string[]>; titles?: Record<string, string> }
  id: string // Linear project id
  name: string
  slug: string
  url?: string
  repo?: string // owner/name on GitHub
  localPath?: string
  orcaRepoId?: string
  phase: 'detected' | 'bootstrapped' | 'planned'
  run?: ProjectRun
  /** Linear ticket that collects the plan, run reports and test recordings (never worked). */
  summaryTicket?: string
  /** Scope / plan / replan agent terminals the supervisor watches (folder-trust prompts). */
  helperTerminals?: string[]
  /** Research scope written before planning (posted to the summary ticket). */
  scope?: { state: 'scoping' | 'scoped'; at: number; chars?: number }
  createdAt: number
  updatedAt: number
}

export type StageRunStatus = 'running' | 'done' | 'failed' | 'skipped'

export interface StageRun {
  status: StageRunStatus
  model?: string
  provider?: string
  startedAt?: number
  finishedAt?: number
  note?: string
}

/** What the agent pane should run: the conductor bumps seq to ask for a relaunch. */
export interface LaunchSpec {
  /** Start a new session even though the ticket is mid-pipeline (just handed to this agent). */
  fresh?: boolean
  /** Agent provider (default claude for records written before providers existed). */
  provider?: 'claude' | 'codex' | 'cursor'
  model: string
  resume: boolean // continue the previous conversation (false = fresh context)
  seq: number
}

/** What a waiting agent is asking, captured from its screen for the decision panel. */
export interface Question {
  kind: 'permission' | 'choice' | 'question' | 'design'
  prompt: string
  options: { key: string; label: string; detail?: string }[]
  at: number
  /** Design questions only: how big the decision is, its short title, and the option the agent recommends. */
  level?: DesignLevel
  title?: string
  recommended?: string
}

/** How big a design decision is. Agents raise them with `sf ask`; AskLevel says which ones reach a person. */
export type DesignLevel = 'major' | 'minor'
/** none: the agent decides everything itself (default). major: you decide major design choices. all: major and minor. */
export type AskLevel = 'none' | 'major' | 'all'

/** One event in a ticket's history (each stage run, retry and answer). */
export interface HistoryEntry {
  at: number
  stage: StageId | null
  event: 'start' | 'done' | 'fail' | 'retry' | 'answer' | 'needs-input' | 'switch' | 'close' | 'defer' | 'resume'
  model?: string
  provider?: string
  note?: string
  run?: number
}

export interface TicketRecord {
  /** Agents already tried on a stage that kept failing. */
  triedProviders?: Partial<Record<string, string[]>>
  identifier: string
  projectId: string
  title: string
  url?: string
  estimate?: number | null
  labels?: string[]
  worktreePath?: string
  worktreeSelector?: string
  agentTerminal?: string
  conductorTerminal?: string
  sessionId?: string | null
  stage?: StageId | null
  stages: Partial<Record<StageId, StageRun>>
  status: TicketStatus
  agentState?: AgentState | null
  contextTokens?: number | null
  /** Set when the agent reports the current stage done; cleared when the next stage starts. */
  stageDoneThisTurn?: boolean
  prUrl?: string | null
  launch?: LaunchSpec
  question?: Question | null
  history?: HistoryEntry[]
  /** Which `sf start` of this ticket the current agent belongs to (1, 2, …). */
  run?: number
  /** Last time the conductor ticked (the supervisor restarts stale conductors). */
  conductorBeat?: number
  /** A prompt to submit once a freshly (re)launched agent is ready (provider failover mid-stage). */
  pendingPrompt?: string | null
  /** Timestamp of the transient API error the supervisor last retried (one retry per error). */
  apiErrorRetriedAt?: number | null
  /** Reset time of the rate limit this ticket was last reported for (event de-duplication). */
  rateLimitedUntil?: number | null
  /** Process id of the conductor driving this ticket (only one may run). */
  conductorPid?: number
  /** When a stage that exhausted every agent may start over (retryUntilFixed). */
  retryAfter?: number | null
  /** Parked by the memory guard since this time: the conductor waits until the supervisor resumes it. */
  deferredAt?: number | null
  /** Automatic retries used per stage. */
  retries?: Partial<Record<StageId, number>>
  /** When the agent was first seen idle in its current idle spell (question debounce). */
  agentDoneAt?: number | null
  /** Launch seq the agent pane last started (set by `sf agent`). */
  agentSeq?: number
  updatedAt: number
}

export class Store {
  readonly root: string
  readonly now: () => number
  constructor(home: string, now: () => number = Date.now) {
    this.root = join(home, 'state')
    this.now = now
    mkdirSync(join(this.root, 'projects'), { recursive: true })
    mkdirSync(join(this.root, 'tickets'), { recursive: true })
  }

  private file(kind: 'projects' | 'tickets', id: string): string {
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error(`invalid ${kind} id: ${id}`)
    return join(this.root, kind, `${id}.json`)
  }

  private read<T>(path: string): T | null {
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as T) : null
  }

  private write(path: string, value: unknown): void {
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
    renameSync(tmp, path)
  }

  /** Run fn while holding an exclusive lock on path (stale locks older than staleMs are broken). */
  withLock<T>(path: string, fn: () => T, opts = { timeoutMs: 10_000, staleMs: 30_000 }): T {
    const lock = `${path}.lock`
    const start = this.now()
    for (;;) {
      try {
        mkdirSync(lock)
        break
      } catch {
        let age = 0
        try {
          age = Date.now() - statSync(lock).mtimeMs
        } catch {
          continue // lock vanished between mkdir and stat: retry immediately
        }
        if (age > opts.staleMs) {
          rmdirSync(lock)
          continue
        }
        if (this.now() - start > opts.timeoutMs) throw new Error(`timed out waiting for lock ${lock}`)
        sleepMs(25)
      }
    }
    try {
      return fn()
    } finally {
      rmdirSync(lock)
    }
  }

  /** A named JSON document in the state root (supervisor status and settings). */
  getDoc<T>(name: 'supervisor' | 'supervisor-settings' | 'rotation' | 'agents'): T | null {
    return this.read<T>(join(this.root, `${name}.json`))
  }

  putDoc(name: 'supervisor' | 'supervisor-settings' | 'rotation' | 'agents', value: unknown): void {
    const path = join(this.root, `${name}.json`)
    this.withLock(path, () => this.write(path, value))
  }

  getProject(id: string): ProjectRecord | null {
    return this.read<ProjectRecord>(this.file('projects', id))
  }

  listProjects(): ProjectRecord[] {
    return this.list<ProjectRecord>('projects').sort((a, b) => a.createdAt - b.createdAt)
  }

  putProject(p: Omit<ProjectRecord, 'updatedAt'>): ProjectRecord {
    const rec = { ...p, updatedAt: this.now() }
    const path = this.file('projects', p.id)
    this.withLock(path, () => this.write(path, rec))
    return rec
  }

  updateProject(id: string, fn: (p: ProjectRecord) => ProjectRecord): ProjectRecord {
    const path = this.file('projects', id)
    return this.withLock(path, () => {
      const cur = this.read<ProjectRecord>(path)
      if (!cur) throw new Error(`unknown project: ${id}`)
      const next = { ...fn(cur), updatedAt: this.now() }
      this.write(path, next)
      return next
    })
  }

  getTicket(id: string): TicketRecord | null {
    return this.read<TicketRecord>(this.file('tickets', id))
  }

  listTickets(projectId?: string): TicketRecord[] {
    return this.list<TicketRecord>('tickets').filter((t) => !projectId || t.projectId === projectId)
  }

  /** Create-or-update a ticket under its lock. fn receives null when the ticket is new. */
  upsertTicket(id: string, fn: (t: TicketRecord | null) => Omit<TicketRecord, 'updatedAt'>): TicketRecord {
    const path = this.file('tickets', id)
    return this.withLock(path, () => {
      const next = { ...fn(this.read<TicketRecord>(path)), updatedAt: this.now() }
      this.write(path, next)
      return next
    })
  }

  updateTicket(id: string, fn: (t: TicketRecord) => Omit<TicketRecord, 'updatedAt'>): TicketRecord {
    return this.upsertTicket(id, (t) => {
      if (!t) throw new Error(`unknown ticket: ${id}`)
      return fn(t)
    })
  }

  private list<T>(kind: 'projects' | 'tickets'): T[] {
    return readdirSync(join(this.root, kind))
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(readFileSync(join(this.root, kind, f), 'utf8')) as T)
  }
}
