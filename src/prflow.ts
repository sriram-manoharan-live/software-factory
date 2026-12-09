// Deterministic GitHub flow for a ticket: its branch (off main, named with the ticket number) is
// pushed and a PR to main is opened by `sf pr open`; the factory merges it into main by itself
// once the pipeline's gates pass (`sf pr merge`, run by the conductor's merge stage). A
// `software-factory/pipeline` commit status shows the gate on the PR. Where the repository can
// protect main (public or a paid plan), `github.autoMerge: "github"` also arms GitHub auto-merge.
import { must } from './exec.ts'
import type { Deps } from './factory.ts'
import { withHistory } from './question.ts'
import { prRef } from './review.ts'
import type { TicketRecord } from './state.ts'

export const STATUS_CONTEXT = 'software-factory/pipeline'

/** The ticket's branch must be its own factory branch (sf/<id>-…), never main. */
export function checkBranch(branch: string, identifier: string): void {
  const want = `sf/${identifier.toLowerCase()}`
  if (branch !== want && !branch.startsWith(`${want}-`)) throw new Error(`branch ${branch} is not ${identifier}'s factory branch (${want}-…)`)
}

function ticket(d: Deps, identifier: string): TicketRecord & { worktreePath: string } {
  const rec = d.store.getTicket(identifier)
  if (!rec?.worktreePath) throw new Error(`${identifier} has no workspace; start it first`)
  return rec as TicketRecord & { worktreePath: string }
}

function repoOf(d: Deps, rec: TicketRecord): string {
  const repo = d.store.getProject(rec.projectId)?.repo
  if (!repo) throw new Error(`project ${rec.projectId} has no GitHub repo`)
  return repo
}

function setStatus(d: Deps, repo: string, sha: string, state: 'pending' | 'success' | 'failure', description: string): void {
  // Best effort: a missing status never blocks the flow.
  d.run('gh', ['api', `repos/${repo}/statuses/${sha}`, '-f', `state=${state}`, '-f', `context=${STATUS_CONTEXT}`, '-f', `description=${description.slice(0, 140)}`])
}

export interface OpenedPr {
  url: string
  number: number
  branch: string
  created: boolean
  autoMerge: 'github' | 'factory'
}

/** Push the ticket's branch and open (or reuse) its PR to main. Idempotent. */
export function openPr(d: Deps, identifier: string): OpenedPr {
  const rec = ticket(d, identifier)
  const cwd = rec.worktreePath
  const repo = repoOf(d, rec)
  const base = d.cfg.github.baseBranch
  const branch = must(d.run, 'git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }).trim()
  checkBranch(branch, identifier)
  must(d.run, 'git', ['push', '-u', 'origin', `HEAD:${branch}`], { cwd })
  const existing = d.run('gh', ['pr', 'view', branch, '-R', repo, '--json', 'url,number,state'])
  let url: string
  let created = false
  const open = existing.code === 0 ? (JSON.parse(existing.stdout) as { url: string; number: number; state: string }) : null
  if (open && open.state === 'OPEN') url = open.url
  else {
    const body = [`Linear: ${rec.url ?? identifier}`, '', `Opened by the Software Factory for ${identifier}. It is merged into \`${base}\` automatically once the pipeline (reviews, PR comments, QA) passes.`].join('\n')
    url = must(d.run, 'gh', ['pr', 'create', '-R', repo, '--base', base, '--head', branch, '--title', `${identifier}: ${rec.title}`, '--body-file', '-'], { input: body }).trim().split('\n').pop() as string
    created = true
  }
  const pr = prRef(url)
  const sha = must(d.run, 'git', ['rev-parse', 'HEAD'], { cwd }).trim()
  setStatus(d, repo, sha, 'pending', 'Software Factory pipeline running')
  const armed = d.cfg.github.autoMerge === 'github' && d.run('gh', ['pr', 'merge', String(pr.number), '-R', repo, '--auto', '--squash', '--delete-branch']).code === 0
  d.store.updateTicket(identifier, (t) =>
    withHistory({ ...t, prUrl: url }, { at: d.store.now(), stage: t.stage ?? null, event: 'done', note: `${created ? 'opened' : 'updated'} PR #${pr.number} ${branch} → ${base}${armed ? ' (GitHub auto-merge armed)' : ''}` })
  )
  if (created) d.linear.attach(identifier, url, 'Pull request')
  return { url, number: pr.number, branch, created, autoMerge: armed ? 'github' : 'factory' }
}

/** Names of the PR's CI checks that failed (the factory's own status excluded). */
export function failingChecks(d: Deps, repo: string, number: number): string[] {
  const r = JSON.parse(must(d.run, 'gh', ['pr', 'view', String(number), '-R', repo, '--json', 'statusCheckRollup'])) as { statusCheckRollup?: { name?: string; context?: string; conclusion?: string | null; state?: string | null }[] }
  return (r.statusCheckRollup ?? [])
    .filter((c) => (c.name ?? c.context) !== STATUS_CONTEXT && ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED'].includes(String(c.conclusion ?? c.state)))
    .map((c) => String(c.name ?? c.context))
}

/**
 * Merge the ticket's PR into main (squash, delete the branch), unless it is merged already.
 * Throws with the reason (e.g. conflicts) so the merge stage fails and is retried.
 */
export function mergePr(d: Deps, identifier: string, sleep: (ms: number) => void): { url: string; already: boolean } {
  const rec = ticket(d, identifier)
  const repo = repoOf(d, rec)
  const pr = prRef(rec.prUrl)
  const state = () => (JSON.parse(must(d.run, 'gh', ['pr', 'view', String(pr.number), '-R', repo, '--json', 'state,headRefOid'])) as { state: string; headRefOid: string })
  let s = state()
  if (s.state === 'MERGED') return { url: rec.prUrl as string, already: true }
  if (s.state !== 'OPEN') throw new Error(`PR #${pr.number} is ${s.state.toLowerCase()}`)
  // Never merge over a failing CI check (e.g. the repo's own secret scan); the stage fails and is retried.
  const failing = failingChecks(d, repo, pr.number)
  if (failing.length) throw new Error(`PR #${pr.number} has failing checks: ${failing.join(', ')}`)
  setStatus(d, repo, s.headRefOid, 'success', 'Pipeline passed: reviews, PR comments and QA')
  // GitHub auto-merge (if armed) fires on the green status; give it a moment before merging directly.
  for (let i = 0; i < 4 && s.state === 'OPEN' && d.cfg.github.autoMerge === 'github'; i++) {
    sleep(5000)
    s = state()
  }
  if (s.state !== 'MERGED') {
    const r = d.run('gh', ['pr', 'merge', String(pr.number), '-R', repo, '--squash', '--delete-branch'])
    s = state()
    if (s.state !== 'MERGED') throw new Error(`could not merge PR #${pr.number}: ${(r.stderr || r.stdout).trim().slice(0, 300) || 'still open'}`)
  }
  try {
    d.linear.comment(identifier, `✅ Merged into \`${d.cfg.github.baseBranch}\` by the Software Factory: ${rec.prUrl} (squash, branch deleted). Pipeline: ${Object.entries(rec.stages).filter(([, v]) => v?.status === 'done').map(([k]) => k).join(' → ')}.`)
  } catch {
    // The PR is merged; the Linear note is best effort (e.g. Linear's hourly API limit).
  }
  return { url: rec.prUrl as string, already: false }
}
