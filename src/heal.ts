// Self-healing module. While a project runs, the factory logs what happens (run events,
// supervisor events, failed stages) to <home>/logs/<projectId>/run.log; a project can add its own
// logs in `.sf/heal.json` ({"logs": ["~/.my-app/logs"]}). "Plan healing" opens an agent
// (skill sf-heal) that reads the logs, finds bugs and adds fix tickets as a final stage of the
// dependency tree. "Work on healing fixes" runs those tickets and then purges the analysed logs.
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { shq, type Deps } from './factory.ts'
import { pathSelector } from './orca.ts'
import { modelFor } from './pipeline.ts'
import { runOf, startProject } from './projectrun.ts'
import type { ProjectHeal, ProjectRecord } from './state.ts'

const must = (d: Deps, id: string): ProjectRecord => {
  const p = d.store.getProject(id)
  if (!p) throw new Error(`unknown project: ${id}`)
  return p
}

export const logDir = (d: Deps, id: string): string => join(d.cfg.home, 'logs', id)
export const logFile = (d: Deps, id: string): string => join(logDir(d, id), 'run.log')

/** Append one line to the project's log. Logging never breaks a run. */
export function appendLog(d: Deps, id: string, kind: string, message: string): void {
  try {
    mkdirSync(logDir(d, id), { recursive: true, mode: 0o700 })
    appendFileSync(logFile(d, id), `${new Date(d.store.now()).toISOString()} ${kind.padEnd(14)} ${message.replace(/\s*\n\s*/g, ' ⏎ ')}\n`, { mode: 0o600 })
  } catch {
    // best effort
  }
}

/** Files that make up the project's factory log (empty when nothing was logged yet). */
export function logFiles(d: Deps, id: string): string[] {
  const dir = logDir(d, id)
  return existsSync(dir) ? readdirSync(dir).map((f) => join(dir, f)) : []
}

function setHeal(d: Deps, id: string, fn: (h: ProjectHeal | undefined) => ProjectHeal): ProjectRecord {
  return d.store.updateProject(id, (p) => ({ ...p, heal: fn(p.heal) }))
}

/** Open the healing planner: it analyses the logs and creates fix tickets after the existing ones. */
export function planHealing(d: Deps, id: string): string {
  const p = must(d, id)
  if (!p.localPath) throw new Error(`${p.name} has no local repo`)
  if (p.heal?.state === 'planning' && d.orca.terminalAlive(p.heal.terminal as string)) throw new Error(`healing of ${p.name} is already being planned`)
  const cmd = `${d.cfg.agent.command} --model ${modelFor('plan', {}, d.cfg)} --permission-mode ${d.cfg.agent.permissionMode} ${shq(`/sf-heal ${id}`)}`
  const terminal = d.orca.createTerminal(pathSelector(p.localPath), `Plan healing: ${p.name}`, cmd, true)
  d.store.updateProject(id, (x) => ({ ...x, helperTerminals: [...(x.helperTerminals ?? []), terminal].slice(-10) }))
  setHeal(d, id, () => ({ state: 'planning', at: d.store.now(), terminal }))
  appendLog(d, id, 'heal', 'planning started')
  return terminal
}

/** The planner reports the tickets it created (or that it found nothing to fix). */
export function healingPlanned(d: Deps, id: string, tickets: string[], summary?: string): ProjectHeal {
  must(d, id)
  const heal: ProjectHeal = { state: tickets.length ? 'planned' : 'clean', at: d.store.now(), tickets, ...(summary ? { summary: summary.slice(0, 500) } : {}) }
  setHeal(d, id, () => heal)
  return heal
}

/** Delete the project's logs; what was analysed is gone, new runs log from scratch. */
export function purgeLogs(d: Deps, id: string): number {
  must(d, id)
  const files = logFiles(d, id)
  rmSync(logDir(d, id), { recursive: true, force: true })
  return files.length
}

/** Run the healing tickets (a new run over the not-yet-done tickets), then purge the analysed logs. */
export function workOnHealing(d: Deps, id: string): { project: ProjectRecord; purged: number } {
  const p = must(d, id)
  if (!p.heal?.tickets?.length) throw new Error(`${p.name} has no healing tickets; plan healing first (sf heal plan ${id})`)
  if (runOf(p).state === 'running') throw new Error(`${p.name} is already running`)
  startProject(d, id)
  const purged = purgeLogs(d, id)
  appendLog(d, id, 'heal', `fixing ${p.heal.tickets.join(', ')}; ${purged} analysed log file(s) purged`)
  setHeal(d, id, (h) => ({ ...(h as ProjectHeal), state: 'fixing' as const, at: d.store.now() }))
  return { project: must(d, id), purged }
}
