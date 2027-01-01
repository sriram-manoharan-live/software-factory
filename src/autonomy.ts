// The factory runs without asking anyone: when an agent stops to ask, it is told to take its own
// recommendation. A project in interact mode (`sf interact <project>`) waits for a person instead.
// Destructive or outward-facing permission requests are declined, never approved automatically.
import { answerTicket, reportStage, type Deps } from './factory.ts'
import type { ProjectRecord, Question, TicketRecord } from './state.ts'

export const RISKY = /\brm\s+-[a-z]*[rf]|git\s+push\b.*(\s--force|\s-f\b)|reset\s+--hard|\bsudo\b|\b(curl|wget)\b[^\n]*\|\s*(ba|z)?sh\b|security\s+(delete|find)-|gh\s+repo\s+delete|drop\s+table|--live\b|submit\w*\s+(the\s+|an?\s+)?application|create\w*\s+(an?\s+)?account/i

export const AUTO_REPLY =
  'Nobody will answer: decide yourself. Take the option you recommend, say which and why in one line, and carry on with the stage. Never submit a real job application, create a real account, message anyone, or delete anything outside this workspace; use fixtures or a dry run instead. Report the stage when it is finished.'

/** Automatic answers allowed per stage run before the stage is failed (and retried). */
export const MAX_AUTO_ANSWERS = 5

export function interactive(d: Deps, projectId: string): boolean {
  return !d.cfg.pipeline.autonomous || d.store.getProject(projectId)?.interact === true
}

/** Turn interact mode on or off for a project named by id or name. */
export function setInteract(d: Deps, name: string, on: boolean): ProjectRecord {
  const want = name.trim().toLowerCase()
  const p = d.store.listProjects().find((x) => x.id.toLowerCase() === want || x.name.toLowerCase() === want)
  if (!p) throw new Error(`unknown project: ${name}`)
  return d.store.updateProject(p.id, (x) => ({ ...x, interact: on }))
}

/** What to send for a waiting agent's question. Pure. */
export function autoDecision(q: Question | null | undefined): string {
  if (!q?.options.length) return AUTO_REPLY
  const pick = (re: RegExp) => q.options.find((o) => re.test(o.label))
  const wanted = q.kind === 'permission' && RISKY.test(q.prompt) ? pick(/^no\b/i) : pick(/recommended/i)
  // A risky request with no "No" option gets Escape, which cancels it.
  if (q.kind === 'permission' && RISKY.test(q.prompt) && !wanted) return '\x1b'
  return (wanted ?? q.options[0]).key
}

/** Answer a ticket that is waiting, unless its project is in interact mode. */
export function autoAnswer(d: Deps, rec: TicketRecord): boolean {
  if (rec.status !== 'needs_input' || rec.question?.kind === 'design' || interactive(d, rec.projectId)) return false
  const term = rec.agentTerminal as string
  const history = rec.history ?? []
  const since = history.slice(history.findLastIndex((h) => h.event === 'start') + 1)
  if (rec.stage && since.filter((h) => h.event === 'answer').length >= MAX_AUTO_ANSWERS) {
    reportStage(d, rec.identifier, rec.stage, 'fail', `the agent kept stopping to ask after ${MAX_AUTO_ANSWERS} automatic answers`)
    return true
  }
  const answer = autoDecision(rec.question)
  if (answer === '\x1b') {
    d.orca.send(term, answer, false)
    d.store.updateTicket(rec.identifier, (t) => ({ ...t, status: 'running', question: null }))
    return true
  }
  answerTicket(d, rec.identifier, answer)
  // Codex keeps a long pasted reply in its input box until a second Enter.
  if (answer === AUTO_REPLY && rec.launch?.provider && rec.launch.provider !== 'claude') d.orca.send(term, '\r', false)
  return true
}
