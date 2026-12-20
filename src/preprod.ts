// Pre-prod ready phase. Lean projects skip simplify, security, code, adversarial and architecture
// review on every ticket; when the run's tickets are all done (or on demand from the dashboard's
// "Prod ready" button) one agent runs all of them over the whole repo (skill sf-preprod), then
// simplify last. After it reports, the project continues: follow-up tickets, self-healing, final QA.
import { shq, type Deps } from './factory.ts'
import { pathSelector } from './orca.ts'
import { modelFor } from './pipeline.ts'
import { appendLog, planHealing, workOnHealing } from './heal.ts'
import { launchProjectQa } from './projectqa.ts'
import { pauseProject, resumeProject, runOf, startProject } from './projectrun.ts'
import type { ProjectRecord } from './state.ts'

const must = (d: Deps, id: string): ProjectRecord => {
  const p = d.store.getProject(id)
  if (!p) throw new Error(`unknown project: ${id}`)
  return p
}

const note = (d: Deps, id: string, message: string): void => {
  appendLog(d, id, 'preprod', message)
  d.store.updateProject(id, (p) => {
    const run = p.run ?? { state: 'idle' as const, runs: 0, log: [] }
    return { ...p, run: { ...run, log: [...run.log, { at: d.store.now(), kind: 'preprod' as const, message }].slice(-200) } }
  })
}

export function setLean(d: Deps, id: string, on: boolean): ProjectRecord {
  must(d, id)
  return d.store.updateProject(id, (p) => ({ ...p, lean: on }))
}

/** Open the pre-prod agent. `demand` pauses a running project until the phase is done. */
export function launchPreprod(d: Deps, id: string, demand = false): string {
  const p = must(d, id)
  if (!p.localPath) throw new Error(`${p.name} has no local repo`)
  if (p.preprod?.state === 'running' && d.orca.terminalAlive(p.preprod.terminal as string)) throw new Error(`pre-prod phase of ${p.name} is already running`)
  const wasRunning = runOf(p).state === 'running'
  if (wasRunning) pauseProject(d, id, 'paused for the pre-prod ready phase')
  const cmd = `${d.cfg.agent.command} --model ${modelFor('code_review', {}, d.cfg)} --permission-mode ${d.cfg.agent.permissionMode} ${shq(`/sf-preprod ${id}`)}`
  const terminal = d.orca.createTerminal(pathSelector(p.localPath), `Pre-prod ready: ${p.name}`, cmd, true)
  d.store.updateProject(id, (x) => ({
    ...x,
    helperTerminals: [...(x.helperTerminals ?? []), terminal].slice(-10),
    preprod: { state: 'running', startedAt: d.store.now(), terminal, ...(demand ? { demand: true } : {}), ...(wasRunning ? { resumeAfter: true } : {}) }
  }))
  note(d, id, demand ? 'pre-prod ready phase started on demand' : 'pre-prod ready phase started')
  return terminal
}

/**
 * The pre-prod agent reports it is finished; `tickets` are follow-ups it created. Follow-ups (and
 * any other open ticket) run next; then the project continues with self-healing and final QA.
 */
export function preprodDone(d: Deps, id: string, summary?: string): ProjectRecord {
  const p = must(d, id)
  if (p.preprod?.state !== 'running') throw new Error(`${p.name} has no running pre-prod phase`)
  d.store.updateProject(id, (x) => ({ ...x, preprod: { ...(x.preprod as NonNullable<ProjectRecord['preprod']>), state: 'done', finishedAt: d.store.now(), ...(summary ? { summary: summary.slice(0, 500) } : {}) } }))
  note(d, id, `pre-prod ready phase done${summary ? `: ${summary.slice(0, 200)}` : ''}`)
  const pre = p.preprod
  if (pre.resumeAfter) resumeProject(d, id)
  else if (!pre.demand) startProject(d, id) // runs follow-up tickets, then finishes and moves on
  return must(d, id)
}

/**
 * After a run finishes: pre-prod (lean projects) -> self-healing -> final QA. Each step is a no-op
 * once done, so this is safe to call after every finished run and every report.
 */
export function afterRun(d: Deps, id: string): void {
  const p = must(d, id)
  if (p.lean && p.preprod?.state !== 'done') {
    if (p.preprod?.state !== 'running') launchPreprod(d, id)
    return
  }
  const h = p.heal
  if (p.lean && !h) {
    planHealing(d, id)
    return
  }
  if (h?.state === 'planning') return
  if (h?.state === 'planned') {
    workOnHealing(d, id) // starts a run for the fix tickets; afterRun runs again when it finishes
    return
  }
  if (d.cfg.pipeline.finalQa) launchProjectQa(d, id)
}
