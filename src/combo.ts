// Combo testing: merge several features' PR branches onto latest main in a fresh Orca workspace,
// report conflicts, each feature's diff and tests, then hand off to /sf-combo-test, whose summary
// is posted to every ticket involved.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { must } from './exec.ts'
import { shq, type Deps } from './factory.ts'
import { modelFor } from './pipeline.ts'
import { pathSelector } from './orca.ts'
import { prRef } from './review.ts'

export interface ComboFeature {
  ticket: string
  title: string
  pr: string
  branch: string
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  merged: 'merged' | 'already-on-main' | 'conflict' | 'skipped'
  conflicts: string[]
  files: string[]
  tests: string[]
  stat: string
}

export interface ComboManifest {
  id: string
  projectId: string
  worktreePath: string
  branch: string
  base: string
  features: ComboFeature[]
  createdAt: number
}

export const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/

/** Tickets to combine: those given, else every ticket of the project with a recorded PR. */
export function comboTickets(d: Deps, projectId: string, ids: string[]): string[] {
  if (ids.length) return ids
  return d.store
    .listTickets(projectId)
    .filter((t) => t.prUrl && t.status !== 'closed')
    .map((t) => t.identifier)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

export function prepareCombo(d: Deps, projectId: string, ids: string[], stamp: string): ComboManifest {
  const project = d.store.getProject(projectId)
  if (!project?.orcaRepoId) throw new Error(`project ${projectId} is not bootstrapped`)
  const tickets = comboTickets(d, projectId, ids)
  if (!tickets.length) throw new Error('no tickets with pull requests to combine')
  const branch = `sf/combo-${stamp}`
  const wt = d.orca.createWorktree(project.orcaRepoId, `combo-${stamp}`, branch, null)
  const cwd = wt.path
  const git = (args: string[]) => must(d.run, 'git', args, { cwd })
  git(['fetch', 'origin'])
  git(['reset', '--hard', 'origin/main'])
  const features: ComboFeature[] = []
  for (const id of tickets) {
    const rec = d.store.getTicket(id)
    if (!rec?.prUrl) {
      features.push({ ticket: id, title: rec?.title ?? id, pr: '', branch: '', state: 'CLOSED', merged: 'skipped', conflicts: [], files: [], tests: [], stat: 'no pull request' })
      continue
    }
    const pr = prRef(rec.prUrl)
    const info = JSON.parse(must(d.run, 'gh', ['pr', 'view', String(pr.number), '-R', pr.repo, '--json', 'headRefName,state'])) as { headRefName: string; state: ComboFeature['state'] }
    const f: ComboFeature = { ticket: id, title: rec.title, pr: rec.prUrl, branch: info.headRefName, state: info.state, merged: 'skipped', conflicts: [], files: [], tests: [], stat: '' }
    if (info.state === 'MERGED') {
      f.merged = 'already-on-main'
    } else if (info.state === 'OPEN') {
      git(['fetch', 'origin', `${info.headRefName}:refs/remotes/origin/${info.headRefName}`])
      const ref = `origin/${info.headRefName}`
      f.files = git(['diff', '--name-only', `origin/main...${ref}`]).split('\n').filter(Boolean)
      f.tests = f.files.filter((p) => TEST_FILE.test(p))
      f.stat = (git(['diff', '--stat', `origin/main...${ref}`]).trim().split('\n').at(-1) as string).trim()
      if (d.run('git', ['merge', '--no-ff', '--no-edit', ref], { cwd }).code === 0) f.merged = 'merged'
      else {
        f.merged = 'conflict'
        f.conflicts = git(['diff', '--name-only', '--diff-filter=U']).split('\n').filter(Boolean)
        git(['merge', '--abort'])
      }
    }
    features.push(f)
  }
  const manifest: ComboManifest = { id: stamp, projectId, worktreePath: cwd, branch, base: 'origin/main', features, createdAt: d.store.now() }
  mkdirSync(join(cwd, '.sf', 'combo'), { recursive: true })
  writeFileSync(join(cwd, '.sf', 'combo', `${stamp}.json`), JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

export function manifestPath(m: ComboManifest): string {
  return join(m.worktreePath, '.sf', 'combo', `${m.id}.json`)
}

export function comboSummary(m: ComboManifest): string {
  const rows = m.features.map((f) => `| ${f.ticket} | ${f.title} | ${f.merged}${f.conflicts.length ? ` (${f.conflicts.join(', ')})` : ''} | ${f.stat || '-'} | ${f.tests.join(', ') || '-'} |`)
  return ['| Ticket | Feature | Merge | Diff | Tests changed |', '|---|---|---|---|---|', ...rows].join('\n')
}

/** Open the combo workspace's test agent running /sf-combo-test on the manifest. */
export function launchComboAgent(d: Deps, m: ComboManifest): string {
  const model = modelFor('qa', {}, d.cfg)
  return d.orca.createTerminal(pathSelector(m.worktreePath), `Combo test ${m.id}`, `${d.cfg.agent.command} --model ${model} --permission-mode ${d.cfg.agent.permissionMode} ${shq(`/sf-combo-test ${manifestPath(m)}`)}`, true)
}

export interface ComboReport {
  passed: number
  failed: number
  summary: string
  details: string
  perTicket?: Record<string, string>
}

/** Post the combined test summary to each ticket in the combo. */
export function postComboReport(d: Deps, m: ComboManifest, r: ComboReport): string[] {
  const verdict = r.failed === 0 ? '✅ PASS' : '❌ FAIL'
  const others = (id: string) => m.features.filter((f) => f.ticket !== id).map((f) => f.ticket)
  const posted: string[] = []
  for (const f of m.features) {
    d.linear.comment(
      f.ticket,
      [
        `## Combo test: ${verdict}`,
        '',
        `Tested together with ${others(f.ticket).join(', ') || 'no other features'} on \`${m.branch}\` (latest main + feature branches).`,
        `**${r.passed} passed, ${r.failed} failed.** This feature: ${f.merged}${f.conflicts.length ? `; conflicts in ${f.conflicts.join(', ')}` : ''}.`,
        r.perTicket?.[f.ticket] ? `\n${r.perTicket[f.ticket]}` : '',
        '',
        r.summary,
        '',
        comboSummary(m),
        '',
        '<details><summary>Test details</summary>',
        '',
        r.details,
        '',
        '</details>'
      ].join('\n')
    )
    posted.push(f.ticket)
  }
  return posted
}

