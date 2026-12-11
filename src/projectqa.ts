// Final QA of a whole project: when every ticket of a run is done, an agent tests the finished
// software end to end (skill sf-project-qa), records screenshots and video, and reports with
// `sf project qa-report`. Results go to the project's summary ticket; the Action Center and the
// plugin show the state and can start it again.
import { basename } from 'node:path'
import { shq, type Deps } from './factory.ts'
import { pathSelector } from './orca.ts'
import { modelFor } from './pipeline.ts'
import type { ProjectQa, ProjectRecord } from './state.ts'
import { postToSummary, uploadAssets } from './summary.ts'

export type ScenarioResult = 'pass' | 'fail' | 'blocked' | 'skipped'

export interface ProjectQaReport {
  passed: number
  failed: number
  summary: string
  scenarios: { name: string; result: ScenarioResult; expected?: string; actual?: string; evidence?: string[] }[]
  /** Free-form markdown (setup, environment, notes); shown folded. */
  details?: string
}

const RESULTS: ScenarioResult[] = ['pass', 'fail', 'blocked', 'skipped']
const ICON: Record<ScenarioResult, string> = { pass: '✅', fail: '❌', blocked: '⛔', skipped: '⏭️' }
const IMAGE = /\.(png|jpe?g|gif|webp)$/i
const VIDEO = /\.(webm|mp4|mov)$/i

function must(d: Deps, id: string): ProjectRecord {
  const p = d.store.getProject(id)
  if (!p) throw new Error(`unknown project: ${id}`)
  return p
}

function setQa(d: Deps, id: string, qa: ProjectQa, message: string): ProjectRecord {
  return d.store.updateProject(id, (p) => {
    const run = p.run ?? { state: 'idle' as const, runs: 0, log: [] }
    return { ...p, run: { ...run, qa, log: [...run.log, { at: d.store.now(), kind: 'qa' as const, message }].slice(-200) } }
  })
}

/** Open the final QA agent in the project's repo. Returns its terminal. */
export function launchProjectQa(d: Deps, id: string): string {
  const p = must(d, id)
  if (!p.localPath) throw new Error(`${p.name} has no local repo`)
  if (p.run?.qa?.state === 'running' && p.run.qa.terminal && d.orca.terminalAlive(p.run.qa.terminal)) throw new Error(`final QA of ${p.name} is already running`)
  const cmd = `${d.cfg.agent.command} --model ${modelFor('qa', {}, d.cfg)} --permission-mode ${d.cfg.agent.permissionMode} ${shq(`/sf-project-qa ${id}`)}`
  const terminal = d.orca.createTerminal(pathSelector(p.localPath), `Final QA: ${p.name}`, cmd, true)
  // Helper terminals get their folder-trust prompts answered by the supervisor.
  d.store.updateProject(id, (x) => ({ ...x, helperTerminals: [...(x.helperTerminals ?? []), terminal].slice(-10) }))
  setQa(d, id, { state: 'running', startedAt: d.store.now(), terminal }, 'final QA started')
  return terminal
}

/** Check a report file's shape; the agent writes it, so nothing is assumed. */
export function parseQaReport(raw: unknown): ProjectQaReport {
  const r = raw as Partial<ProjectQaReport> | null
  if (!r || typeof r !== 'object') throw new Error('QA report must be a JSON object')
  if (!Number.isInteger(r.passed) || !Number.isInteger(r.failed)) throw new Error('QA report needs integer "passed" and "failed"')
  if (typeof r.summary !== 'string' || !r.summary.trim()) throw new Error('QA report needs a "summary"')
  if (!Array.isArray(r.scenarios) || !r.scenarios.length) throw new Error('QA report needs a non-empty "scenarios" list')
  for (const s of r.scenarios) {
    if (!s || typeof s.name !== 'string' || !RESULTS.includes(s.result)) throw new Error(`each scenario needs a "name" and a "result" (${RESULTS.join(', ')})`)
  }
  return r as ProjectQaReport
}

const cell = (s: string | undefined) => (s ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ')

/** Markdown for the summary ticket. `assets` are the uploaded files (name → link). */
export function qaMarkdown(p: ProjectRecord, r: ProjectQaReport, assets: { name: string; url: string }[]): string {
  const link = (name: string) => {
    const a = assets.find((x) => x.name === basename(name))
    return a ? `[${a.name}](${a.url})` : cell(name)
  }
  const verdict = r.failed === 0 ? '✅ PASS' : '❌ FAIL'
  const rows = r.scenarios.map((s, i) => `| ${i + 1} | ${cell(s.name)} | ${ICON[s.result]} ${s.result} | ${cell(s.expected)} | ${cell(s.actual)} | ${(s.evidence ?? []).map(link).join(', ')} |`)
  const shots = assets.filter((a) => IMAGE.test(a.name))
  const videos = assets.filter((a) => VIDEO.test(a.name))
  const other = assets.filter((a) => !IMAGE.test(a.name) && !VIDEO.test(a.name))
  const list = (title: string, xs: { name: string; url: string }[]) => (xs.length ? ['', `### ${title}`, '', ...xs.map((a) => `- [${a.name}](${a.url})`)] : [])
  return [
    `## Final QA${p.run?.runs ? ` (run ${p.run.runs})` : ''}: ${verdict}`,
    '',
    `**${r.passed} passed, ${r.failed} failed** across ${r.scenarios.length} scenarios.`,
    '',
    r.summary.trim(),
    '',
    '| # | Scenario | Result | Expected | Actual | Evidence |',
    '|---|---|---|---|---|---|',
    ...rows,
    ...list('Videos', videos),
    ...list('Screenshots', shots),
    ...list('Other files', other),
    ...(r.details?.trim() ? ['', '<details><summary>Details</summary>', '', r.details.trim(), '', '</details>'] : [])
  ].join('\n')
}

/** Upload the evidence, post the results to the summary ticket and record the outcome. */
export function postProjectQa(d: Deps, id: string, report: ProjectQaReport, files: string[]): ProjectQa {
  const p = must(d, id)
  const folder = `qa-run-${p.run?.runs ?? 0}-${new Date(d.store.now()).toISOString().slice(0, 10)}`
  const assets = files.length ? uploadAssets(d, id, folder, files) : []
  const ticket = postToSummary(d, id, qaMarkdown(p, report, assets))
  // Videos are the quickest way in; put them on the ticket as attachments too (best effort).
  for (const a of assets.filter((x) => VIDEO.test(x.name)).slice(0, 5)) {
    try {
      d.linear.attach(ticket, a.url, `Final QA video: ${a.name}`)
    } catch {
      // the links are in the comment either way
    }
  }
  const prev = p.run?.qa
  const qa: ProjectQa = {
    state: report.failed === 0 ? 'passed' : 'failed',
    startedAt: prev?.startedAt ?? d.store.now(),
    finishedAt: d.store.now(),
    ...(prev?.terminal ? { terminal: prev.terminal } : {}),
    passed: report.passed,
    failed: report.failed,
    summary: report.summary.trim().slice(0, 500),
    ticket,
    assets
  }
  setQa(d, id, qa, `final QA ${qa.state}: ${report.passed} passed, ${report.failed} failed`)
  return qa
}
