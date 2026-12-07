// Project scoping: before planning, a research agent (the most capable model at high effort) writes
// a detailed, referenced scope from the author's description. It is posted to the project's
// summary ticket and recorded on the project; the planner then plans from it.
import { readFileSync } from 'node:fs'
import { pathSelector } from './orca.ts'
import { shq, type Deps } from './factory.ts'
import type { ProjectRecord } from './state.ts'
import { postToSummary } from './summary.ts'

/** Linear comments have a size limit: split long markdown on line boundaries. */
export function chunk(markdown: string, max = 50_000): string[] {
  const out: string[] = []
  let cur = ''
  for (const line of markdown.split('\n')) {
    if (cur && cur.length + line.length + 1 > max) {
      out.push(cur)
      cur = ''
    }
    cur = cur ? `${cur}\n${line}` : line.slice(0, max)
  }
  return cur ? [...out, cur] : out
}

function project(d: Deps, id: string): ProjectRecord & { localPath: string } {
  const p = d.store.getProject(id)
  if (!p) throw new Error(`unknown project: ${id}`)
  if (!p.localPath) throw new Error(`${p.name} has no local repo`)
  return p as ProjectRecord & { localPath: string }
}

/** Open the scoping agent in the project's repo. */
export function startScoping(d: Deps, id: string): string {
  const p = project(d, id)
  const { model, effort } = d.cfg.scoping
  const cmd = `${d.cfg.agent.command} --model ${model} --effort ${effort} --permission-mode ${d.cfg.agent.permissionMode} ${shq(`/sf-project-scope ${id}`)}`
  const term = d.orca.createTerminal(pathSelector(p.localPath), `Scope: ${p.name}`, cmd, true)
  d.store.updateProject(id, (x) => ({ ...x, scope: { state: 'scoping', at: d.store.now() }, helperTerminals: [...(x.helperTerminals ?? []), term].slice(-10) }))
  return term
}

/** Post the scope file to the summary ticket (in parts if long) and record it on the project. */
export function postScope(d: Deps, id: string, file: string): { ticket: string; parts: number } {
  project(d, id)
  const text = readFileSync(file, 'utf8').trim()
  if (!text) throw new Error(`${file} is empty`)
  const parts = chunk(text)
  let ticket = ''
  parts.forEach((part, i) => {
    ticket = postToSummary(d, id, `${parts.length > 1 ? `## Project scope (${i + 1}/${parts.length})` : '## Project scope'}\n\n${part}`)
  })
  d.store.updateProject(id, (x) => ({ ...x, scope: { state: 'scoped', at: d.store.now(), chars: text.length } }))
  return { ticket, parts: parts.length }
}

/** Open the planner in the project's repo (it plans from the scope when there is one). */
export function startPlanning(d: Deps, id: string): string {
  const p = project(d, id)
  const cmd = `${d.cfg.agent.command} --model ${d.cfg.models.plan} --permission-mode ${d.cfg.agent.permissionMode} ${shq(`/sf-plan-project ${id}`)}`
  const term = d.orca.createTerminal(pathSelector(p.localPath), `Plan: ${p.name}`, cmd, true)
  d.store.updateProject(id, (x) => ({ ...x, helperTerminals: [...(x.helperTerminals ?? []), term].slice(-10) }))
  return term
}
