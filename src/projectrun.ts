// Project runs: "Start project" lets the supervisor work through the dependency tree. A ticket
// starts as soon as its own dependencies are done (longest chain of dependents first), and the run
// ends when every ticket is done. Pause holds new tickets and new ticket stages; replan pauses the
// run and opens the planner to revise the remaining work.
import { pathSelector } from './orca.ts'
import { shq, type Deps, type ProjectView } from './factory.ts'
import type { ProjectRecord, ProjectRun, RunLogEntry } from './state.ts'
import { projectReport } from './report.ts'
import { postToSummary } from './summary.ts'
import { launchProjectQa } from './projectqa.ts'
import { appendLog } from './heal.ts'
import { afterRun } from './preprod.ts'

export function runOf(p: ProjectRecord): ProjectRun {
  return p.run ?? { state: 'idle', runs: 0, log: [] }
}

function update(d: Deps, id: string, fn: (run: ProjectRun, p: ProjectRecord) => ProjectRun, log: Omit<RunLogEntry, 'at'>): ProjectRecord {
  appendLog(d, id, log.kind, log.message)
  return d.store.updateProject(id, (p) => {
    const next = fn(runOf(p), p)
    return { ...p, run: { ...next, log: [...next.log, { at: d.store.now(), ...log }].slice(-200) } }
  })
}

function must(d: Deps, id: string): ProjectRecord {
  const p = d.store.getProject(id)
  if (!p) throw new Error(`unknown project: ${id}`)
  return p
}

export function startProject(d: Deps, id: string): ProjectRecord {
  const p = must(d, id)
  if (p.phase !== 'planned') throw new Error(`${p.name} has no plan yet; plan it first (sf project replan ${id})`)
  if (runOf(p).state === 'running') throw new Error(`${p.name} is already running`)
  const runs = runOf(p).runs + 1
  return update(d, id, (r) => ({ ...r, state: 'running', runs, startedAt: d.store.now(), finishedAt: undefined, level: null }), { kind: 'started', message: `run ${runs} started` })
}

export function pauseProject(d: Deps, id: string, why = 'paused'): ProjectRecord {
  if (runOf(must(d, id)).state !== 'running') throw new Error(`${id} is not running`)
  return update(d, id, (r) => ({ ...r, state: 'paused' }), { kind: 'paused', message: why })
}

export function resumeProject(d: Deps, id: string): ProjectRecord {
  const state = runOf(must(d, id)).state
  if (state !== 'paused') throw new Error(`${id} is ${state}, not paused`)
  return update(d, id, (r) => ({ ...r, state: 'running' }), { kind: 'resumed', message: 'resumed' })
}

/**
 * Pause (if running) and open the planner in replan mode in the project's repo. `goal` says what
 * should change (one line); without it the planner asks.
 */
export function replanProject(d: Deps, id: string, goal?: string): { project: ProjectRecord; terminal: string } {
  const p = must(d, id)
  if (!p.localPath) throw new Error(`${p.name} has no local repo`)
  const g = (goal ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
  if (runOf(p).state === 'running') pauseProject(d, id, 'paused for replanning')
  const project = update(d, id, (r) => r, { kind: 'replan', message: g ? `planner opened: ${g}` : 'planner opened to revise the remaining work' })
  const cmd = `${d.cfg.agent.command} --model ${d.cfg.models.plan} --permission-mode ${d.cfg.agent.permissionMode} ${shq(`/sf-plan-project ${id} replan${g ? ` ${g}` : ''}`)}`
  const terminal = d.orca.createTerminal(pathSelector(p.localPath), `Replan: ${p.name}`, cmd, true)
  d.store.updateProject(id, (x) => ({ ...x, helperTerminals: [...(x.helperTerminals ?? []), terminal].slice(-10) }))
  return { project: d.store.getProject(id) as ProjectRecord, terminal }
}

export function projectPaused(d: Deps, id: string): boolean {
  return d.store.getProject(id)?.run?.state === 'paused'
}

/**
 * Advance a running project from its view: record stage changes, finish the run when everything
 * is done, and return the tickets to start now: every ready one, longest dependent chain first.
 */
export function advance(d: Deps, view: ProjectView): string[] {
  const id = view.project.id
  // Keep not-yet-started tickets' stored status (shown by sf status and the plugin) in step with
  // their dependencies.
  const waiting = ['ready', 'blocked']
  for (const t of view.tickets) {
    const stored = d.store.getTicket(t.id)?.status
    if (stored && waiting.includes(stored) && waiting.includes(t.status) && stored !== t.status) d.store.updateTicket(t.id, (r) => ({ ...r, status: t.status }))
  }
  const level = view.level
  const run = runOf(must(d, id))
  if (level === null) {
    update(d, id, (r) => ({ ...r, state: 'done', finishedAt: d.store.now(), level: null }), { kind: 'finished', message: `run ${run.runs} finished: all ${view.tickets.length} tickets done` })
    try {
      postToSummary(d, id, projectReport(d, id, run.runs))
    } catch {
      // the report is best effort; the run is finished either way
    }
    // Every ticket passed its own QA; now test the whole project end to end.
    const rounds = (must(d, id).run?.log ?? []).filter((e) => e.message === 'final QA started').length
    if (must(d, id).lean) {
      // Lean project: pre-prod ready phase, then self-healing, then final QA (see preprod.ts).
      try {
        if (rounds >= d.cfg.pipeline.finalQaMaxRounds) update(d, id, (r) => r, { kind: 'qa', message: `final QA stopped after ${rounds} rounds; review the open bugs` })
        else afterRun(d, id)
      } catch (e) {
        update(d, id, (r) => r, { kind: 'preprod', message: `post-run step could not start: ${(e as Error).message}` })
      }
    } else if (d.cfg.pipeline.finalQa && rounds >= d.cfg.pipeline.finalQaMaxRounds) {
      update(d, id, (r) => r, { kind: 'qa', message: `final QA stopped after ${rounds} rounds; review the open bugs` })
    } else if (d.cfg.pipeline.finalQa) {
      try {
        launchProjectQa(d, id)
      } catch (e) {
        update(d, id, (r) => r, { kind: 'qa', message: `final QA could not start: ${(e as Error).message}` })
      }
    }
    return []
  }
  if (run.level !== level) {
    update(d, id, (r) => ({ ...r, level }), { kind: 'stage', message: `stage ${level + 1} of ${view.levels.length}: ${view.levels[level].join(', ')}` })
  }
  const blocks = Object.fromEntries(view.tickets.map((t) => [t.id, t.blocks]))
  const chain = (t: string): number => 1 + Math.max(0, ...blocks[t].map(chain))
  return [...view.ready].sort((a, b) => chain(b) - chain(a))
}

