// Factory operations: the verbs behind `sf`, the Action Center API and the Orca plugin.
import { appendLog } from './heal.ts'
import { join } from 'node:path'
import { initialLaunch } from './agent.ts'
import { startPlanning, startScoping } from './scope.ts'
import { answerInput, withHistory } from './question.ts'
import { LEAN_SKIP, type FactoryConfig, type StageId } from './config.ts'
import type { Runner } from './exec.ts'
import { bootstrapRepo, slugify } from './github.ts'
import { buildGraph, layoutGraph, readyTickets, type Graph, type Layout } from './graph.ts'
import type { LinearIssue, LinearProject } from './linear.ts'
import type { Tracker } from './tracker.ts'
import { pathSelector, type Orca } from './orca.ts'
import { contextPct, firstStage, STAGES, stageDef } from './pipeline.ts'
import { providerPrompt } from './providers.ts'
import type { AskLevel, HistoryEntry, ProjectRecord, Question, Store, TicketRecord } from './state.ts'
import { sidebarName, STATUS_COLOR, statusFromLinear, type TicketStatus } from './status.ts'

export interface Deps {
  cfg: FactoryConfig
  run: Runner
  store: Store
  /** The ticket tracker (GitHub Issues by default; the field keeps its old name). */
  linear: Tracker
  orca: Orca
  /** Absolute path of this factory checkout (for skills and the sf binary). */
  factoryRoot: string
}

export const ACTIVE: TicketStatus[] = ['running', 'needs_input', 'failed']

export const sfCommand = (d: Deps): string => `node --no-warnings=ExperimentalWarning ${shq(join(d.factoryRoot, 'bin', 'sf.ts'))}`

/** Shell-quote one argument for a POSIX shell. */
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

// ---------- projects ----------

/** Projects in "started" status (GitHub: labelled sf:started) the factory has not seen yet. */
export async function detectNewProjects(d: Deps): Promise<LinearProject[]> {
  const all = await d.linear.listProjects()
  return all.filter((p) => p.statusType === 'started' && !d.store.getProject(p.id))
}

/** Create the repo, push it, register it in Orca, and start the planning agent. */
export function bootstrapProject(d: Deps, p: LinearProject, opts: { launchPlanner: boolean } = { launchPlanner: true }): ProjectRecord {
  const slug = slugify(p.name)
  const repo = bootstrapRepo(d.cfg, d.run, { name: p.name, slug, description: p.description ?? '', url: p.url })
  const orcaRepoId = d.orca.addRepo(repo.localPath)
  const existing = d.store.getProject(p.id)
  const rec = d.store.putProject({
    id: p.id,
    name: p.name,
    slug,
    url: p.url,
    repo: repo.repo,
    localPath: repo.localPath,
    orcaRepoId,
    phase: existing?.phase === 'planned' ? 'planned' : 'bootstrapped',
    createdAt: existing?.createdAt ?? d.store.now()
  })
  // New projects are researched and scoped first (the scope agent then opens the planner);
  // with scoping off, the planner starts straight away.
  if (opts.launchPlanner && rec.phase !== 'planned') {
    if (d.cfg.scoping.enabled) startScoping(d, p.id)
    else startPlanning(d, p.id)
  }
  return rec
}

/** Record a plan's tickets for a factory-only (`local-`) project, which the tracker cannot list. */
export function adoptPlanTickets(d: Deps, projectId: string, identifiers: string[]): void {
  for (const id of identifiers) {
    const issue = d.linear.getIssue(id)
    const status = d.linear.blockedBy(id).length ? 'blocked' : 'ready'
    d.store.upsertTicket(id, (t) => t ?? { identifier: id, projectId, title: issue.title, url: issue.url, estimate: issue.estimate, labels: issue.labels, stages: {}, status })
  }
}

/**
 * Retire a ticket that a replan dropped or replaced. Nothing is deleted: the workspace and branch
 * stay; its agent and conductor stop and its open PR is closed. Done work cannot be archived.
 */
