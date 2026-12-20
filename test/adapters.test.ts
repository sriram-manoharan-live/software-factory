import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { CommandError, must, realRunner, runJson, sleepMs } from '../src/exec.ts'
import { AGENT_ALLOW, bootstrapRepo, scaffoldFiles, slugify } from '../src/github.ts'
import { Linear, relationList, toIssue } from '../src/linear.ts'
import { pathSelector } from '../src/orca.ts'
import { applyPlan, ticketBody, validatePlan, type Plan } from '../src/plan.ts'
import { Store } from '../src/state.ts'
import { graphqlFetcher, makeDeps, tmp, World } from './fake.ts'

test('exec: real runner, must, runJson, sleep', () => {
  const ok = realRunner('node', ['-e', 'process.stdout.write(process.env.SF_X + require("fs").readFileSync(0,"utf8"))'], { input: '!', env: { SF_X: 'hi' } })
  assert.deepEqual(ok, { code: 0, stdout: 'hi!', stderr: '' })
  assert.equal(realRunner('node', ['-e', 'process.exit(3)'], { cwd: tmp() }).code, 3)
  const missing = realRunner('/definitely/not/here', [])
  assert.equal(missing.code, 1)
  assert.match(missing.stderr, /ENOENT/)
  assert.equal(must(realRunner, 'node', ['-e', 'console.log(1)']), '1\n')
  assert.throws(() => must(realRunner, 'node', ['-e', 'console.error("boom");process.exit(2)']), (e: unknown) => e instanceof CommandError && /boom/.test(e.message) && e.result.code === 2)

  const fake = (stdout: string, code = 0) => () => ({ code, stdout, stderr: 'se' })
  assert.deepEqual(runJson(fake('{"ok":true,"result":{"a":1}}'), 'x', []), { a: 1 })
  assert.throws(() => runJson(fake('nope'), 'x', []), CommandError)
  assert.match(new CommandError('x', ['y'], { code: 1, stdout: 'out-only', stderr: '' }).message, /out-only/)
  assert.throws(() => runJson(fake('{"ok":false,"error":{"code":"c1","message":"m1"}}', 1), 'x', []), /c1: m1/)
  assert.throws(() => runJson(fake('{"ok":false}', 1), 'x', []), /error: se/)
  assert.throws(() => runJson(fake('{"ok":true}', 4), 'x', []), /error: se/)
  const t = Date.now()
  sleepMs(20)
  assert.ok(Date.now() - t >= 15)
})

test('state: projects, tickets, locking, validation', () => {
  const home = tmp()
  let t = 0
  const s = new Store(home, () => ++t)
  assert.throws(() => s.getTicket('../x'), /invalid tickets id/)
  assert.equal(s.getProject('p1'), null)
  s.putProject({ id: 'p2', name: 'B', slug: 'b', phase: 'detected', createdAt: 5 })
  s.putProject({ id: 'p1', name: 'A', slug: 'a', phase: 'detected', createdAt: 1 })
  assert.deepEqual(s.listProjects().map((p) => p.id), ['p1', 'p2'])
  assert.equal(s.updateProject('p1', (p) => ({ ...p, phase: 'planned' })).phase, 'planned')
  assert.throws(() => s.updateProject('nope', (p) => p), /unknown project/)

  const rec = s.upsertTicket('SRI-1', (cur) => {
    assert.equal(cur, null)
    return { identifier: 'SRI-1', projectId: 'p1', title: 't', stages: {}, status: 'ready' }
  })
  assert.ok(rec.updatedAt > 0)
  s.upsertTicket('SRI-2', () => ({ identifier: 'SRI-2', projectId: 'p2', title: 't', stages: {}, status: 'ready' }))
  assert.equal(s.updateTicket('SRI-1', (x) => ({ ...x, status: 'running' })).status, 'running')
  assert.throws(() => s.updateTicket('SRI-9', (x) => x), /unknown ticket/)
  assert.deepEqual(s.listTickets('p1').map((x) => x.identifier), ['SRI-1'])
  assert.equal(s.listTickets().length, 2)

  // a stale lock is broken; a fresh one times out
  const path = join(home, 'state', 'tickets', 'SRI-1.json')
  mkdirSync(`${path}.lock`)
  utimesSync(`${path}.lock`, 1, 1)
  assert.equal(s.withLock(path, () => 7), 7)
  mkdirSync(`${path}.lock`)
  const clock = { v: 0 }
  const slow = new Store(home, () => (clock.v += 1000))
  assert.throws(() => slow.withLock(path, () => 1, { timeoutMs: 1500, staleMs: 60_000 }), /timed out/)
  assert.ok(existsSync(`${path}.lock`))
})

