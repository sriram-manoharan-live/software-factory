import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { defaultConfig } from '../src/config.ts'
import type { Runner } from '../src/exec.ts'
import { ghIdentifier, GitHubIssues, slugOf } from '../src/github-issues.ts'
import { Linear } from '../src/linear.ts'
import { migrateToGitHub } from '../src/migrate.ts'
import { makeDeps } from './fake.ts'

interface Raw {
  id: number
  number: number
  title: string
  html_url: string
  body: string | null
  state: 'open' | 'closed'
  state_reason: string | null
  labels: { name: string }[]
  updated_at?: string
  user?: { login: string }
  pull_request?: unknown
}

/** An in-memory GitHub: issues, labels, sub-issues, dependencies and comments behind `gh api`. */
class FakeGitHub {
  issues: Raw[] = []
  comments: Record<number, { user?: { login: string }; created_at: string; body: string }[]> = {}
  deps: Record<number, number[]> = {}
  subs: { parent: number; child: number }[] = []
  labels = new Set<string>()
  calls: string[] = []
  failOn: RegExp | null = null
  failTitle: string | null = null
  runner: Runner = (cmd, args, opts) => {
    if (cmd !== 'gh') return { code: 127, stdout: '', stderr: 'no' }
    const method = args[2]
    const path = args[3]
    this.calls.push(`${method} ${path}`)
    if (this.failOn?.test(`${method} ${path}`)) return { code: 1, stdout: '', stderr: 'boom' }
    const body = opts?.input ? JSON.parse(opts.input) : undefined
    const ok = (v: unknown) => ({ code: 0, stdout: v === null ? '' : JSON.stringify(v), stderr: '' })
    const [p, query] = path.split('?')
    const q = new URLSearchParams(query)
    let m: RegExpExecArray | null
    if (method === 'GET' && p === 'repos/o/t/issues') {
      const page = Number(q.get('page'))
      return ok(this.issues.slice((page - 1) * 100, page * 100))
    }
    if (method === 'POST' && p === 'repos/o/t/issues') {
      if (body.title === this.failTitle) return { code: 1, stdout: '', stderr: 'boom' }
      const n = this.issues.length + 1
      const r: Raw = { id: 1000 + n, number: n, title: body.title, html_url: `https://github.com/o/t/issues/${n}`, body: body.body, updated_at: '2027-01-01T00:00:00Z', state: 'open', state_reason: null, labels: (body.labels ?? []).map((name: string) => ({ name })) as { name: string }[] }
      this.issues.push(r)
      return ok(r)
    }
    if (method === 'POST' && p === 'repos/o/t/labels') {
      const name = args[args.indexOf('-f') + 1].slice(5)
      if (this.labels.has(name)) return { code: 1, stdout: '', stderr: '422' }
      this.labels.add(name)
      return ok({})
    }
    if ((m = /^repos\/o\/t\/issues\/(\d+)$/.exec(p))) {
      const r = this.issues[Number(m[1]) - 1]
      if (method === 'PATCH') Object.assign(r, body)
      return ok(r)
    }
    if ((m = /^repos\/o\/t\/issues\/(\d+)\/labels$/.exec(p))) {
      const r = this.issues[Number(m[1]) - 1]
      for (const name of body.labels) if (!r.labels.some((l) => l.name === name)) r.labels.push({ name })
      return ok(r.labels)
    }
    if ((m = /^repos\/o\/t\/issues\/(\d+)\/labels\/(.+)$/.exec(p))) {
      const r = this.issues[Number(m[1]) - 1]
      r.labels = r.labels.filter((l) => l.name !== decodeURIComponent(m![2]))
      return ok([])
    }
    if ((m = /^repos\/o\/t\/issues\/(\d+)\/dependencies\/blocked_by$/.exec(p))) {
      const n = Number(m[1])
      if (method === 'POST') {
        this.deps[n] = [...(this.deps[n] ?? []), this.issues.find((i) => i.id === body.issue_id)!.number]
        return ok({})
      }
      // like GitHub: 30 a page unless per_page says otherwise
      const size = Number(q.get('per_page') ?? 30)
      const page = Number(q.get('page') ?? 1)
      return ok((this.deps[n] ?? []).slice((page - 1) * size, page * size).map((d) => this.issues[d - 1]))
    }
    if ((m = /^repos\/o\/t\/issues\/(\d+)\/comments$/.exec(p))) {
      const n = Number(m[1])
      if (method === 'POST') {
        this.comments[n] = [...(this.comments[n] ?? []), { user: { login: 'me' }, created_at: 'now', body: body.body }]
        return ok({})
      }
      return ok(this.comments[n] ?? [])
    }
    if ((m = /^repos\/o\/t\/issues\/(\d+)\/sub_issues$/.exec(p))) {
      this.subs.push({ parent: Number(m[1]), child: this.issues.find((i) => i.id === body.sub_issue_id)!.number })
      return ok({})
    }
    return { code: 1, stdout: '', stderr: `unrouted ${method} ${path}` }
  }
}