export function archiveTicket(d: Deps, identifier: string): void {
  const rec = d.store.getTicket(identifier)
  if (!rec || rec.status === 'closed') return
  if (rec.status === 'done') throw new Error(`${identifier} is done; a replan never redoes or archives finished work`)
  // Closed first, so the conductor and supervisor leave it alone while its panes go away.
  d.store.updateTicket(identifier, (t) => ({
    ...withHistory(t, { at: d.store.now(), stage: t.stage ?? null, event: 'close', note: 'archived by a replan; workspace and branch kept' }),
    status: 'closed',
    agentTerminal: undefined,
    conductorTerminal: undefined,
    question: null,
    pendingPrompt: null
  }))
  for (const term of [rec.conductorTerminal, rec.agentTerminal]) {
    try {
      if (term) d.orca.closeTerminal(term)
    } catch {
      // already gone
    }
  }
  if (rec.prUrl && rec.worktreePath) d.run('gh', ['pr', 'close', rec.prUrl], { cwd: rec.worktreePath })
  try {
    if (rec.worktreeSelector) d.orca.setWorkspace(rec.worktreeSelector, { displayName: `🗄 ${identifier} archived` })
  } catch {
    // the label is cosmetic
  }
}

/** Move a factory-only project's tickets into a real tracker project and re-key its records. */
export function linkProject(d: Deps, localId: string, trackerProjectId: string): ProjectRecord {
  const local = d.store.getProject(localId)
  if (!local) throw new Error(`unknown project: ${localId}`)
  if (!localId.startsWith('local-')) throw new Error(`${localId} is already a tracker project`)
  for (const t of d.store.listTickets(localId)) {
    d.linear.setProject(t.identifier, trackerProjectId)
    d.store.updateTicket(t.identifier, (r) => ({ ...r, projectId: trackerProjectId }))
  }
  const { updatedAt: _u, ...rest } = local
  return d.store.putProject({ ...rest, id: trackerProjectId })
}

export function markPlanned(d: Deps, projectId: string): ProjectRecord {
  return d.store.updateProject(projectId, (p) => ({ ...p, phase: 'planned' }))
}

// ---------- graph / action center view ----------

export interface TicketView {
  id: string
  title: string
  url: string
  level: number
  blockedBy: string[]
  blocks: string[]
  status: TicketStatus
  color: string
  stage: StageId | null
  stageLabel: string | null
  stages: { id: StageId; label: string; status: string; provider: string | null; model: string | null }[]
  linearState: string
  contextPct: number | null
  hasTerminal: boolean
  hasWorkspace: boolean
  agentState: string | null
  provider: string | null
  model: string | null
  retries: number
  question: Question | null
  history: HistoryEntry[]
  run: number
  prUrl: string | null
}

export interface ProjectView {
  project: ProjectRecord
  tickets: TicketView[]
  levels: string[][]
  layout: Layout
  ready: string[]
  counts: Record<TicketStatus, number>
  /** Current dependency stage of a running project (0-based), null when none/finished. */
  level: number | null
  /** Which design decisions wait for you here (the project's choice, else the factory default). */
  askLevel: AskLevel
}

/** Status of one ticket from the tracker plus the factory's own record. */
export function ticketStatus(issue: LinearIssue, rec: TicketRecord | null, depsDone: boolean): TicketStatus {
  if (rec && (ACTIVE.includes(rec.status) || rec.status === 'closed')) return rec.status
  if (rec?.status === 'done') return 'done'
  return statusFromLinear(issue.stateType, depsDone)
}