test('linear: CLI-backed issue operations', () => {
  const d = makeDeps()
  const w = d.world
  w.projects.push({ id: 'p1', name: 'Proj', url: 'u', description: 'desc', state: 'started' })
  w.addIssue('SRI-1', 'one', { project: { id: 'p1' }, labels: [{ name: 'complex' }], estimate: 3 })
  w.addIssue('SRI-2', 'two', { project: { id: 'p1' }, blockedBy: ['SRI-1'] })
  w.addIssue('SRI-3', 'three', { project: { id: 'p1' } })
  w.addIssue('SRI-9', 'elsewhere')
  w.pageSize = 2

  const issues = d.linear.listProjectIssues('p1')
  assert.deepEqual(issues.map((i) => i.identifier), ['SRI-1', 'SRI-2', 'SRI-3'])
  assert.deepEqual(issues[0].labels, ['complex'])
  assert.equal(issues[0].projectId, 'p1')
  assert.ok(w.calls.some((c) => c.args.includes('--cursor')))
  assert.ok(w.calls.every((c) => c.args.includes('--workspace')))
  assert.equal(d.linear.getIssue('SRI-1').estimate, 3)
  assert.deepEqual(d.linear.blockedBy('SRI-2'), ['SRI-1'])
  assert.deepEqual(d.linear.relations('SRI-1'), [{ type: 'blocks', relationship: 'blocks', related: 'SRI-2' }])

  const created = d.linear.createIssue({ title: 'new', body: 'body', project: 'p1', estimate: 2, labels: ['a', 'b'], parent: 'SRI-1', state: 'Todo' })
  assert.equal(w.issues[created.identifier].description, 'body')
  const args = w.calls.at(-1)!.args
  for (const f of ['--parent', '--state', '--estimate']) assert.ok(args.includes(f))
  d.linear.createIssue({ title: 'bare', body: 'b' })
  assert.ok(!w.calls.at(-1)!.args.includes('--project'))

  // relations are cached (per-tick reads); a local write invalidates both ends, expiry the rest
  assert.deepEqual(d.linear.blockedBy('SRI-3'), [])
  const relCalls = () => w.calls.filter((c) => c.args.includes('--relations')).length
  const before = relCalls()
  assert.deepEqual(d.linear.blockedBy('SRI-3'), [])
  assert.equal(relCalls(), before, 'second read served from cache')
  d.linear.addBlockedBy('SRI-3', 'SRI-2')
  assert.deepEqual(w.issues['SRI-3'].blockedBy, ['SRI-2'])
  assert.deepEqual(d.linear.blockedBy('SRI-3'), ['SRI-2'], 'write invalidates')
  let clock = 0
  const timed = new Linear(d.cfg, d.run, undefined, () => clock)
  assert.deepEqual(timed.blockedBy('SRI-1'), [])
  w.issues['SRI-1'].blockedBy = ['SRI-9']
  assert.deepEqual(timed.blockedBy('SRI-1'), [], 'cached until it expires')
  clock = Linear.RELATIONS_TTL_MS
  assert.deepEqual(timed.blockedBy('SRI-1'), ['SRI-9'])
  // issues: cached for the window, a local write invalidates
  clock = 0
  const issueCalls = () => w.calls.filter((c) => c.args.includes('issue') && c.args.includes('SRI-1') && !c.args.includes('--relations')).length
  timed.getIssue('SRI-1')
  const n = issueCalls()
  timed.getIssue('SRI-1')
  assert.equal(issueCalls(), n, 'cached')
  timed.setState('SRI-1', 'In Progress')
  assert.equal(timed.getIssue('SRI-1').stateType, 'started', 'write invalidates')
  timed.setProject('SRI-1', 'p1')
  timed.getIssue('SRI-1')
  clock = Linear.ISSUE_TTL_MS
  timed.getIssue('SRI-1')
  assert.equal(issueCalls(), n + 3)
  // Linear failing or slow: the last known value is served; with nothing cached the error surfaces
  clock = 2 * Linear.ISSUE_TTL_MS
  w.fail = (c) => (c.args[0] === 'linear' && c.args[1] === 'issue' ? { code: 1, stdout: '', stderr: 'error:' } : null)
  assert.equal(timed.getIssue('SRI-1').identifier, 'SRI-1', 'stale issue served')
  assert.deepEqual(timed.blockedBy('SRI-1'), ['SRI-9'], 'stale relations served')
  assert.throws(() => timed.getIssue('SRI-2'), /failed/)
  assert.ok(w.calls.some((c) => c.args.includes('SRI-1') && c.opts?.timeoutMs === Linear.READ_TIMEOUT_MS), 'reads time out')
  // a failed refresh is not retried until the next window (retrying only prolongs a rate limit)
  const failedCalls = issueCalls()
  timed.getIssue('SRI-1')
  assert.equal(issueCalls(), failedCalls, 'backed off')
  w.fail = null
  // finished issues (done or canceled) and their relations are re-read only every few hours
  for (const type of ['completed', 'canceled']) {
    let t = 0
    const slow = new Linear(d.cfg, d.run, undefined, () => t)
    w.issues['SRI-1'].state = { name: type, type }
    slow.getIssue('SRI-1')
    slow.blockedBy('SRI-1')
    const n0 = issueCalls()
    const r0 = w.calls.length
    t = Linear.ISSUE_TTL_MS + 1
    slow.getIssue('SRI-1')
    slow.blockedBy('SRI-1')
    assert.equal(w.calls.length, r0, `${type}: still cached`)
    t = Linear.FINISHED_TTL_MS + 1
    slow.getIssue('SRI-1')
    assert.equal(issueCalls(), n0 + 1, `${type}: re-read after the long window`)
  }
  // saved to disk so a new process starts warm; a damaged or unwritable file is ignored
  const dir = tmp()
  const file = join(dir, 'linear-cache.json')
  const saver = new Linear(d.cfg, d.run, undefined, () => 0, file)
  saver.getIssue('SRI-1')
  const before2 = issueCalls()
  assert.equal(new Linear(d.cfg, d.run, undefined, () => 1, file).getIssue('SRI-1').identifier, 'SRI-1')
  assert.equal(issueCalls(), before2, 'warm from the saved cache')
  writeFileSync(file, '{oops')
  new Linear(d.cfg, d.run, undefined, () => 0, file).getIssue('SRI-1')
  assert.equal(issueCalls(), before2 + 1, 'damaged cache ignored')
  mkdirSync(join(dir, 'blocked'))
  new Linear(d.cfg, d.run, undefined, () => 0, join(dir, 'blocked')).getIssue('SRI-1')
  d.linear.setState('SRI-1', 'In Progress')
  assert.equal(w.issues['SRI-1'].state.type, 'started')
  assert.throws(() => d.linear.setState('SRI-1', 'Nope'), /linear_invalid_state/)
  d.linear.comment('SRI-1', 'hello\nworld')
  assert.deepEqual(w.issues['SRI-1'].comments, ['hello\nworld'])
  d.linear.attach('SRI-1', 'https://pr', 'PR')
  assert.deepEqual(w.issues['SRI-1'].attachments, ['https://pr'])

  const noWs = makeDeps({ cfg: { linear: { ...d.cfg.linear, workspaceId: '' } } })
  noWs.world.addIssue('SRI-1', 'x')
  noWs.linear.getIssue('SRI-1')
  assert.ok(!noWs.world.calls[0].args.includes('--workspace'))

  assert.deepEqual(toIssue({ id: 'i', identifier: 'X-1', title: 't', url: 'u', state: { name: 'Todo', type: 'unstarted' }, estimate: null, labels: ['plain'], project: null }).labels, ['plain'])
  assert.equal(toIssue({ id: 'i', identifier: 'X-1', title: 't', url: 'u', state: { name: 'Todo', type: 'unstarted' }, estimate: undefined as never, labels: undefined as never, project: null }).estimate, null)
})