function make(now: () => number = () => 1_000) {
  const gh = new FakeGitHub()
  const cfg = defaultConfig('/h')
  cfg.tracker.repo = 'o/t'
  return { gh, cfg, t: new GitHubIssues(cfg, gh.runner, now) }
}

test('identifiers: a [SRI-n] title wins, else prefix-number; slugs are tidy', () => {
  assert.equal(slugOf('Immigration  Green!'), 'immigration-green')
  assert.equal(slugOf('!!!'), 'project')
  const raw = { id: 1, number: 7, title: '[SRI-28] Scaffold', labels: [], state: 'open', html_url: '' } as never
  assert.equal(ghIdentifier(raw, 'SRI'), 'SRI-28')
  assert.equal(ghIdentifier({ ...(raw as object), title: 'Plain' } as never, 'SRI'), 'SRI-7')
  // Project, feature and reserved-number issues never answer to a ticket ID (they collided with migrated IDs).
  for (const label of ['type:project', 'type:padding', 'type:feature']) {
    assert.equal(ghIdentifier({ ...(raw as object), title: label === 'type:project' ? '[Project] Robotic Revolution' : 'Reserved number (migration)', labels: [{ name: label }] } as never, 'SRI'), '#7')
  }
  assert.equal(new GitHubIssues({ ...defaultConfig('/h'), github: { ...defaultConfig('/h').github, owner: 'me' } }, () => ({ code: 0, stdout: '', stderr: '' })).repo, 'me/sf-tickets')
})

