// A project plan (written by the planning agent as JSON) and its deterministic application
// to Linear: one issue per ticket, then blocked-by relations. Re-applying is idempotent.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildGraph, findCycle } from './graph.ts'
import type { LinearIssue } from './linear.ts'

export interface PlanTicket {
  key: string // plan-local id, e.g. "api-schema"
  title: string
  description: string
  acceptance: string[]
  estimate?: number
  labels?: string[]
  dependsOn: string[]
}

export interface Plan {
  projectId: string
  summary: string
  tickets: PlanTicket[]
}

export function validatePlan(raw: unknown): Plan {
  const errs: string[] = []
  const p = raw as Plan
  if (typeof p !== 'object' || p === null) throw new Error('plan must be an object')
  if (!p.projectId) errs.push('projectId is required')
  if (!Array.isArray(p.tickets) || p.tickets.length === 0) errs.push('tickets must be a non-empty array')
  const tickets = Array.isArray(p.tickets) ? p.tickets : []
  const keys = new Set<string>()
  for (const [i, t] of tickets.entries()) {
    const where = `tickets[${i}]`
    if (!t.key || !/^[a-z0-9][a-z0-9-]*$/.test(t.key)) errs.push(`${where}.key must be kebab-case`)
    else if (keys.has(t.key)) errs.push(`${where}.key duplicate: ${t.key}`)
    keys.add(t.key)
    if (!t.title?.trim()) errs.push(`${where}.title is required`)
    if (!t.description?.trim()) errs.push(`${where}.description is required`)
    if (!Array.isArray(t.acceptance) || t.acceptance.length === 0) errs.push(`${where}.acceptance needs at least one criterion`)
    if (t.estimate !== undefined && !(Number.isInteger(t.estimate) && t.estimate >= 0 && t.estimate <= 21)) errs.push(`${where}.estimate must be an integer 0..21`)
    if (!Array.isArray(t.dependsOn)) errs.push(`${where}.dependsOn must be an array`)
  }
  for (const t of tickets) for (const d of Array.isArray(t.dependsOn) ? t.dependsOn : []) if (!keys.has(d)) errs.push(`${t.key} depends on unknown ticket ${d}`)
  if (!errs.length) {
    const cycle = findCycle(Object.fromEntries(tickets.map((t) => [t.key, t.dependsOn])))
    if (cycle) errs.push(`dependency cycle: ${cycle.join(' -> ')}`)
  }
  if (errs.length) throw new Error(`invalid plan:\n- ${errs.join('\n- ')}`)
  return p
}

export function ticketBody(t: PlanTicket, deps: string[]): string {
  return [
    t.description.trim(),
    '',
    '## Acceptance criteria',
    ...t.acceptance.map((a) => `- [ ] ${a}`),
    '',
    deps.length ? `Depends on: ${deps.join(', ')}` : 'No dependencies: can start immediately.',
    '',
    `<!-- sf:key=${t.key} -->`
  ].join('\n')
}

export interface PlanSink {
  createIssue(input: { title: string; body: string; project?: string; estimate?: number | null; labels?: string[] }): LinearIssue
  addBlockedBy(identifier: string, blocker: string): void
}

export interface AppliedPlan {
  projectId: string
  keys: Record<string, string> // plan key -> Linear identifier
  relations: string[] // "SRI-3<-SRI-2" (blocked <- blocker) already added
}

/** Apply a validated plan. Progress is checkpointed after every write so a crash resumes cleanly. */
export function applyPlan(plan: Plan, sink: PlanSink, checkpointDir: string): AppliedPlan {
  mkdirSync(checkpointDir, { recursive: true })
  const file = join(checkpointDir, `plan-${plan.projectId}.json`)
  const applied: AppliedPlan = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { projectId: plan.projectId, keys: {}, relations: [] }
  const save = () => writeFileSync(file, JSON.stringify(applied, null, 2) + '\n')
  const g = buildGraph(plan.tickets.map((t) => ({ id: t.key, title: t.title, blockedBy: t.dependsOn })))
  const byKey = Object.fromEntries(plan.tickets.map((t) => [t.key, t]))
  for (const key of g.levels.flat()) {
    if (applied.keys[key]) continue
    const t = byKey[key]
    const issue = sink.createIssue({
      title: t.title,
      body: ticketBody(t, t.dependsOn.map((d) => applied.keys[d])),
      // `local-` projects exist only in the factory: the issue is created without a Linear project.
      project: plan.projectId.startsWith('local-') ? undefined : plan.projectId,
      estimate: t.estimate ?? null,
      labels: t.labels
    })
    applied.keys[key] = issue.identifier
    save()
  }
  for (const t of plan.tickets) {
    for (const d of t.dependsOn) {
      const rel = `${applied.keys[t.key]}<-${applied.keys[d]}`
      if (applied.relations.includes(rel)) continue
      sink.addBlockedBy(applied.keys[t.key], applied.keys[d])
      applied.relations.push(rel)
      save()
    }
  }
  return applied
}