test('linear: projects via CLI fallback and GraphQL with an API key', async () => {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'P', url: 'u', description: 'd', state: 'started' })
  assert.equal(d.linear.apiKey(), null)
  assert.deepEqual(await d.linear.listProjects(), [{ id: 'p1', name: 'P', url: 'u', description: 'd', statusType: 'started', statusName: undefined }])
  await assert.rejects(d.linear.createProject('x', 'y'), /API key missing/)

  // CLI rows that carry a status object, or nothing
  const runner = (_c: string, _a: string[]) => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { projects: [{ id: 'a', name: 'A', status: { name: 'Doing', type: 'started' } }, { id: 'b', name: 'B' }] } }), stderr: '' })
  const viaCli = new Linear(d.cfg, runner)
  assert.deepEqual((await viaCli.listProjects()).map((p) => [p.statusType, p.statusName]), [['started', 'Doing'], ['backlog', undefined]])

  writeFileSync(d.cfg.linear.apiKeyFile, '  lin_api_123 \n')
  const seen: { query: string; variables: unknown; auth: string }[] = []
  const gql = new Linear(
    d.cfg,
    d.run,
    graphqlFetcher(
      {
        'projects(first': { projects: { nodes: [{ id: 'g1', name: 'G', url: 'gu', description: 'gd', status: { name: 'In Progress', type: 'started' } }, { id: 'g2', name: 'H', url: 'hu', description: '', status: null }] } },
        'teams {': { teams: { nodes: [{ id: 't-sri', key: 'SRI' }] } },
        projectStatuses: { projectStatuses: { nodes: [{ id: 's-backlog', type: 'backlog' }, { id: 's-started', type: 'started' }] } },
        projectCreate: { projectCreate: { success: true, project: { id: 'new', name: 'Software Factory', url: 'nu', status: { name: 'In Progress', type: 'started' } } } }
      },
      seen
    )
  )
  assert.equal(gql.apiKey(), 'lin_api_123')
  assert.deepEqual((await gql.listProjects()).map((p) => [p.id, p.statusType]), [['g1', 'started'], ['g2', 'backlog']])
  const p = await gql.createProject('Software Factory', 'desc')
  assert.equal(p.statusType, 'started')
  assert.deepEqual(seen.at(-1)!.variables, { input: { name: 'Software Factory', description: 'desc', teamIds: ['t-sri'], statusId: 's-started' } })
  assert.equal(seen[0].auth, 'lin_api_123')
  const p2 = await gql.createProject('Later', 'd', false)
  assert.equal(p2.id, 'new')
  assert.ok(!('statusId' in (seen.at(-1)!.variables as { input: object }).input))

  const noTeam = new Linear({ ...d.cfg, linear: { ...d.cfg.linear, teamKey: 'ZZZ' } }, d.run, graphqlFetcher({ 'teams {': { teams: { nodes: [] } } }))
  await assert.rejects(noTeam.createProject('x', 'y'), /team ZZZ not found/)
  const noStatus = new Linear(d.cfg, d.run, graphqlFetcher({ 'teams {': { teams: { nodes: [{ id: 't', key: 'SRI' }] } }, projectStatuses: { projectStatuses: { nodes: [] } }, projectCreate: { projectCreate: { success: true, project: { id: 'n', name: 'n', url: 'u', status: null } } } }))
  assert.equal((await noStatus.createProject('n', 'd')).statusType, 'backlog')
  await assert.rejects(new Linear(d.cfg, d.run, graphqlFetcher({})).listProjects(), /no fake for/)
  await assert.rejects(new Linear(d.cfg, d.run, async () => ({ status: 401, json: async () => ({}) })).listProjects(), /\(401\)/)

  writeFileSync(d.cfg.linear.apiKeyFile, '   ')
  assert.equal(d.linear.apiKey(), null)
  process.env.LINEAR_API_KEY = 'from-env'
  try {
    assert.equal(d.linear.apiKey(), 'from-env')
  } finally {
    delete process.env.LINEAR_API_KEY
  }
})