test('projects and tickets: create, list, state, labels, blockers, comments', async () => {
  const clock = { t: 1_000 }
  const { gh, t } = make(() => clock.t)
  assert.deepEqual(await t.listProjects(), [])
  const p = await t.createProject('Demo App', 'About it', true)
  assert.deepEqual([p.id, p.statusType, p.name], ['gh-demo-app', 'started', 'Demo App'])
  const idle = await t.createProject('Idle', 'x', false, 'keep-id')
  assert.deepEqual([idle.id, idle.statusType], ['keep-id', 'backlog'])
  assert.deepEqual((await t.listProjects()).map((x) => [x.id, x.statusType, x.description]), [['gh-demo-app', 'started', 'About it'], ['keep-id', 'backlog', 'x']])

  const a = t.createIssue({ title: 'First', body: 'do it', project: p.id, estimate: 2, labels: ['bug'] })
  assert.equal(a.identifier, 'SRI-3')
  assert.deepEqual([a.title, a.estimate, a.labels, a.projectId, a.stateType], ['First', 2, ['bug'], 'gh-demo-app', 'unstarted'])
  const b = t.createIssue({ title: 'Second', body: '', project: p.id, parent: a.identifier, state: 'In Progress' })
  assert.equal(b.identifier, 'SRI-4')
  assert.deepEqual(gh.subs, [{ parent: 1, child: 3 }, { parent: 3, child: 4 }])
  const kept = t.createIssue({ title: 'Old one', body: '', project: p.id, identifier: 'SRI-28' })
  assert.equal(kept.identifier, 'SRI-28')
  const loose = t.createIssue({ title: 'No project', body: '' })
  assert.equal(loose.projectId, null)
  assert.equal(t.getIssue('SRI-28').title, 'Old one')

  assert.deepEqual(t.listProjectIssues(p.id).map((i) => i.identifier), ['SRI-3', 'SRI-4', 'SRI-28'])
  assert.throws(() => t.listProjectIssues('nope'), /unknown project/)
  assert.throws(() => t.getIssue('SRI-999'), /unknown ticket/)

  t.addBlockedBy('SRI-4', 'SRI-3')
  assert.deepEqual(t.blockedBy('SRI-4'), ['SRI-3'])
  assert.deepEqual(t.relations('SRI-4'), [{ type: 'blocks', relationship: 'blockedBy', related: 'SRI-3' }])

  t.setState('SRI-3', 'In Progress')
  assert.equal(t.getIssue('SRI-3').stateType, 'started')
  t.setState('SRI-3', 'In Review')
  assert.deepEqual([t.getIssue('SRI-3').stateName, t.getIssue('SRI-3').stateType], ['In Review', 'started'])
  t.setState('SRI-3', 'Todo')
  assert.equal(t.getIssue('SRI-3').stateType, 'unstarted')
  t.setState('SRI-3', 'Done')
  assert.deepEqual([t.getIssue('SRI-3').stateName, gh.issues[2].state, gh.issues[2].state_reason], ['Done', 'closed', 'completed'])
  t.setState('SRI-4', 'Canceled')
  assert.equal(t.getIssue('SRI-4').stateType, 'canceled')
  gh.issues[3].labels = gh.issues[3].labels.filter((l) => l.name !== 'sf:canceled')
  t.setState('SRI-4', 'Todo')
  gh.issues[3].state = 'closed'
  gh.issues[3].state_reason = 'not_planned'
  clock.t += 120_000
  assert.equal(t.getIssue('SRI-4').stateType, 'canceled')

  t.setProject('SRI-28', idle.id)
  assert.equal(t.getIssue('SRI-28').projectId, 'keep-id')
  t.setProject('SRI-28', p.id)
  assert.equal(t.getIssue('SRI-28').projectId, 'gh-demo-app')

  t.comment('SRI-3', 'hello')
  t.attach('SRI-3', 'https://pr', 'Pull request')
  const shown = t.show('SRI-4')
  assert.deepEqual([shown.issue.identifier, shown.relations.length, shown.comments], ['SRI-4', 1, []])
  assert.deepEqual(t.show('SRI-3').comments.map((c) => [c.author, c.body]), [['me', 'hello'], ['me', '📎 [Pull request](https://pr)']])
  assert.equal(gh.comments[3][0].user?.login, 'me')
  gh.comments[3][0].user = undefined
  assert.equal(t.show('SRI-3').comments[0].author, 'unknown')
})

test('hand-made issues: a project without the id marker, and a ticket whose project is missing', async () => {
  const { gh, t } = make()
  // creating first (before anything was listed) works, and later reads see it
  const made = await t.createProject('Fresh', 'd')
  assert.equal(made.id, 'gh-fresh')
  gh.issues.push({ id: 90, number: 2, title: '[Project] Plain', html_url: 'u', body: null, state: 'closed', state_reason: null, labels: [{ name: 'type:project' }, { name: 'project:plain' }] })
  gh.issues.push({ id: 91, number: 3, title: 'Loose', html_url: 'u', body: 'b', state: 'open', state_reason: null, labels: [{ name: 'project:ghost' }] })
  const listed = await t.listProjects()
  const plain = listed.find((p) => p.id === 'gh-plain')!
  assert.deepEqual([plain.description, plain.statusType, plain.statusName], ['', 'completed', 'Done'])
  const loose = t.getIssue('SRI-3')
  assert.deepEqual([loose.projectId, loose.updatedAt], ['gh-ghost', undefined])
  // the project issue #1 is not ticket SRI-1
  assert.equal(t.getIssue('#1').updatedAt, '2027-01-01T00:00:00Z')
  assert.throws(() => t.getIssue('SRI-1'), /unknown ticket/)
})

