// Pure view-model for the plugin: turns factory ticket records into panel rows, status bar
// text and notifications. No Orca or Node imports, so the factory's own test suite checks it
// stays in step with src/status.ts and src/pipeline.ts.

export type TicketStatus = 'blocked' | 'ready' | 'running' | 'needs_input' | 'failed' | 'done' | 'closed'

export const STATUS_ICON: Record<TicketStatus, string> = {
  blocked: '⏸',
  ready: '⚪',
  running: '🟡',
  needs_input: '🔴',
  failed: '❌',
  done: '✅',
  closed: '✅'
}

export const STATUS_LABEL: Record<TicketStatus, string> = {
  blocked: 'Blocked',
  ready: 'Ready',
  running: 'Running',
  needs_input: 'Needs input',
  failed: 'Failed',
  done: 'Done',
  closed: 'Closed'
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export const STATUS_TONE: Record<TicketStatus, Tone> = {
  blocked: 'neutral',
  ready: 'accent',
  running: 'warning',
  needs_input: 'danger',
  failed: 'danger',
  done: 'success',
  closed: 'success'
}

export const STAGES: readonly { id: string; label: string }[] = [
  { id: 'plan', label: 'Plan' },
  { id: 'implement', label: 'Implement' },
  { id: 'commit_push', label: 'Commit & push' },
  { id: 'advisor', label: 'Advisor' },
  { id: 'simplify', label: 'Simplify' },
  { id: 'security_review', label: 'Security review' },
  { id: 'code_review', label: 'Code review' },
  { id: 'adversarial_review', label: 'Adversarial review' },
  { id: 'pr_comments', label: 'PR comments' },
  { id: 'sync_main', label: 'Sync main' },
  { id: 'push', label: 'Commit & push' },
  { id: 'qa', label: 'Manual QA' },
  { id: 'merge', label: 'Merge' }
]

export interface Question {
  kind: 'permission' | 'choice' | 'question' | 'design'
  prompt: string
  options: { key: string; label: string; detail?: string }[]
  at: number
  level?: 'major' | 'minor'
  title?: string
  recommended?: string
}

export interface HistoryEntry {
  at: number
  stage: string | null
  event: string
  model?: string
  note?: string
  run?: number
}

/** The subset of a factory TicketRecord the plugin reads. */
export interface TicketRecord {
  identifier: string
  projectId: string
  title: string
  url?: string
  status: TicketStatus
  stage?: string | null
  stages: Record<string, { status: string; model?: string } | undefined>
  contextTokens?: number | null
  worktreePath?: string
  prUrl?: string | null
  question?: Question | null
  history?: HistoryEntry[]
  run?: number
  launch?: { provider?: string; model?: string }
  updatedAt: number
}

export interface ProjectRecord {
  id: string
  name: string
  url?: string
  summaryTicket?: string
  repo?: string
  phase?: string
  interact?: boolean
  heal?: { state: 'planning' | 'planned' | 'clean' | 'fixing'; tickets?: string[]; summary?: string }
  tree?: { levels: string[][]; blockedBy: Record<string, string[]> }
  run?: {
    state: 'idle' | 'running' | 'paused' | 'done'
    runs: number
    level?: number | null
    log: { at: number; kind: string; message: string }[]
    qa?: { state: 'running' | 'passed' | 'failed'; passed?: number; failed?: number; summary?: string }
  }
}

export interface ProjectRow {
  id: string
  name: string
  state: 'idle' | 'running' | 'paused' | 'done'
  runs: number
  stage: number | null
  planned: boolean
  last: string | null
  link: string
  /** Link to the lane of the stage being worked (null when none). */
  laneLink: string | null
  interact: boolean
  /** Tickets finished and in the project. */
  done: number
  total: number
  /** The project's issue in the tickets repo (a factory-only project: its summary ticket). */
  trackerUrl: string | null
  /** Dependency tree by stage: one line per ticket (icon, id, what it waits on). */
  tree: { stage: number; tickets: string[] }[]
  /** Final QA of the whole project (null until a run finishes or it is started by hand). */
  qa: { state: 'running' | 'passed' | 'failed'; label: string; summary: string | null } | null
  /** Self-healing: logs analysed into fix tickets. */
  heal: { state: 'planning' | 'planned' | 'clean' | 'fixing'; tickets: number } | null
}

export interface AgentCycle {
  current: string
  /** cycle: one agent until it fills; spread: parallel tickets use different agents. */
  strategy: string
  agents: { id: string; label: string; pct: number | null; unavailable: string | null }[]
}

export interface StageRow {
  id: string
  label: string
  status: string // pending | running | done | failed | skipped
  model: string | null
}

export interface TicketRow {
  id: string
  title: string
  url: string | null
  project: string
  status: TicketStatus
  icon: string
  label: string
  tone: Tone
  stage: string | null
  stageLabel: string | null
  done: number
  total: number
  /** False for tickets finished outside the pipeline (no stage ever ran): no x/13 count. */
  piped: boolean
  /** "3/13", or a word when the pipeline never ran for this ticket. */
  progress: string
  stages: StageRow[]
  contextPct: number | null
  compactDue: boolean
  branchKey: string
  prUrl: string | null
  question: Question | null
  history: HistoryEntry[]
  run: number
  /** Agent currently running the ticket, e.g. "Codex · gpt-5" (null before it starts). */
  agent: string | null
  /** Its provider id (null before it starts). */
  provider: string | null
  link: string
  updatedAt: number
}

export const PROVIDER_LABEL: Record<string, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor' }

export function agentLabel(launch: TicketRecord['launch']): string | null {
  if (!launch) return null
  const p = launch.provider ?? 'claude'
  return `${PROVIDER_LABEL[p] ?? p}${launch.model ? ` · ${launch.model.replace('claude-', '')}` : ''}`
}

/** Action Center deep link: a project, one of its stage lanes (1-based), or a ticket. */
export function actionCenterLink(base: string, project: string, kind?: 'stage' | 'ticket', arg?: string | number): string {
  return `${base.replace(/\/+$/, '')}/#${encodeURIComponent(project)}${kind ? `/${kind}/${arg}` : ''}`
}

export interface Snapshot {
  tickets: TicketRow[]
  projects: ProjectRow[]
  counts: Record<TicketStatus, number>
  actionCenterUrl: string
  compactWarnPct: number
  cycle: AgentCycle | null
}

export const WINDOW_TOKENS = 200_000

export function stageLabel(id: string | null | undefined): string | null {
  return STAGES.find((s) => s.id === id)?.label ?? null
}

export function contextPct(tokens: number | null | undefined): number | null {
  return tokens === null || tokens === undefined ? null : Math.min(100, Math.round((tokens / WINDOW_TOKENS) * 100))
}

const ORDER: TicketStatus[] = ['needs_input', 'failed', 'running', 'ready', 'blocked', 'done', 'closed']

export function toRow(t: TicketRecord, projects: Record<string, ProjectRecord>, warnPct: number, base = ''): TicketRow {
  const pct = contextPct(t.contextTokens)
  const stages = STAGES.map((s) => ({ id: s.id, label: s.label, status: t.stages[s.id]?.status ?? 'pending', model: t.stages[s.id]?.model ?? null }))
  return {
    id: t.identifier,
    title: t.title,
    url: t.url ?? null,
    project: projects[t.projectId]?.name ?? t.projectId,
    status: t.status,
    icon: STATUS_ICON[t.status],
    label: STATUS_LABEL[t.status],
    tone: STATUS_TONE[t.status],
    stage: t.stage ?? null,
    stageLabel: stageLabel(t.stage),
    done: stages.filter((s) => s.status === 'done').length,
    total: STAGES.length,
    piped: stages.some((s) => s.status !== 'pending'),
    progress: stages.some((s) => s.status !== 'pending')
      ? `${stages.filter((s) => s.status === 'done').length}/${STAGES.length}`
      : t.status === 'done' || t.status === 'closed'
        ? 'done outside the pipeline'
        : 'not started',
    stages,
    contextPct: pct,
    compactDue: pct !== null && pct >= warnPct && (t.status === 'running' || t.status === 'needs_input'),
    branchKey: t.identifier.toLowerCase(),
    prUrl: t.prUrl ?? null,
    question: t.question ?? null,
    history: (t.history ?? []).slice(-15).reverse(),
    run: t.run ?? 0,
    agent: agentLabel(t.launch),
    provider: t.launch ? (t.launch.provider ?? 'claude') : null,
    link: actionCenterLink(base, t.projectId, 'ticket', t.identifier),
    updatedAt: t.updatedAt
  }
}

export function buildSnapshot(tickets: TicketRecord[], projects: ProjectRecord[], opts: { actionCenterUrl: string; compactWarnPct: number }, rotation: string | null = null, providers: { id: string; pct: number | null; unavailable: string | null }[] = [], strategy = 'cycle'): Snapshot {
  const byId = Object.fromEntries(projects.map((p) => [p.id, p]))
  const rows = tickets
    .filter((t) => t.status !== 'closed')
    .map((t) => toRow(t, byId, opts.compactWarnPct, opts.actionCenterUrl))
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.id.localeCompare(b.id, 'en', { numeric: true }))
  const counts = { blocked: 0, ready: 0, running: 0, needs_input: 0, failed: 0, done: 0, closed: 0 } as Record<TicketStatus, number>
  for (const t of tickets) counts[t.status]++
  const status = Object.fromEntries(tickets.map((t) => [t.identifier, t.status]))
  const line = (id: string, deps: string[]) => `${STATUS_ICON[status[id] ?? 'blocked']} ${id}${deps.length ? ` ← ${deps.join(', ')}` : ''}`
  const mine = (p: ProjectRecord) => tickets.filter((t) => t.projectId === p.id)
  const trackerUrl = (p: ProjectRecord) => p.url ?? (p.summaryTicket ? (mine(p).find((t) => t.url?.includes('/issue/'))?.url?.replace(/\/issue\/.*$/, `/issue/${p.summaryTicket}`) ?? null) : null)
  const projectRows: ProjectRow[] = projects.map((p) => ({
    id: p.id,
    done: mine(p).filter((t) => t.status === 'done' || t.status === 'closed').length,
    total: p.tree ? p.tree.levels.flat().length : mine(p).length,
    trackerUrl: trackerUrl(p),
    name: p.name,
    state: p.run?.state ?? 'idle',
    runs: p.run?.runs ?? 0,
    stage: p.run?.level ?? null,
    planned: p.phase === 'planned',
    last: p.run?.log.at(-1)?.message ?? null,
    interact: p.interact === true,
    tree: (p.tree?.levels ?? []).map((ids, i) => ({ stage: i + 1, tickets: ids.map((id) => line(id, p.tree?.blockedBy[id] ?? [])) })),
    link: actionCenterLink(opts.actionCenterUrl, p.id),
    laneLink: p.run?.level != null ? actionCenterLink(opts.actionCenterUrl, p.id, 'stage', p.run.level + 1) : null,
    qa: p.run?.qa
      ? {
          state: p.run.qa.state,
          label: p.run.qa.state === 'running' ? 'Final QA running' : `Final QA ${p.run.qa.state}: ${p.run.qa.passed ?? 0} passed, ${p.run.qa.failed ?? 0} failed`,
          summary: p.run.qa.summary ?? null
        }
      : null,
    heal: p.heal ? { state: p.heal.state, tickets: p.heal.tickets?.length ?? 0 } : null
  }))
  const cycle = providers.length
    ? { current: rotation ?? providers[0].id, strategy, agents: providers.map((a) => ({ id: a.id, label: PROVIDER_LABEL[a.id] ?? a.id, pct: a.pct, unavailable: a.unavailable })) }
    : null
  return { tickets: rows, projects: projectRows, counts, cycle, ...opts }
}

