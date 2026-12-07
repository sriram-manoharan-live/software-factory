// Each project has one Linear "summary" ticket, created when it is planned. It is never worked
// (excluded from the dependency tree); it collects the plan, every run report, and links to the
// test assets (screenshots, logs) recorded for a run, which are kept on the project's GitHub repo
// on a `sf-recordings` branch so they never touch main.
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { must } from './exec.ts'
import type { Deps } from './factory.ts'
import { projectReport } from './report.ts'
import type { ProjectRecord } from './state.ts'

export const RECORDINGS_BRANCH = 'sf-recordings'

export function summaryTitle(p: Pick<ProjectRecord, 'name'>): string {
  return `${p.name}: project summary & test recordings`
}

/** The project's summary ticket, created on first use (and remembered on the project). */
export function ensureSummaryTicket(d: Deps, projectId: string): string {
  const p = d.store.getProject(projectId)
  if (!p) throw new Error(`unknown project: ${projectId}`)
  if (p.summaryTicket) return p.summaryTicket
  const issue = d.linear.createIssue({
    title: summaryTitle(p),
    body: [
      `Summary of **${p.name}** kept by the Software Factory. Not a work item: the factory never starts it.`,
      '',
      '- Each plan and replan is posted here with its stage tree.',
      '- Each project run posts its report here when it finishes: run log, every ticket\'s stages, agents, decisions and PRs.',
      `- Test recordings (screenshots, logs) are uploaded to the \`${RECORDINGS_BRANCH}\` branch${p.repo ? ` of https://github.com/${p.repo}` : ''} and linked here.`
    ].join('\n'),
    project: projectId.startsWith('local-') ? undefined : projectId
  })
  d.store.updateProject(projectId, (x) => ({ ...x, summaryTicket: issue.identifier }))
  return issue.identifier
}

/** Comment on the summary ticket (creating it if needed). */
export function postToSummary(d: Deps, projectId: string, markdown: string): string {
  const id = ensureSummaryTicket(d, projectId)
  d.linear.comment(id, markdown)
  return id
}

/** Upload files to the project's recordings branch; returns their GitHub links. */
export function uploadAssets(d: Deps, projectId: string, folder: string, files: string[]): { name: string; url: string }[] {
  const p = d.store.getProject(projectId)
  if (!p?.repo) throw new Error(`project ${projectId} has no GitHub repo for recordings`)
  const repo = p.repo
  if (d.run('gh', ['api', `repos/${repo}/git/ref/heads/${RECORDINGS_BRANCH}`]).code !== 0) {
    const sha = must(d.run, 'gh', ['api', `repos/${repo}/git/ref/heads/${d.cfg.github.baseBranch}`, '--jq', '.object.sha']).trim()
    must(d.run, 'gh', ['api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${RECORDINGS_BRANCH}`, '-f', `sha=${sha}`])
  }
  return files.map((file) => {
    const name = basename(file)
    const path = `recordings/${folder}/${name}`
    // The Contents API takes the file base64-encoded; the body goes on stdin (files can be large).
    const body = JSON.stringify({ message: `Recording ${folder}: ${name}`, branch: RECORDINGS_BRANCH, content: readFileSync(file).toString('base64') })
    must(d.run, 'gh', ['api', '-X', 'PUT', `repos/${repo}/contents/${path}`, '--input', '-'], { input: body, timeoutMs: 300_000 })
    return { name, url: `https://github.com/${repo}/blob/${RECORDINGS_BRANCH}/${path}` }
  })
}

/** Post a run report plus uploaded test assets to the summary ticket. */
export function recordRun(d: Deps, projectId: string, files: string[], run?: number): { ticket: string; assets: { name: string; url: string }[] } {
  const p = d.store.getProject(projectId)
  if (!p) throw new Error(`unknown project: ${projectId}`)
  const n = run ?? p.run?.runs ?? 0
  const folder = `run-${n}-${new Date(d.store.now()).toISOString().slice(0, 10)}`
  const assets = files.length ? uploadAssets(d, projectId, folder, files) : []
  const extra = assets.length ? ['### Test recordings', '', ...assets.map((a) => `- [${a.name}](${a.url})`)] : []
  return { ticket: postToSummary(d, projectId, projectReport(d, projectId, run, extra)), assets }
}