test('numbers: padding reserves numbers, pull requests are ignored, lists page past 100', () => {
  const { gh, t } = make()
  assert.equal(t.lastNumber(), 0)
  assert.equal(t.padTo(3), 3)
  assert.equal(t.padTo(2), 0)
  assert.equal(gh.issues.every((i) => i.state === 'closed'), true)
  gh.issues.push({ ...gh.issues[0], id: 5000, number: 4, pull_request: {} } as Raw)
  assert.equal(t.lastNumber(), 3)
  while (gh.issues.length < 120) gh.issues.push({ ...gh.issues[0], id: 6000 + gh.issues.length, number: gh.issues.length + 1 } as Raw)
  assert.equal(t.lastNumber(), 120)
  // every page was read: the 120th (padding) issue is listed, under its number and not as a ticket ID
  assert.equal(t.identifiers().has('#120'), true)
  assert.equal(t.identifiers().has('SRI-120'), false)
})

test('reads are cached, stale reads survive an outage, and the cache file is reused', () => {
  let clock = 0
  const dir = mkdtempSync(join(tmpdir(), 'sf-gh-'))
  const gh = new FakeGitHub()
  const cfg = defaultConfig('/h')
  cfg.tracker.repo = 'o/t'
  const file = join(dir, 'cache.json')
  const t = new GitHubIssues(cfg, gh.runner, () => clock, file)
  gh.issues.push({ id: 1, number: 1, title: '[SRI-1] One', html_url: 'u', body: null, state: 'open', state_reason: null, labels: [] })
  assert.equal(t.getIssue('SRI-1').description, null)
  assert.equal(existsSync(file), true)
  const before = gh.calls.length
  t.getIssue('SRI-1')
  assert.equal(gh.calls.length, before)
  clock = 120_000
  gh.failOn = /./
  assert.equal(t.getIssue('SRI-1').title, 'One')
  assert.throws(() => t.getIssue('SRI-2'), /unknown ticket|boom/)
  t.staleOk = true
  clock = 999_999
  assert.equal(t.getIssue('SRI-1').title, 'One')
  gh.failOn = null
  const warm = new GitHubIssues(cfg, gh.runner, () => 0, file)
  const calls = gh.calls.length
  warm.staleOk = true
  assert.equal(warm.getIssue('SRI-1').title, 'One')
  assert.equal(gh.calls.length, calls)
  assert.equal(new GitHubIssues(cfg, gh.runner, () => 0, join(dir, 'missing', 'x.json')).staleOk, false)
  writeBroken(dir)
  // a file that cannot be written or parsed only costs time
  const bad = new GitHubIssues(cfg, gh.runner, () => 0, join(dir, 'nodir', 'c.json'))
  assert.equal(bad.getIssue('SRI-1').title, 'One')
  assert.equal(new GitHubIssues(cfg, gh.runner, () => 0, join(dir, 'broken.json')).getIssue('SRI-1').title, 'One')
})

function writeBroken(dir: string): void {
  writeFileSync(join(dir, 'broken.json'), '{nope')
}