test('orca: repos, worktrees, terminals, agents', () => {
  const d = makeDeps()
  const w = d.world
  const id = d.orca.addRepo('/p/x')
  assert.equal(d.orca.addRepo('/p/x'), id)
  assert.equal(w.repos.length, 1)
  const wt = d.orca.createWorktree(id, 'sri-1', 'sf/sri-1-x', 'SRI-1')
  assert.equal(wt.path, '/wt/sri-1')
  assert.equal(w.worktrees['/wt/sri-1'].linear, 'SRI-1')
  const sel = pathSelector(wt.path)
  d.orca.setWorkspace(sel, { displayName: 'N', status: 'in-progress', comment: 'c' })
  assert.equal(w.worktrees['/wt/sri-1'].displayName, 'N')
  d.orca.setWorkspace(sel, {})
  const h = d.orca.createTerminal(sel, 'agent', 'claude', true)
  assert.ok(w.calls.at(-1)!.args.includes('--focus'))
  d.orca.createTerminal(sel, 'agent', 'claude')
  assert.ok(!w.calls.at(-1)!.args.includes('--focus'))
  const split = d.orca.splitTerminal(h, 'sf conduct')
  assert.equal(w.terminals[split].command, 'sf conduct')
  const bare = new (d.orca.constructor as typeof import('../src/orca.ts').Orca)(d.cfg, () => ({ code: 0, stdout: '{"ok":true,"result":{}}', stderr: '' }))
  assert.equal(bare.splitTerminal('t', 'c'), '')
  const termShape = new (d.orca.constructor as typeof import('../src/orca.ts').Orca)(d.cfg, () => ({ code: 0, stdout: '{"ok":true,"result":{"terminal":{"handle":"h8"}}}', stderr: '' }))
  assert.equal(termShape.splitTerminal('t', 'c'), 'h8')
  w.terminals[h].screen = 'line1\nline2'
  assert.equal(d.orca.screen(h), 'line1\nline2')
  assert.equal(d.orca.screen('term_nope'), '')
  const legacy = new (d.orca.constructor as typeof import('../src/orca.ts').Orca)(d.cfg, () => ({ code: 0, stdout: '{"ok":true,"result":{"handle":"h9"}}', stderr: '' }))
  assert.equal(legacy.splitTerminal('t', 'c'), '')
  d.orca.send(h, '/model x')
  d.orca.send(h, 'partial', false)
  assert.deepEqual(w.sentTo(h), ['/model x', 'partial'])
  assert.ok(!w.calls.at(-1)!.args.includes('--enter'))
  d.orca.focus(h)
  assert.equal(d.orca.terminalAlive(h), true)
  assert.equal(d.orca.waitIdle(h, 10), true)
  d.orca.closeTerminal(h)
  assert.equal(d.orca.terminalAlive(h), false)
  assert.equal(d.orca.terminalAlive('term_nope'), false)
  assert.equal(d.orca.waitIdle(h, 10), false)

  w.agents.push({ state: 'working', worktreeId: `${id}::/wt/sri-1`, terminalHandle: split, sessionId: 's1' })
  assert.equal(d.orca.agentState(sel, split)?.state, 'working')
  assert.equal(d.orca.agentState(sel)?.sessionId, 's1')
  w.agents.push({ state: 'blocked', worktreeId: `${id}::/wt/sri-1`, terminalHandle: null, sessionId: 's2' })
  assert.equal(d.orca.agentState(sel), null)
  assert.equal(d.orca.agentState(sel, 'other'), null)
  const ps = (rows: unknown) => new (d.orca.constructor as typeof import('../src/orca.ts').Orca)(d.cfg, () => ({ code: 0, stdout: JSON.stringify({ ok: true, result: { worktrees: rows } }), stderr: '' }))
  const alt = ps([
    { path: '/x', worktreeId: 'w', agents: [{ state: 'working', address: 't1', orcaSessionId: 'o1', agentType: 'claude', programStatus: { state: 'blocked', kind: 'permission' } }, { state: 'done' }] },
    { path: '/y', worktreeId: 'w2' }
  ])
  assert.deepEqual(alt.agents('path:/x'), [
    { state: 'blocked', worktreeId: 'w', terminal: 't1', sessionId: 'o1', kind: 'claude' },
    { state: 'done', worktreeId: 'w', terminal: null, sessionId: null, kind: undefined }
  ])
  assert.deepEqual(alt.agents('path:/y'), [])
  assert.deepEqual(alt.agents('path:/nowhere'), [])
  d.orca.removeWorktree(sel)
  assert.equal(w.worktrees['/wt/sri-1'], undefined)
})