export function projectView(d: Deps, projectId: string): ProjectView {
  const project = d.store.getProject(projectId)
  if (!project) throw new Error(`unknown project: ${projectId}`)
  // The tracker's project issues plus tickets adopted into this project with `sf start --project`.
  // Projects with a `local-` id exist only in the factory, so the tracker is not asked for them.
  const listed = (projectId.startsWith('local-') ? [] : d.linear.listProjectIssues(projectId)).filter((i) => i.identifier !== project.summaryTicket)
  const known = new Set(listed.map((i) => i.identifier))
  const adopted = d.store
    .listTickets(projectId)
    .filter((t) => !known.has(t.identifier))
    .map((t) => ({ ...d.linear.getIssue(t.identifier), projectId }))
  const issues = [...listed, ...adopted]
  const byId = Object.fromEntries(issues.map((i) => [i.identifier, i]))
  const g: Graph = buildGraph(issues.map((i) => ({ id: i.identifier, title: i.title, blockedBy: d.linear.blockedBy(i.identifier) })))
  const status: Record<string, TicketStatus> = {}
  const resolve = (id: string): TicketStatus => {
    if (status[id]) return status[id]
    const depsDone = g.nodes[id].blockedBy.every((x) => ['done', 'closed'].includes(resolve(x)))
    status[id] = ticketStatus(byId[id], d.store.getTicket(id), depsDone)
    return status[id]
  }
  const tickets: TicketView[] = g.levels.flat().map((id) => {
    const rec = d.store.getTicket(id)
    const s = resolve(id)
    return {
      id,
      title: byId[id].title,
      url: byId[id].url,
      level: g.nodes[id].level,
      blockedBy: g.nodes[id].blockedBy,
      blocks: g.nodes[id].blocks,
      status: s,
      color: STATUS_COLOR[s],
      stage: rec?.stage ?? null,
      stageLabel: rec?.stage ? stageDef(rec.stage).label : null,
      stages: STAGES.map((st) => ({ id: st.id, label: st.label, status: rec?.stages[st.id]?.status ?? (d.store.getProject(projectId)?.lean && (LEAN_SKIP as readonly string[]).includes(st.id) ? 'skipped' : 'pending'), provider: rec?.stages[st.id]?.provider ?? null, model: rec?.stages[st.id]?.model ?? null })),
      linearState: byId[id].stateName,
      contextPct: contextPct(rec?.contextTokens ?? null, d.cfg),
      hasTerminal: Boolean(rec?.agentTerminal),
      hasWorkspace: Boolean(rec?.worktreeSelector) && rec?.status !== 'closed',
      agentState: rec?.agentState ?? null,
      provider: rec?.launch ? (rec.launch.provider ?? 'claude') : null,
      model: rec?.launch?.model || null,
      retries: Object.values(rec?.retries ?? {}).reduce((a: number, b) => a + (b as number), 0),
      question: rec?.question ?? null,
      history: (rec?.history ?? []).slice(-60),
      run: rec?.run ?? 0,
      prUrl: rec?.prUrl ?? null
    }
  })
  const counts = { blocked: 0, ready: 0, running: 0, needs_input: 0, failed: 0, done: 0, closed: 0 } as Record<TicketStatus, number>
  for (const t of tickets) counts[t.status]++
  const isDone = (id: string) => ['done', 'closed'].includes(status[id])
  const isActive = (id: string) => ACTIVE.includes(status[id])
  const finished = (id: string) => ['done', 'closed'].includes(status[id])
  const level = g.levels.findIndex((ids) => ids.some((id) => !finished(id)))
  const tree = { levels: g.levels, blockedBy: Object.fromEntries(tickets.map((t) => [t.id, t.blockedBy])), titles: Object.fromEntries(tickets.map((t) => [t.id, t.title])) }
  if (JSON.stringify(tree) !== JSON.stringify(project.tree)) d.store.updateProject(projectId, (p) => ({ ...p, tree }))
  return { project, tickets, levels: g.levels, layout: layoutGraph(g), ready: readyTickets(g, isDone, isActive), counts, level: level === -1 ? null : level, askLevel: project.askLevel ?? d.cfg.pipeline.askLevel }
}

// ---------- tickets ----------

export function branchFor(issue: Pick<LinearIssue, 'identifier' | 'title'>): string {
  return `sf/${issue.identifier.toLowerCase()}-${slugify(issue.title).slice(0, 40).replace(/-+$/, '')}`
}

