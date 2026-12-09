import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { conductTick } from '../src/conductor.ts'
import type { RunResult } from '../src/exec.ts'
import { bootstrapProject, markPlanned, startTicket } from '../src/factory.ts'
import { checkBranch, mergePr, openPr, STATUS_CONTEXT } from '../src/prflow.ts'
import { makeDeps, tmp, type Call } from './fake.ts'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const fail = (stderr = 'nope'): RunResult => ({ code: 1, stdout: '', stderr })

/** A fake GitHub: one PR per branch, merges on request unless `conflict` is set. */
function github(d: ReturnType<typeof makeDeps>) {
  const gh = { prs: [] as { number: number; branch: string; state: string; url: string }[], statuses: [] as string[], conflict: false, autoMergeArmed: false, branch: 'sf/sri-1-scaffold', pushes: 0, viewFails: false, checks: [] as { name?: string; context?: string; conclusion?: string | null; state?: string | null }[] }
  d.world.fail = (c: Call) => {
    const a = c.args
    if (c.cmd === 'git' && a[0] === 'rev-parse' && a[1] === '--abbrev-ref') return ok(`${gh.branch}\n`)
    if (c.cmd === 'git' && a[0] === 'rev-parse') return ok('abc123\n')
    if (c.cmd === 'git' && a[0] === 'push') return gh.pushes++, ok()
    if (c.cmd !== 'gh') return null
    if (a[0] === 'api' && a[1].includes('/statuses/')) return gh.statuses.push(`${a[1].split('/').pop()}:${a.find((x) => x.startsWith('state='))}`), ok()
    if (a[0] === 'pr' && a[1] === 'view' && a.includes('url,number,state')) {
      const pr = gh.prs.find((p) => p.branch === a[2])
      return pr ? ok(JSON.stringify(pr)) : fail('no pull requests found')
    }
    if (a[0] === 'pr' && a[1] === 'view' && a.includes('statusCheckRollup')) return ok(JSON.stringify({ statusCheckRollup: gh.checks }))
    if (a[0] === 'pr' && a[1] === 'view') {
      if (gh.viewFails) return fail('boom')
      const pr = gh.prs.find((p) => String(p.number) === a[2])!
      return ok(JSON.stringify({ state: pr.state, headRefOid: 'abc123' }))
    }
    if (a[0] === 'pr' && a[1] === 'create') {
      const number = gh.prs.length + 1
      const url = `https://github.com/octo/demo/pull/${number}`
      gh.prs.push({ number, branch: a[a.indexOf('--head') + 1], state: 'OPEN', url })
      return ok(`Creating pull request\n${url}\n`)
    }
    if (a[0] === 'pr' && a[1] === 'merge') {
      const pr = gh.prs.find((p) => String(p.number) === a[2])!
      if (a.includes('--auto')) return (gh.autoMergeArmed = true), ok()
      if (gh.conflict) return fail('Pull request is not mergeable: the merge commit cannot be cleanly created')
      pr.state = 'MERGED'
      return ok()
    }
    return null
  }
  return gh
}

function seeded() {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  return d
}

test('branch rule: only the ticket’s own factory branch', () => {
  checkBranch('sf/sri-1-scaffold', 'SRI-1')
  checkBranch('sf/sri-1', 'SRI-1')
  assert.throws(() => checkBranch('main', 'SRI-1'), /not SRI-1's factory branch \(sf\/sri-1-…\)/)
  assert.throws(() => checkBranch('sf/sri-12-x', 'SRI-1'), /not SRI-1's/)
})

test('workspaces branch off origin/main; sf pr open pushes and opens (or reuses) the PR', () => {
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  const create = d.world.calls.find((c) => c.args[0] === 'worktree' && c.args[1] === 'create')!
  assert.equal(create.args[create.args.indexOf('--base-branch') + 1], 'origin/main')
  assert.equal(create.args[create.args.indexOf('--branch') + 1], 'sf/sri-1-scaffold')
  const gh = github(d)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, url: undefined }))
  let r = openPr(d, 'SRI-1')
  assert.match(d.world.calls.find((c) => c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === 'create')!.opts!.input!, /^Linear: SRI-1\n/)
  assert.deepEqual(r, { url: 'https://github.com/octo/demo/pull/1', number: 1, branch: 'sf/sri-1-scaffold', created: true, autoMerge: 'factory' })
  const pcreate = d.world.calls.find((c) => c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === 'create')!
  assert.deepEqual(pcreate.args.slice(0, 10), ['pr', 'create', '-R', 'octo/demo', '--base', 'main', '--head', 'sf/sri-1-scaffold', '--title', 'SRI-1: Scaffold'])
  assert.match(pcreate.opts!.input!, /merged into `main` automatically once the pipeline/)
  assert.deepEqual(gh.statuses, ['abc123:state=pending'])
  assert.equal(gh.pushes, 1)
  let t = d.store.getTicket('SRI-1')!
  assert.equal(t.prUrl, r.url)
  assert.match(t.history!.at(-1)!.note!, /^opened PR #1 sf\/sri-1-scaffold → main$/)
  assert.deepEqual(d.world.issues['SRI-1'].attachments, [r.url])
  // second run: same PR, pushed again, not re-attached
  r = openPr(d, 'SRI-1')
  assert.deepEqual([r.created, r.number, gh.prs.length, gh.pushes], [false, 1, 1, 2])
  assert.equal(d.world.issues['SRI-1'].attachments.length, 1)
  // a closed PR for the branch: a new one is opened
  gh.prs[0].state = 'CLOSED'
  assert.equal(openPr(d, 'SRI-1').number, 2)
  // GitHub auto-merge mode arms it
  d.cfg.github.autoMerge = 'github'
  assert.equal(openPr(d, 'SRI-1').autoMerge, 'github')
  assert.equal(gh.autoMergeArmed, true)
  t = d.store.getTicket('SRI-1')!
  assert.match(t.history!.at(-1)!.note!, /GitHub auto-merge armed/)
  // never from main or someone else's branch
  gh.branch = 'main'
  assert.throws(() => openPr(d, 'SRI-1'), /not SRI-1's factory branch/)
  assert.throws(() => openPr(d, 'SRI-404'), /no workspace/)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, projectId: 'nope' }))
  assert.throws(() => openPr(d, 'SRI-1'), /has no GitHub repo/)
  assert.equal(STATUS_CONTEXT, 'software-factory/pipeline')
  assert.ok(rec)
})