test('github: slugs, scaffold, bootstrap is idempotent', () => {
  assert.equal(slugify('  Hello, Wörld! App  '), 'hello-wo-rld-app')
  assert.equal(slugify('x'.repeat(59) + ' y'), 'x'.repeat(59))
  assert.throws(() => slugify('!!!'), /cannot derive/)
  const files = scaffoldFiles('App', '', 'https://linear')
  assert.match(files['README.md'], /Linear project: https:\/\/linear/)
  assert.match(scaffoldFiles('App', 'Desc')['README.md'], /Desc/)
  assert.deepEqual(JSON.parse(files['.claude/settings.json']).permissions.allow, AGENT_ALLOW)

  const d = makeDeps()
  const r = bootstrapRepo(d.cfg, d.run, { name: 'My App', slug: 'my-app', description: 'd' })
  assert.deepEqual(r, { localPath: join(d.cfg.orca.projectsRoot, 'my-app'), repo: 'octo/my-app', created: true })
  assert.ok(readFileSync(join(r.localPath, 'CLAUDE.md'), 'utf8').includes('sf stage'))
  assert.ok(d.world.calls.some((c) => c.cmd === 'gh' && c.args.includes('--private')))

  // second run: local repo exists, GitHub repo exists, remote missing -> add + push
  mkdirSync(join(r.localPath, '.git'), { recursive: true })
  d.world.calls = []
  const again = bootstrapRepo(d.cfg, d.run, { name: 'My App', slug: 'my-app', description: 'd' })
  assert.equal(again.created, false)
  assert.ok(d.world.calls.some((c) => c.cmd === 'git' && c.args[0] === 'push'))
  assert.ok(!d.world.calls.some((c) => c.cmd === 'git' && c.args[0] === 'init'))
  d.world.calls = []
  bootstrapRepo(d.cfg, d.run, { name: 'My App', slug: 'my-app', description: 'd' })
  assert.ok(!d.world.calls.some((c) => c.cmd === 'git' && c.args[0] === 'push'))

  const noOwner = makeDeps({ cfg: { github: { owner: '', visibility: 'public', baseBranch: 'main', autoMerge: 'factory' } } })
  assert.equal(bootstrapRepo(noOwner.cfg, noOwner.run, { name: 'Z', slug: 'z', description: '' }).repo, 'octo/z')
  assert.ok(noOwner.world.calls.some((c) => c.args.includes('--public')))
})