/** Create the ticket's workspace, agent pane and conductor pane. The conductor sends stage prompts. */
export function startTicket(d: Deps, identifier: string, opts: { force?: boolean; project?: string } = {}): TicketRecord {
  const existing = d.store.getTicket(identifier)
  if (existing?.agentTerminal && d.orca.terminalAlive(existing.agentTerminal)) {
    throw new Error(`${identifier} is already running; use \`sf act ${identifier}\` to prompt it`)
  }
  const issue = d.linear.getIssue(identifier)
  // A project-less issue can be adopted into a factory project explicitly (or keeps its earlier one).
  issue.projectId ??= opts.project ?? existing?.projectId ?? null
  if (!issue.projectId) throw new Error(`${identifier} has no project (pass --project <factoryProjectId> to adopt it)`)
  const project = d.store.getProject(issue.projectId)
  if (!project?.orcaRepoId || !project.localPath) throw new Error(`project for ${identifier} is not bootstrapped; run \`sf project bootstrap ${issue.projectId}\``)
  if (!opts.force) {
    const open = d.linear.blockedBy(identifier).filter((b) => {
      const r = d.store.getTicket(b)
      // A blocker a replan cancelled no longer blocks (projectView treats `closed` the same way).
      return !(r && ['done', 'closed'].includes(r.status)) && !['completed', 'canceled'].includes(d.linear.getIssue(b).stateType)
    })
    if (open.length) throw new Error(`${identifier} is blocked by ${open.join(', ')} (pass --force to start anyway)`)
  }
  const wt =
    existing?.worktreePath && existing.worktreeSelector
      ? { path: existing.worktreePath }
      : d.orca.createWorktree(project.orcaRepoId, identifier.toLowerCase(), branchFor(issue), d.cfg.tracker.kind === 'linear' ? identifier : null, `origin/${d.cfg.github.baseBranch}`)
  const selector = pathSelector(wt.path)
  d.linear.setState(identifier, d.cfg.linear.states.inProgress)
  // The record (with what the agent pane should launch) must exist before either pane starts.
  d.store.upsertTicket(identifier, (t) => ({
    identifier,
    projectId: issue.projectId as string,
    title: issue.title,
    url: issue.url,
    estimate: issue.estimate,
    labels: issue.labels,
    worktreePath: wt.path,
    worktreeSelector: selector,
    agentTerminal: undefined,
    conductorTerminal: undefined,
    sessionId: null,
    stage: t?.stage ?? null,
    stages: t?.stages ?? {},
    status: 'running',
    agentState: null,
    contextTokens: null,
    // Restarting the agent (pane gone, hand-off, Orca restart) does not undo a stage it already
    // reported, or the conductor would wait forever for a report. The current stage reads 'done'
    // only after this run of it was reported (starting a stage sets it to 'running').
    stageDoneThisTurn: Boolean(t?.stage && t.stages[t.stage]?.status === 'done'),
    prUrl: t?.prUrl ?? null,
    history: t?.history ?? [],
    question: null,
    run: (t?.run ?? 0) + 1,
    launch: initialLaunch({ stage: t?.stage ?? null, launch: t?.launch, estimate: issue.estimate, labels: issue.labels }, d)
  }))
  const agentTerminal = d.orca.createTerminal(selector, `${identifier} agent`, `${sfCommand(d)} agent ${identifier}`, true)
  d.store.updateTicket(identifier, (t) => ({ ...t, agentTerminal }))
  const conductorTerminal = d.orca.splitTerminal(agentTerminal, `${sfCommand(d)} conduct ${identifier}`)
  const rec = d.store.updateTicket(identifier, (t) => ({ ...t, conductorTerminal }))
  syncSidebar(d, rec)
  return rec
}

/** Called by the agent (through `sf stage`) when it finishes or fails a stage. */
export function reportStage(d: Deps, identifier: string, stage: StageId, outcome: 'done' | 'fail', note?: string, prUrl?: string): TicketRecord {
  stageDef(stage)
  const rec = d.store.updateTicket(identifier, (t) => ({
    ...withHistory(t, { at: d.store.now(), stage, event: outcome === 'done' ? 'done' : 'fail', model: t.stages[stage]?.model, note }),
    stages: {
      ...t.stages,
      [stage]: { ...t.stages[stage], status: outcome === 'done' ? 'done' : 'failed', finishedAt: d.store.now(), ...(note ? { note } : {}) }
    },
    stageDoneThisTurn: t.stage === stage ? outcome === 'done' : t.stageDoneThisTurn,
    status: outcome === 'fail' ? 'failed' : t.status === 'failed' ? 'running' : t.status,
    prUrl: prUrl ?? t.prUrl ?? null
  }))
  if (prUrl) d.linear.attach(identifier, prUrl, 'Pull request')
  if (rec.projectId) appendLog(d, rec.projectId, outcome === 'fail' ? 'stage-fail' : 'stage-done', `${identifier} ${stage}${note ? `: ${note}` : ''}`)
  syncSidebar(d, rec)
  return rec
}