test('migration copies projects, tickets, blockers and reserves numbers; re-running adds nothing', async () => {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo App', url: 'https://linear/p1', description: '', state: 'started' })
  d.world.addIssue('SRI-1', 'One', { project: { id: 'p1' }, estimate: 2, labels: [{ name: 'bug' }], state: { name: 'Done', type: 'completed' } })
  d.world.addIssue('SRI-8', 'No text', { project: { id: 'p1' }, description: null as never })
  d.world.addIssue('SRI-2', 'Two', { project: { id: 'p1' }, blockedBy: ['SRI-1'], state: { name: 'In Progress', type: 'started' } })
  d.world.addIssue('SRI-9', 'Local one', { state: { name: 'Canceled', type: 'canceled' } })
  d.world.addIssue('SRI-10', 'Other', { state: { name: 'Todo', type: 'unstarted' } })
  const { bootstrapProject } = await import('../src/factory.ts')
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  d.store.putProject({ id: 'local-x', name: 'Local X', slug: 'local-x', phase: 'planned', createdAt: 0, updatedAt: 0 } as never)
  d.store.upsertTicket('SRI-9', () => ({ identifier: 'SRI-9', projectId: 'local-x', title: 'Local one', status: 'ready', stages: {}, url: 'u' }) as never)
  d.store.upsertTicket('SRI-1', () => ({ identifier: 'SRI-1', projectId: 'p1', title: 'One', status: 'done', stages: {}, url: 'u' }) as never)
  const { gh, t } = make()
  const log: string[] = []
  const dry = await migrateToGitHub(d, d.linear, t, { dryRun: true })
  assert.equal(dry.created.length, 4)
  assert.equal(gh.issues.length, 0)
  const slept: number[] = []
  const r = await migrateToGitHub(d, d.linear, t, { log: (s) => log.push(s), sleep: (ms) => slept.push(ms) })
  assert.deepEqual([r.projects, r.created.sort(), r.relations, r.failed], [2, ['SRI-1', 'SRI-2', 'SRI-8', 'SRI-9'], 1, []])
  assert.equal(r.padded > 0, true)
  assert.match(d.store.getTicket('SRI-1')!.url!, /github\.com\/o\/t\/issues\/\d+/)
  assert.match(d.store.getProject('p1')!.url!, /github\.com\/o\/t\/issues\//)
  assert.equal(t.getIssue('SRI-1').stateType, 'completed')
  assert.equal(t.getIssue('SRI-2').stateType, 'started')
  assert.equal(t.getIssue('SRI-9').stateType, 'canceled')
  assert.deepEqual(t.blockedBy('SRI-2'), ['SRI-1'])
  assert.match(t.getIssue('SRI-1').description!, /Migrated from Linear/)
  assert.ok(slept.length > 0 && log.length > 0)
  const again = await migrateToGitHub(d, d.linear, t)
  assert.deepEqual([again.created, again.relations, again.padded], [[], 0, 0])
  assert.equal(again.skipped.length, 4)

  // failures are reported, not fatal
  const fresh = make()
  fresh.gh.failTitle = 'One'
  const bad = await migrateToGitHub(d, d.linear, fresh.t)
  assert.equal(bad.failed.some((f) => f.id === 'SRI-1'), true)
  const blockFail = make()
  blockFail.gh.failOn = /dependencies\/blocked_by/
  const f2 = await migrateToGitHub(d, d.linear, blockFail.t)
  assert.equal(f2.failed.some((f) => f.id.includes('<-')), true)
  void Linear
})

test('CLI: sf issue and sf tracker migrate', async () => {
  const d = makeDeps()
  d.world.addIssue('SRI-1', 'One', { project: { id: 'p1' } })
  const out: string[] = []
  const io = { env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s) }
  const run = (...a: string[]) => runCli(a, d, io, { spawn: () => 0 } as never)
  await run('issue', 'SRI-1')
  assert.match(out.join('\n'), /SRI-1 One \[Todo\]/)
  d.world.addIssue('SRI-3', 'Three', { blockedBy: ['SRI-1'] })
  await run('issue', 'SRI-3')
  assert.match(out.at(-1)!, /blocked by: SRI-1/)
  out.length = 0
  await run('issue', 'SRI-1', '--json')
  assert.equal(JSON.parse(out[0]).issue.identifier, 'SRI-1')
  await assert.rejects(run('tracker'), /usage: sf tracker migrate/)
  out.length = 0
  await run('issue', 'create', '--title', 'New', '--body', 'b', '--project', 'p1', '--estimate', '2', '--labels', 'bug,x')
  assert.match(out[0], /^SRI-\d+ /)
  out.length = 0
  await run('issue', 'create', '--title', 'Bare', '--json')
  assert.equal(JSON.parse(out[0]).title, 'Bare')
  await assert.rejects(run('issue', 'create'), /missing --title/)
})