const plan = (): Plan => ({
  projectId: 'p1',
  summary: 's',
  tickets: [
    { key: 'ui', title: 'UI', description: 'd', acceptance: ['a'], dependsOn: ['api'] },
    { key: 'scaffold', title: 'Scaffold', description: 'd', acceptance: ['a'], estimate: 1, labels: ['setup'], dependsOn: [] },
    { key: 'api', title: 'API', description: 'd', acceptance: ['a'], dependsOn: ['scaffold'] },
    { key: 'docs', title: 'Docs', description: 'd', acceptance: ['a'], dependsOn: ['scaffold'] }
  ]
})

test('plan: validation catches every class of problem', () => {
  assert.equal(validatePlan(plan()).tickets.length, 4)
  assert.throws(() => validatePlan(null), /must be an object/)
  assert.throws(() => validatePlan({}), /projectId is required[\s\S]*non-empty array/)
  const bad = {
    projectId: 'p',
    tickets: [
      { key: 'Bad Key', title: '', description: '', acceptance: [], estimate: 99, dependsOn: 'x' },
      { key: 'a', title: 't', description: 'd', acceptance: ['x'], dependsOn: ['ghost'] },
      { key: 'a', title: 't', description: 'd', acceptance: ['x'], estimate: 1.5, dependsOn: [] }
    ]
  }
  const msg = (() => {
    try {
      validatePlan(bad)
      return ''
    } catch (e) {
      return (e as Error).message
    }
  })()
  for (const m of ['kebab-case', 'title is required', 'description is required', 'acceptance', 'estimate must be', 'dependsOn must be an array', 'duplicate: a', 'unknown ticket ghost']) assert.ok(msg.includes(m), m)
  assert.throws(
    () => validatePlan({ projectId: 'p', tickets: [{ key: 'a', title: 't', description: 'd', acceptance: ['x'], dependsOn: ['b'] }, { key: 'b', title: 't', description: 'd', acceptance: ['x'], dependsOn: ['a'] }] }),
    /dependency cycle: a -> b -> a/
  )
  assert.match(ticketBody(plan().tickets[0], ['SRI-1']), /Depends on: SRI-1[\s\S]*sf:key=ui/)
  assert.match(ticketBody(plan().tickets[1], []), /can start immediately/)
})