/** Run a prompt in the ticket's agent terminal (Action Center / plugin action button). */
export function actOnTicket(d: Deps, identifier: string, prompt?: string): { started: boolean; prompt: string | null } {
  const rec = d.store.getTicket(identifier)
  if (!rec?.agentTerminal || !d.orca.terminalAlive(rec.agentTerminal)) {
    startTicket(d, identifier, { force: true })
    return { started: true, prompt: null }
  }
  const text = prompt?.trim() || providerPrompt(rec.launch?.provider ?? 'claude', identifier, rec.stage ?? firstStage(), d.factoryRoot, false, undefined, d.cfg)
  d.orca.send(rec.agentTerminal, text)
  d.orca.focus(rec.agentTerminal)
  d.store.updateTicket(identifier, (t) => ({ ...t, status: t.status === 'failed' || t.status === 'needs_input' ? 'running' : t.status }))
  return { started: false, prompt: text }
}

/** Answer what a waiting agent asked: an option key is pressed, text is typed and submitted. */
export function answerTicket(d: Deps, identifier: string, answer: string): TicketRecord {
  const rec = d.store.getTicket(identifier)
  if (!rec?.agentTerminal || !d.orca.terminalAlive(rec.agentTerminal)) throw new Error(`${identifier} has no live agent to answer`)
  if (!answer.trim()) throw new Error('empty answer')
  const input = answerInput(rec.question, answer)
  d.orca.send(rec.agentTerminal, input.text, input.enter)
  const label = rec.question?.options.find((o) => o.key === input.text)?.label
  return d.store.updateTicket(identifier, (t) => ({
    ...withHistory(t, { at: d.store.now(), stage: t.stage ?? null, event: 'answer', note: label ? `${input.text}. ${label}` : input.text.slice(0, 200) }),
    question: null,
    status: t.status === 'needs_input' ? 'running' : t.status
  }))
}

export function closeTicket(d: Deps, identifier: string): TicketRecord {
  const rec = d.store.getTicket(identifier)
  if (!rec) throw new Error(`unknown ticket: ${identifier}`)
  if (rec.status !== 'done') throw new Error(`${identifier} is ${rec.status}; only done tickets can be closed`)
  if (rec.worktreeSelector) d.orca.removeWorktree(rec.worktreeSelector)
  return d.store.updateTicket(identifier, (t) => ({ ...t, status: 'closed', agentTerminal: undefined, conductorTerminal: undefined }))
}

/**
 * Whether all of a ticket's work is on GitHub: its workspace has no uncommitted changes and its
 * HEAD is the head of its PR (merged or open) or is already on the base branch.
 */
export function workspacePushed(d: Deps, rec: TicketRecord): boolean {
  const cwd = rec.worktreePath
  if (!cwd) return false
  const git = (args: string[]) => d.run('git', args, { cwd })
  const status = git(['status', '--porcelain'])
  if (status.code !== 0 || status.stdout.trim()) return false
  const head = git(['rev-parse', 'HEAD']).stdout.trim()
  if (!head) return false
  const repo = d.store.getProject(rec.projectId)?.repo
  if (repo && rec.prUrl) {
    const pr = d.run('gh', ['pr', 'view', rec.prUrl, '-R', repo, '--json', 'headRefOid'])
    if (pr.code === 0 && (JSON.parse(pr.stdout) as { headRefOid?: string }).headRefOid === head) return true
  }
  const base = d.cfg.github.baseBranch
  return git(['fetch', '--quiet', 'origin', base]).code === 0 && git(['merge-base', '--is-ancestor', head, `origin/${base}`]).code === 0
}

/**
 * Tidy up after a ticket finishes: close its agent pane, and remove its workspace when all of its
 * work is on GitHub. Otherwise the workspace is kept (and noted in the history) so nothing is lost;
 * `sf close` removes it by hand. The ticket is marked closed before the workspace goes, because
 * removing the workspace also ends the conductor that calls this.
 */