test('Linear.show reads comments (with gaps), and Linear workspaces link to the Linear issue', () => {
  const d = makeDeps()
  const issue = { id: 'i', identifier: 'SRI-1', title: 'T', url: 'u', state: { name: 'Todo', type: 'unstarted' }, estimate: null, labels: [], project: null, comments: [{ user: { name: 'Al' }, createdAt: 't', body: 'hi' }, {}] }
  const runner: Runner = (_c, args) => ({ code: 0, stdout: JSON.stringify({ ok: true, result: args.includes('--relations') ? { relations: [] } : { issue } }), stderr: '' })
  const shown = new Linear(d.cfg, runner).show('SRI-1')
  assert.deepEqual(shown.comments, [{ author: 'Al', at: 't', body: 'hi' }, { author: 'unknown', at: '', body: '' }])
  const bare = new Linear(d.cfg, (_c, args) => ({ code: 0, stdout: JSON.stringify({ ok: true, result: args.includes('--relations') ? { relations: [] } : { issue: { ...issue, comments: undefined } } }), stderr: '' }))
  assert.deepEqual(bare.show('SRI-1').comments, [])
})

test('with the Linear tracker, workspaces are linked to the Linear issue', async () => {
  const { bootstrapProject, markPlanned, startTicket } = await import('../src/factory.ts')
  const d = makeDeps()
  d.cfg.tracker.kind = 'linear'
  d.world.wtRoot = join(tmpdir(), 'sf-wt-linear')
  d.world.projects.push({ id: 'p1', name: 'Demo App', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'One', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  startTicket(d, 'SRI-1')
  assert.equal(d.world.calls.some((c) => c.args.includes('--linear-issue')), true)
})

test('CLI: sf tracker migrate (dry run, then for real) into a fake GitHub', async () => {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: '', state: 'started' })
  d.world.addIssue('SRI-1', 'One', { project: { id: 'p1' } })
  const { bootstrapProject } = await import('../src/factory.ts')
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  const out: string[] = []
  const io = { env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s) }
  const { gh, t } = make()
  const naps: number[] = []
  const run = (...a: string[]) => runCli(a, d, io, { spawn: () => 0, target: t, sleep: (ms: number) => naps.push(ms) } as never)
  assert.equal(await runCli(['tracker', 'migrate', '--dry-run'], d, io, { spawn: () => 0, target: t } as never), 0)
  assert.equal(await run('tracker', 'migrate', '--dry-run'), 0)
  assert.match(out.at(-1)!, /would create 1,/)
  assert.equal(gh.issues.length, 0)
  assert.equal(await run('tracker', 'migrate'), 0)
  assert.match(out.at(-1)!, /^created 1, already there 0/)
  assert.equal(naps.length > 0, true)
  out.length = 0
  await run('tracker', 'migrate', '--json')
  assert.equal(JSON.parse(out.at(-1)!).skipped.length, 1)
  gh.failTitle = 'Two'
  d.world.addIssue('SRI-2', 'Two', { project: { id: 'p1' } })
  assert.equal(await run('tracker', 'migrate'), 1)
  assert.match(out.join('\n'), /failed SRI-2: /)
})

test('blocked-by lists page past GitHub\'s default 30 (a ticket waiting on 31 others sees all of them)', () => {
  const { gh, t } = make()
  for (let i = 1; i <= 32; i++) gh.issues.push({ id: 1000 + i, number: i, title: `[SRI-${i}] T${i}`, html_url: 'u', body: '', state: 'open', state_reason: null, labels: [{ name: 'type:ticket' }] })
  gh.deps[32] = Array.from({ length: 31 }, (_, i) => i + 1)
  assert.equal(t.blockedBy('SRI-32').length, 31)
  assert.equal(t.blockedBy('SRI-32').includes('SRI-31'), true)
})