/** The ticket a workspace belongs to, from its branch (sf/sri-12-...) or folder name (sri-12). */
export function ticketForWorkspace(rows: TicketRow[], ctx: { branch?: string | null; displayName?: string | null } | null): TicketRow | null {
  if (!ctx) return null
  const key = /(?:^|\/)sf\/([a-z][a-z0-9]*-\d+)/.exec(ctx.branch ?? '')?.[1] ?? /^(?:\S+\s)?([A-Za-z][A-Za-z0-9]*-\d+)\b/.exec(ctx.displayName ?? '')?.[1]?.toLowerCase()
  return rows.find((r) => r.branchKey === key) ?? null
}

export interface StatusBar {
  text: string
  tone: Tone
  tooltip: string
}

export function statusBar(s: Snapshot): StatusBar {
  const c = s.counts
  const active = c.running + c.needs_input + c.failed
  if (!s.tickets.length && !c.closed) return { text: 'Factory idle', tone: 'neutral', tooltip: 'No Software Factory tickets yet' }
  const parts = [`${c.running}▶`]
  if (c.needs_input) parts.push(`${c.needs_input}🔴`)
  if (c.failed) parts.push(`${c.failed}❌`)
  parts.push(`${c.done + c.closed}✅`)
  const due = s.tickets.filter((t) => t.compactDue).map((t) => t.id)
  return {
    text: `Factory ${parts.join(' ')}`,
    tone: c.needs_input || c.failed ? 'danger' : due.length ? 'warning' : active ? 'accent' : 'success',
    tooltip: [`${active} active, ${c.ready} ready, ${c.blocked} blocked`, c.needs_input ? `Needs input: ${s.tickets.filter((t) => t.status === 'needs_input').map((t) => t.id).join(', ')}` : null, due.length ? `Compact soon: ${due.join(', ')}` : null]
      .filter(Boolean)
      .join('\n')
  }
}

