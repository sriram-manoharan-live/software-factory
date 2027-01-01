// Design questions. With askLevel "none" (the default) agents decide every design choice themselves.
// With "major" they stop and ask you about major ones; with "all", minor ones too. An agent raises a
// decision with `sf ask`; the ticket then waits in the "Needs you" panel until you answer.
import { withHistory } from './question.ts'
import { answerTicket, type Deps } from './factory.ts'
import type { AskLevel, DesignLevel, ProjectRecord, Question, TicketRecord } from './state.ts'

export const ASK_LEVELS: readonly AskLevel[] = ['none', 'major', 'all']

export interface DesignOption {
  label: string
  detail?: string
}

export interface DesignAsk {
  level: DesignLevel
  title: string
  context?: string
  options: DesignOption[]
  /** 1-based number of the option the agent would pick. */
  recommend?: number
}

export interface AskResult {
  asked: boolean
  /** What the agent must do next; printed by `sf ask`. */
  message: string
  question?: Question
}

export function askLevelOf(d: Pick<Deps, 'cfg' | 'store'>, projectId: string): AskLevel {
  return d.store.getProject(projectId)?.askLevel ?? d.cfg.pipeline.askLevel
}

/** Whether a decision of this size goes to a person at this ask level. Pure. */
export function wantsAnswer(ask: AskLevel, level: DesignLevel): boolean {
  return ask === 'all' || (ask === 'major' && level === 'major')
}

/** The design-question level of a project named by id or name. */
export function askLevelByName(d: Pick<Deps, 'cfg' | 'store'>, name: string): AskLevel {
  const want = name.trim().toLowerCase()
  const p = d.store.listProjects().find((x) => x.id.toLowerCase() === want || x.name.toLowerCase() === want)
  if (!p) throw new Error(`unknown project: ${name}`)
  return askLevelOf(d, p.id)
}

/** Set the design-question level for a project named by id or name. */
export function setAskLevel(d: Deps, name: string, level: string): ProjectRecord {
  if (!(ASK_LEVELS as readonly string[]).includes(level)) throw new Error(`ask level must be ${ASK_LEVELS.join(', ')}`)
  const want = name.trim().toLowerCase()
  const p = d.store.listProjects().find((x) => x.id.toLowerCase() === want || x.name.toLowerCase() === want)
  if (!p) throw new Error(`unknown project: ${name}`)
  return d.store.updateProject(p.id, (x) => ({ ...x, askLevel: level as AskLevel }))
}

/** Read `--options "Label::detail|Label::detail"` into options. Pure. */
export function parseOptions(raw: string): DesignOption[] {
  const out = raw.split('|').map((part) => {
    const [label, ...rest] = part.split('::')
    return { label: label.trim(), ...(rest.length ? { detail: rest.join('::').trim() } : {}) }
  })
  if (out.length < 2 || out.length > 6 || out.some((o) => !o.label)) throw new Error('give 2 to 6 options, separated by |')
  return out
}

/**
 * An agent hits a design decision. When the level says nobody should be asked, it is told to take its
 * recommendation; otherwise the ticket goes to "Needs you" with the question filled in.
 */
export function askDesign(d: Deps, identifier: string, ask: DesignAsk): AskResult {
  const rec = d.store.getTicket(identifier)
  if (!rec) throw new Error(`unknown ticket: ${identifier}`)
  if (!ask.title.trim()) throw new Error('a design question needs a title')
  if (ask.options.length < 2) throw new Error('a design question needs at least two options')
  const pick = Math.min(Math.max(ask.recommend ?? 1, 1), ask.options.length)
  if (!wantsAnswer(askLevelOf(d, rec.projectId), ask.level)) {
    const o = ask.options[pick - 1]
    return { asked: false, message: `Not asking (${ask.level} design decisions are decided by you here). Take option ${pick}, "${o.label}", note why in the PR, and carry on with the stage.` }
  }
  const question: Question = {
    kind: 'design',
    level: ask.level,
    title: ask.title.trim(),
    prompt: ask.context?.trim() || ask.title.trim(),
    options: ask.options.map((o, i) => ({ key: String(i + 1), label: o.label, ...(o.detail ? { detail: o.detail } : {}) })),
    recommended: String(pick),
    at: d.store.now()
  }
  d.store.updateTicket(identifier, (t) => ({
    ...withHistory({ ...t, status: 'needs_input', question }, { at: d.store.now(), stage: t.stage ?? null, event: 'needs-input', note: `${ask.level} design: ${question.title}`.slice(0, 200) })
  }))
  return { asked: true, message: `Asked (${ask.level}). Do not report the stage. End your turn now; you will be prompted with the decision.`, question }
}

/** Answer a design question with an option number and an optional note; the agent gets the decision as a prompt. */
export function answerDesign(d: Deps, identifier: string, choice: string, note?: string): TicketRecord {
  const rec = d.store.getTicket(identifier)
  const q = rec?.question
  if (q?.kind !== 'design') throw new Error(`${identifier} has no design question waiting`)
  const o = q.options.find((x) => x.key === choice.trim())
  // Free text in place of an option number (the plugin's answer box) is the person's own answer.
  const extra = (o ? note : [choice, note].filter(Boolean).join('. '))?.trim()
  if (!o && !extra) throw new Error(`choose one of ${q.options.map((x) => x.key).join(', ')} or write a note`)
  const text = `Decision on "${q.title}": ${o ? `${o.key}. ${o.label}` : 'your own'}${extra ? `. ${extra}` : ''}. Carry on with the stage with this decision and record it in the PR description.`
  return answerTicket(d, identifier, text)
}