test('plan: apply creates issues in dependency order, adds relations, and resumes', () => {
  const d = makeDeps()
  const dir = join(d.cfg.home, 'plans')
  const applied = applyPlan(plan(), d.linear, dir)
  const w = d.world
  const id = applied.keys
  assert.deepEqual(Object.keys(id), ['scaffold', 'api', 'docs', 'ui'])
  assert.deepEqual(w.issues[id.api].blockedBy, [id.scaffold])
  assert.deepEqual(w.issues[id.ui].blockedBy, [id.api])
  assert.match(w.issues[id.api].description, new RegExp(`Depends on: ${id.scaffold}`))
  assert.equal(w.issues[id.scaffold].estimate, 1)
  assert.equal(applied.relations.length, 3)

  // re-apply is a no-op
  const before = w.calls.length
  applyPlan(plan(), d.linear, dir)
  assert.equal(w.calls.length, before)

  // crash after creating one issue: resume creates the rest once
  const d2 = makeDeps()
  let n = 0
  d2.world.fail = (c) => (c.args[1] === 'create' && ++n === 2 ? { code: 1, stdout: '{"ok":false,"error":{"code":"x","message":"boom"}}', stderr: '' } : null)
  const dir2 = join(d2.cfg.home, 'plans')
  assert.throws(() => applyPlan(plan(), d2.linear, dir2), /boom/)
  assert.equal(Object.keys(d2.world.issues).length, 1)
  d2.world.fail = null
  const resumed = applyPlan(plan(), d2.linear, dir2)
  assert.equal(Object.keys(d2.world.issues).length, 4)
  assert.equal(new Set(Object.values(resumed.keys)).size, 4)
  assert.ok(existsSync(join(dir2, 'plan-p1.json')))
})