export interface Notice {
  key: string // dedupe key
  title: string
  body: string
}

/** Notifications for changes between two snapshots: needs input, failed, done, compaction due. */
export function transitions(prev: Record<string, { status: TicketStatus; stage: string | null; compactDue: boolean }>, next: Snapshot): Notice[] {
  const out: Notice[] = []
  for (const t of next.tickets) {
    const p = prev[t.id]
    const stage = t.stageLabel ? ` (${t.stageLabel})` : ''
    if (t.status !== p?.status) {
      if (t.status === 'needs_input') out.push({ key: `${t.id}:input:${t.stage}`, title: `${t.id} needs your input`, body: t.question ? `${t.question.prompt.split('\n')[0].slice(0, 140)}${stage}` : `${t.title}${stage}` })
      if (t.status === 'failed') out.push({ key: `${t.id}:failed:${t.stage}`, title: `${t.id} failed${stage}`, body: t.title })
      if (t.status === 'done' && p) out.push({ key: `${t.id}:done`, title: `${t.id} done ✅`, body: t.title })
    }
    if (t.compactDue && !(p?.compactDue && p.stage === t.stage)) out.push({ key: `${t.id}:compact:${t.stage}`, title: `${t.id}: context ${t.contextPct}%`, body: 'Compaction runs before the next stage; compact now from the Software Factory panel if the agent is idle.' })
  }
  return out
}

export function memo(s: Snapshot): Record<string, { status: TicketStatus; stage: string | null; compactDue: boolean }> {
  return Object.fromEntries(s.tickets.map((t) => [t.id, { status: t.status, stage: t.stage, compactDue: t.compactDue }]))
}

export function expandHome(p: string, home: string): string {
  return p === '~' ? home : p.startsWith('~/') ? `${home}/${p.slice(2)}` : p
}
