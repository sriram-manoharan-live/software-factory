// Copy the factory's projects and tickets from Linear into GitHub Issues. Nothing is deleted or
// changed in Linear. Re-running only adds what is missing, so it is safe to repeat.
import type { Deps } from './factory.ts'
import type { GitHubIssues } from './github-issues.ts'
import type { LinearIssue } from './linear.ts'
import type { Tracker } from './tracker.ts'

export interface MigrationReport {
  projects: number
  created: string[]
  skipped: string[]
  relations: number
  padded: number
  failed: { id: string; error: string }[]
}

const STATE = { started: 'In Progress', completed: 'Done', canceled: 'Canceled' } as Record<string, string>

export async function migrateToGitHub(d: Deps, source: Tracker, target: GitHubIssues, opts: { dryRun?: boolean; sleep?: (ms: number) => void; log?: (s: string) => void } = {}): Promise<MigrationReport> {
  const log = opts.log ?? (() => {})
  const pause = opts.sleep ?? (() => {})
  const report: MigrationReport = { projects: 0, created: [], skipped: [], relations: 0, padded: 0, failed: [] }
  const have = new Set((await target.listProjects()).map((p) => p.id))
  const known = target.identifiers()
  const mapped: LinearIssue[] = []
  for (const p of d.store.listProjects()) {
    report.projects++
    if (!have.has(p.id) && !opts.dryRun) {
      const made = await target.createProject(p.name, `Migrated from ${p.url ?? 'Linear'}. Repo: ${p.repo ?? 'none'}.`, true, p.id)
      d.store.updateProject(p.id, (x) => ({ ...x, url: made.url }))
      log(`project ${p.name}`)
    }
    const byId = new Map<string, LinearIssue>()
    if (!p.id.startsWith('local-')) for (const i of source.listProjectIssues(p.id)) byId.set(i.identifier, i)
    for (const t of d.store.listTickets(p.id)) if (!byId.has(t.identifier)) byId.set(t.identifier, source.getIssue(t.identifier))
    for (const i of byId.values()) {
      mapped.push({ ...i, projectId: p.id })
      if (known.has(i.identifier)) {
        report.skipped.push(i.identifier)
        continue
      }
      if (opts.dryRun) {
        report.created.push(i.identifier)
        continue
      }
      try {
        const made = target.createIssue({
          identifier: i.identifier,
          title: i.title,
          body: `${i.description ?? ''}\n\n---\nMigrated from Linear: ${i.url}`,
          project: p.id,
          estimate: i.estimate,
          labels: i.labels,
          state: STATE[i.stateType]
        })
        // Links in the factory's own records (PR bodies, pages) now point at the new issue.
        if (d.store.getTicket(i.identifier)) d.store.updateTicket(i.identifier, (t) => ({ ...t, url: made.url }))
        report.created.push(i.identifier)
        log(`${i.identifier} ${i.title}`)
        pause(700)
      } catch (e) {
        report.failed.push({ id: i.identifier, error: (e as Error).message })
      }
    }
  }
  if (opts.dryRun) return report
  for (const i of mapped) {
    for (const blocker of source.blockedBy(i.identifier)) {
      try {
        if (!target.blockedBy(i.identifier).includes(blocker)) {
          target.addBlockedBy(i.identifier, blocker)
          report.relations++
          pause(300)
        }
      } catch (e) {
        report.failed.push({ id: `${i.identifier}<-${blocker}`, error: (e as Error).message })
      }
    }
  }
  const highest = mapped.reduce((m, i) => Math.max(m, Number(/-(\d+)$/.exec(i.identifier)![1])), 0)
  report.padded = target.padTo(highest)
  return report
}