test('sf pr merge: green status, squash merge into main, Linear comment; idempotent; errors', () => {
  const d = seeded()
  startTicket(d, 'SRI-1')
  const gh = github(d)
  openPr(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stages: { plan: { status: 'done' }, qa: { status: 'done' } } }))
  const r = mergePr(d, 'SRI-1', () => {})
  assert.deepEqual(r, { url: 'https://github.com/octo/demo/pull/1', already: false })
  assert.equal(gh.prs[0].state, 'MERGED')
  assert.deepEqual(gh.statuses.slice(-1), ['abc123:state=success'])
  const merge = d.world.calls.find((c) => c.args[1] === 'merge' && c.cmd === 'gh')!
  assert.ok(merge.args.includes('--squash') && merge.args.includes('--delete-branch'))
  assert.match(d.world.issues['SRI-1'].comments.at(-1)!, /^✅ Merged into `main` by the Software Factory: https:\/\/github.com\/octo\/demo\/pull\/1 .*Pipeline: plan → qa\.$/)
  assert.deepEqual(mergePr(d, 'SRI-1', () => {}), { url: 'https://github.com/octo/demo/pull/1', already: true })
  gh.prs[0].state = 'CLOSED'
  assert.throws(() => mergePr(d, 'SRI-1', () => {}), /PR #1 is closed/)
  gh.prs[0].state = 'OPEN'
  gh.conflict = true
  assert.throws(() => mergePr(d, 'SRI-1', () => {}), /could not merge PR #1: Pull request is not mergeable/)
  // GitHub auto-merge mode waits briefly for GitHub before merging itself
  d.cfg.github.autoMerge = 'github'
  gh.conflict = false
  let waits = 0
  mergePr(d, 'SRI-1', () => {
    if (++waits === 2) gh.prs[0].state = 'MERGED'
  })
  assert.equal(waits, 2)
  gh.prs[0].state = 'OPEN'
  waits = 0
  mergePr(d, 'SRI-1', () => void waits++)
  assert.equal(waits, 4, 'falls back to merging itself')
  // a failing CI check (the factory's own status aside) blocks the merge; pending/passing do not
  d.cfg.github.autoMerge = 'factory'
  gh.prs[0].state = 'OPEN'
  gh.checks = [{ name: 'check', conclusion: 'SUCCESS' }, { name: 'gitleaks', conclusion: 'FAILURE' }, { context: STATUS_CONTEXT, state: 'FAILURE' }, { context: 'ci/legacy', state: 'ERROR' }, { name: 'slow', conclusion: null, state: 'PENDING' }]
  assert.throws(() => mergePr(d, 'SRI-1', () => {}), /PR #1 has failing checks: gitleaks, ci\/legacy/)
  assert.equal(gh.prs[0].state, 'OPEN')
  gh.checks = [{ name: 'check', conclusion: 'SUCCESS' }, { context: STATUS_CONTEXT, state: 'FAILURE' }]
  // the Linear note after merging is best effort (e.g. Linear's hourly limit)
  const before = d.world.fail!
  d.world.fail = (c) => (c.cmd === 'orca' && c.args.includes('comment') ? { code: 1, stdout: '', stderr: 'Rate limit exceeded' } : before(c))
  assert.deepEqual(mergePr(d, 'SRI-1', () => {}), { url: 'https://github.com/octo/demo/pull/1', already: false })
  d.world.fail = before
  gh.prs[0].state = 'OPEN'
  gh.checks = undefined as never
  assert.equal(mergePr(d, 'SRI-1', () => {}).already, false, 'a PR without checks merges')
  gh.checks = []
  // a failed merge with no output still explains itself
  d.cfg.github.autoMerge = 'factory'
  gh.prs[0].state = 'OPEN'
  const prev = d.world.fail!
  d.world.fail = (c) => (c.cmd === 'gh' && c.args[1] === 'merge' ? { code: 1, stdout: '', stderr: '' } : prev(c))
  assert.throws(() => mergePr(d, 'SRI-1', () => {}), /could not merge PR #1: still open/)
})

test('conductor merges by itself at the merge stage; conflicts fail the stage; finish re-merges', () => {
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  const gh = github(d)
  openPr(d, 'SRI-1')
  const agent: (typeof d.world.agents)[number] = { state: 'done', worktreeId: 'repo-1::/wt/sri-1', terminalHandle: rec.agentTerminal!, sessionId: 's' }
  d.world.agents.push(agent)
  const opts = { readTokens: () => null, readBackground: () => [], sleep: () => {}, providers: () => ({ installed: { claude: true }, usage: { claude: { pct: 1, resetsAt: null }, codex: { pct: null, resetsAt: null }, cursor: { pct: null, resetsAt: null } }, limitedUntil: {} }) }
  // QA done: the merge stage runs without an agent prompt
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'qa', stageDoneThisTurn: true, stages: { qa: { status: 'done' } } }))
  gh.conflict = true
  const sent = d.world.sentTo(rec.agentTerminal!).length
  let r = conductTick(d, 'SRI-1', true, opts)
  assert.deepEqual(r.actions.map((a) => a.kind), ['start-stage', 'merge'])
  assert.equal(d.world.sentTo(rec.agentTerminal!).length, sent, 'no agent turn for merging')
  let t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.status, t.stages.merge!.status], ['failed', 'failed'])
  assert.match(t.stages.merge!.note!, /not mergeable/)
  // the agent fixed the conflicts and reported merge done: finishing merges for real
  gh.conflict = false
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'running', stageDoneThisTurn: true, stages: { ...x.stages, merge: { status: 'done' } } }))
  r = conductTick(d, 'SRI-1', true, opts)
  assert.equal(r.finished, true)
  assert.equal(gh.prs[0].state, 'MERGED')
  assert.equal(d.world.issues['SRI-1'].state.name, 'Done')
  // finishing while the merge still fails keeps the ticket open with the stage failed
  const d2 = seeded()
  const rec2 = startTicket(d2, 'SRI-1')
  const gh2 = github(d2)
  openPr(d2, 'SRI-1')
  gh2.conflict = true
  d2.world.agents.push({ ...agent, terminalHandle: rec2.agentTerminal! })
  d2.store.updateTicket('SRI-1', (x) => ({ ...x, stage: 'merge', stageDoneThisTurn: true, stages: { merge: { status: 'done' } } }))
  r = conductTick(d2, 'SRI-1', true, opts)
  assert.equal(r.finished, false)
  t = d2.store.getTicket('SRI-1')!
  assert.deepEqual([t.status, t.stages.merge!.status], ['failed', 'failed'])
  // a clean merge at the merge stage
  gh2.conflict = false
  d2.store.updateTicket('SRI-1', (x) => ({ ...x, stage: 'qa', status: 'running', stageDoneThisTurn: true, stages: { qa: { status: 'done' } } }))
  conductTick(d2, 'SRI-1', true, opts)
  t = d2.store.getTicket('SRI-1')!
  assert.match(t.stages.merge!.note!, /^merged into main: https/)
  d2.store.updateTicket('SRI-1', (x) => ({ ...x, stage: 'qa', stageDoneThisTurn: true, stages: { qa: { status: 'done' } } }))
  conductTick(d2, 'SRI-1', true, opts)
  assert.match(d2.store.getTicket('SRI-1')!.stages.merge!.note!, /^PR already merged/)
})

