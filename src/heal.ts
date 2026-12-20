// Self-healing module. While a project runs, the factory logs what happens (run events,
// supervisor events, failed stages) to <home>/logs/<projectId>/run.log; a project can add its own
// logs in `.sf/heal.json` ({"logs": ["~/.my-app/logs"]}). "Plan healing" opens an agent
// (skill sf-heal) that reads the logs, finds bugs and adds fix tickets as a final stage of the
// dependency tree. "Work on healing fixes" runs those tickets and then purges the analysed logs.
//
// Interaction log (a factory-wide pattern): every project writes what goes wrong while someone
// uses it (uncaught errors, failed requests, broken UI steps found by tests or QA) as JSON lines to
// `<repo>/.sf/logs/interactions.jsonl` (git-ignored). The healing planner reads it with the rest.
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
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

/** Where a project's interaction log lives, relative to its repo. */
export const INTERACTION_LOG = join('.sf', 'logs', 'interactions.jsonl')

/** One thing that went wrong while someone used the project. Never holds personal data. */
export interface InteractionEvent {
  at: string
  /** Who saw it: the running app (client or server), an automated test, or a QA run. */
  source: 'client' | 'server' | 'test' | 'qa'
  /** For example js-error, unhandled-rejection, http-error, console-error, a11y, ui-step. */
  kind: string
  /** Page or route, without query values. */
  route?: string
  /** The user action, e.g. "click Save these filters". */
  action?: string
  message: string
  /** Groups repeats of one root cause (e.g. a hash of kind, route and the top stack frame). */
  fingerprint?: string
  release?: string
}

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g
const LONG_DIGITS = /\b\d[\d -]{7,}\d\b/g
const QUERY = /\?[^\s#]*/g

/** Strip what must never reach a log: emails, long digit runs (phones, IDs, cards), query strings. */
export function redact(text: string): string {
  return text.replace(EMAIL, '[email]').replace(LONG_DIGITS, '[number]').slice(0, 2000)
}

export function interactionLog(d: Deps, id: string): string | null {
  const p = d.store.getProject(id)
  return p?.localPath ? join(p.localPath, INTERACTION_LOG) : null
}

/** Append one interaction event to the project's log (redacted). Logging never breaks anything. */
export function recordInteraction(d: Deps, id: string, e: Omit<InteractionEvent, 'at'> & { at?: string }): string | null {
  const file = interactionLog(d, id)
  if (!file) return null
  const event: InteractionEvent = {
    ...e,
    at: e.at ?? new Date(d.store.now()).toISOString(),
    message: redact(e.message),
    ...(e.route ? { route: e.route.replace(QUERY, '') } : {}),
    ...(e.action ? { action: redact(e.action) } : {})
  }
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600 })
  } catch {
    // best effort
  }
  return file
}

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
  const factory = existsSync(dir) ? readdirSync(dir).map((f) => join(dir, f)) : []
  const interactions = interactionLog(d, id)
  return interactions && existsSync(interactions) ? [...factory, interactions] : factory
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
  const interactions = interactionLog(d, id)
  if (interactions) rmSync(interactions, { force: true })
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