export function autoCloseTicket(d: Deps, identifier: string): 'removed' | 'kept' {
  const rec = d.store.getTicket(identifier)
  if (!rec || rec.status !== 'done') return 'kept'
  if (rec.agentTerminal) {
    try {
      d.orca.closeTerminal(rec.agentTerminal)
    } catch {
      // already gone
    }
  }
  const note = (t: TicketRecord, text: string) => withHistory(t, { at: d.store.now(), stage: t.stage ?? null, event: 'close', note: text })
  if (!rec.worktreeSelector || !workspacePushed(d, rec)) {
    d.store.updateTicket(identifier, (t) => note({ ...t, agentTerminal: undefined }, rec.worktreeSelector ? 'workspace kept: it has work that is not on GitHub (sf close removes it)' : 'agent pane closed'))
    return 'kept'
  }
  d.store.updateTicket(identifier, (t) => note({ ...t, status: 'closed', agentTerminal: undefined, conductorTerminal: undefined }, 'workspace removed: all work is on GitHub'))
  try {
    d.orca.removeWorktree(rec.worktreeSelector)
  } catch (e) {
    d.store.updateTicket(identifier, (t) => note({ ...t, status: 'done' }, `workspace kept: could not remove it (${(e as Error).message.slice(0, 160)})`))
    return 'kept'
  }
  return 'removed'
}

export function postQaReport(d: Deps, identifier: string, report: { passed: number; failed: number; summary: string; details: string }): void {
  const verdict = report.failed === 0 ? '✅ PASS' : '❌ FAIL'
  d.linear.comment(
    identifier,
    [`## Manual QA: ${verdict}`, '', `**${report.passed} passed, ${report.failed} failed**`, '', report.summary, '', '<details><summary>Test details</summary>', '', report.details, '', '</details>'].join('\n')
  )
}

const BOARD: Record<TicketStatus, string> = {
  blocked: 'todo',
  ready: 'todo',
  running: 'in-progress',
  needs_input: 'in-progress',
  failed: 'in-progress',
  done: 'completed',
  closed: 'completed'
}

/** Reflect a ticket's status in Orca's left pane (name + board column). */
export function syncSidebar(d: Deps, rec: TicketRecord): void {
  if (!rec.worktreeSelector || rec.status === 'closed') return
  const label = rec.stage ? stageDef(rec.stage).label : null
  const reviewing = rec.stage && ['advisor', 'simplify', 'security_review', 'code_review', 'qa'].includes(rec.stage)
  d.orca.setWorkspace(rec.worktreeSelector, {
    displayName: sidebarName(rec.identifier, rec.title, rec.status, label, rec.launch?.provider),
    status: rec.status === 'running' && reviewing ? 'in-review' : BOARD[rec.status]
  })
}

/** The live agent cap: the Action Center's override, else supervisor.maxAgents. */
export function maxAgents(d: Deps): number {
  return d.store.getDoc<{ maxAgents?: number }>('supervisor-settings')?.maxAgents ?? d.cfg.supervisor.maxAgents
}

/** The supervisor's latest reading says memory is short, or tickets are parked: start nothing new. */
export function memoryFull(d: Deps): boolean {
  const s = d.store.getDoc<{ beat: number; memory?: { level: string } | null; deferred?: string[] }>('supervisor')
  // A supervisor that is not running says nothing about memory now.
  if (!s || d.store.now() - s.beat > 10 * 60_000) return false
  return Boolean(s.deferred?.length) || (s.memory != null && s.memory.level !== 'ok')
}

/** Start every ready ticket of a project while agents (across all projects) stay under the cap. */
export function startReady(d: Deps, projectId: string): string[] {
  if (memoryFull(d)) return []
  const view = projectView(d, projectId)
  const running = d.store.listTickets().filter((t) => ACTIVE.includes(t.status) && t.agentTerminal).length
  const slots = Math.max(0, maxAgents(d) - running)
  const started: string[] = []
  for (const id of view.ready.slice(0, slots)) {
    startTicket(d, id)
    started.push(id)
  }
  return started
}

/** Action Center deep link: a project page, one of its dependency-stage lanes, or a ticket. */
export function actionCenterLink(d: Deps, projectId?: string, opts: { stage?: number; ticket?: string } = {}): string {
  const base = `http://${d.cfg.server.host}:${d.cfg.server.port}/`
  if (!projectId) return base
  const tail = opts.ticket ? `/ticket/${opts.ticket}` : opts.stage !== undefined ? `/stage/${opts.stage}` : ''
  return `${base}#${encodeURIComponent(projectId)}${tail}`
}

/** Run the Action Center in its own Orca pane so its links keep working. */
export function startWebPane(d: Deps): string {
  return d.orca.createTerminal(pathSelector(d.factoryRoot), 'Action Center', `${sfCommand(d)} serve`, false)
}