test('cli: sf pr open / merge', async () => {
  const d = seeded()
  startTicket(d, 'SRI-1')
  github(d)
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: () => {}, env: {} }
  const run = (...a: string[]) => runCli(a, d, io, { listen: () => {}, spawn: () => 0, sleep: () => {} })
  await run('pr', 'open', 'SRI-1')
  assert.equal(out.at(-1), 'opened https://github.com/octo/demo/pull/1 (sf/sri-1-scaffold → main); merges automatically by the factory when the pipeline passes')
  d.cfg.github.autoMerge = 'github'
  await run('pr', 'open', 'SRI-1', '--json')
  assert.match(out.at(-1)!, /"autoMerge": "github"/)
  await run('pr', 'open', 'SRI-1')
  assert.match(out.at(-1)!, /^updated .*via GitHub auto-merge when the pipeline passes$/)
  d.cfg.github.autoMerge = 'factory'
  await run('pr', 'merge', 'SRI-1')
  assert.equal(out.at(-1), 'merged: https://github.com/octo/demo/pull/1')
  await run('pr', 'merge', 'SRI-1')
  assert.equal(out.at(-1), 'already merged: https://github.com/octo/demo/pull/1')
  await runCli(['pr', 'merge', 'SRI-1'], d, io, { listen: () => {}, spawn: () => 0 })
  await assert.rejects(run('pr', 'frob', 'SRI-1'), /unknown: sf pr frob/)
  await assert.rejects(run('pr', 'open'), /missing ticket id/)
  tmp()
})