test('world: unknown commands surface as errors', () => {
  const w = new World()
  assert.equal(w.runner('nope', []).code, 127)
  assert.throws(() => runJson(w.runner, 'orca', ['bogus', 'cmd']), /unknown_command/)
  assert.throws(() => runJson(w.runner, 'orca', ['linear', 'bogus']), /unknown_command/)
  assert.equal(w.runner('gh', ['bogus']).code, 1)
})

test('store tolerates a lock directory removed while waiting', () => {
  const home = tmp()
  const s = new Store(home)
  const p = join(home, 'state', 'tickets', 'X.json')
  mkdirSync(`${p}.lock`)
  let rounds = 0
  const s2 = new Store(home, () => {
    if (++rounds === 2) {
      // simulate another process releasing the lock
      try {
        require_rmdir(`${p}.lock`)
      } catch {}
    }
    return rounds
  })
  assert.equal(s2.withLock(p, () => 'ok'), 'ok')
  assert.ok(s)
})

import { rmdirSync as require_rmdir } from 'node:fs'

test('a project listing seeds the issue cache and its updatedAt refreshes stale relations', () => {
  const d = makeDeps()
  const w = d.world
  w.addIssue('SRI-1', 'A', { project: { id: 'p1' }, updatedAt: '2026-12-20T00:00:00Z' })
  w.addIssue('SRI-2', 'B', { project: { id: 'p1' } })
  const lin = new Linear(d.cfg, d.run, undefined, () => 0)
  const listed = lin.listProjectIssues('p1')
  assert.equal(listed.find((i) => i.identifier === 'SRI-1')?.updatedAt, '2026-12-20T00:00:00Z')
  assert.equal(listed.find((i) => i.identifier === 'SRI-2')?.updatedAt, undefined)
  const n = w.calls.length
  lin.getIssue('SRI-1')
  assert.equal(w.calls.length, n, 'served from the listing')
  assert.deepEqual(lin.blockedBy('SRI-1'), [])
  w.issues['SRI-1'].blockedBy = ['SRI-2']
  assert.deepEqual(lin.blockedBy('SRI-1'), [], 'cached while the issue is unchanged')
  lin.listProjectIssues('p1')
  assert.deepEqual(lin.blockedBy('SRI-1'), [], 'same updatedAt: still cached')
  w.issues['SRI-1'].updatedAt = '2026-12-20T01:00:00Z'
  lin.listProjectIssues('p1')
  assert.deepEqual(lin.blockedBy('SRI-1'), ['SRI-2'], 'newer updatedAt: re-read')
  // entries saved by an older version are plain arrays, and are still served
  const dir = tmp()
  const file = join(dir, 'linear-cache.json')
  writeFileSync(file, JSON.stringify({ 'rel:SRI-2': { at: 0, value: [{ type: 'blocks', relationship: 'blockedBy', related: 'SRI-7' }] } }))
  const old = new Linear(d.cfg, d.run, undefined, () => 0, file)
  assert.deepEqual(old.blockedBy('SRI-2'), ['SRI-7'])
  // an entry in a shape this version does not know (saved by other code) is read again, not crashed on
  w.issues['SRI-2'].blockedBy = ['SRI-1']
  writeFileSync(file, JSON.stringify({ 'rel:SRI-2': { at: 0, value: { version: 9, edges: [] } } }))
  const newer = new Linear(d.cfg, d.run, undefined, () => 0, file)
  assert.deepEqual(newer.blockedBy('SRI-2'), ['SRI-1'])
  // ...and when Linear cannot answer either, the error says why instead of "filter is not a function"
  writeFileSync(file, JSON.stringify({ 'rel:SRI-2': { at: 0, value: 'garbage' } }))
  const down = new Linear(d.cfg, () => ({ code: 1, stdout: '', stderr: 'Linear is down' }), undefined, () => 0, file)
  assert.throws(() => down.relations('SRI-2'), /relations of SRI-2 are unreadable/)
  assert.equal(relationList(null), null)
})
