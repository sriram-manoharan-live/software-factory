import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { install, parseArgs, runCli, USAGE } from '../src/cli.ts'
import { bootstrapProject } from '../src/factory.ts'
import { allowedMutation, api, createActionCenter, ViewCache } from '../src/server.ts'
import { graphqlFetcher, makeDeps, tmp } from './fake.ts'

const noListen = { listen: () => {}, spawn: () => 0 }

const WEB = resolve(import.meta.dirname, '..', 'web')

function seeded() {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  d.world.addIssue('SRI-2', 'API', { project: { id: 'p1' }, blockedBy: ['SRI-1'] })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  return d
}

test('view cache honours ttl', () => {
  let t = 0
  const c = new ViewCache(10, () => t)
  let loads = 0
  const load = () => ({ n: ++loads }) as never
  c.get('a', load)
  c.get('a', load)
  assert.equal(loads, 1)
  t = 20
  c.get('a', load)
  assert.equal(loads, 2)
  c.clear()
  c.get('a', load)
  assert.equal(loads, 3)
  assert.ok(new ViewCache(1).now() > 0)
})

test('api routes', () => {
  const d = seeded()
  const c = new ViewCache(60_000)
  assert.equal(api(d, c, 'GET', '/api/projects/..%2F/x', {}).status, 400)
  const list = api(d, c, 'GET', '/api/projects', {}).body as { id: string; active: number }[]
  assert.equal(list[0].id, 'p1')
  const view = api(d, c, 'GET', '/api/projects/p1', {}).body as { ready: string[] }
  assert.deepEqual(view.ready, ['SRI-1'])
  const pipe = api(d, c, 'GET', '/api/pipeline', {}).body as { stages: { id: string; model: string }[] }
  assert.equal(pipe.stages[0].model, 'claude-opus-5-5')

  assert.equal((api(d, c, 'POST', '/api/tickets/SRI-1/start', {}).body as { status: string }).status, 'running')
  assert.equal(api(d, c, 'POST', '/api/tickets/SRI-1/act', { prompt: 'hi' }).status, 200)
  assert.deepEqual(api(d, c, 'POST', '/api/tickets/SRI-1/act', { prompt: 5 }).body, { started: false, prompt: '/sf-stage SRI-1 plan' })
  assert.equal((api(d, c, 'POST', '/api/tickets/SRI-2/start', { force: true }).body as { status: string }).status, 'running')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'done' }))
  assert.equal((api(d, c, 'POST', '/api/tickets/SRI-1/close', {}).body as { status: string }).status, 'closed')
  assert.deepEqual(api(d, c, 'POST', '/api/projects/p1/start-ready', {}).body, { started: [] })
  const list2 = api(d, c, 'GET', '/api/projects', {}).body as { active: number; done: number; needsInput: number }[]
  assert.deepEqual([list2[0].active, list2[0].done, list2[0].needsInput], [1, 1, 0])
  assert.equal(api(d, c, 'POST', '/api/tickets/SRI-1/explode', {}).status, 404)
  assert.equal(api(d, c, 'DELETE', '/api/projects', {}).status, 404)
})

test('same-origin guard', () => {
  assert.equal(allowedMutation({ headers: { 'content-type': 'application/json', host: 'h:1' } }), true)
  assert.equal(allowedMutation({ headers: { 'content-type': 'application/json', host: 'h:1', origin: 'http://h:1' } }), true)
  assert.equal(allowedMutation({ headers: { 'content-type': 'application/json', host: 'h:1', origin: 'http://evil' } }), false)
  assert.equal(allowedMutation({ headers: { 'content-type': 'text/plain', host: 'h:1' } }), false)
  assert.equal(allowedMutation({ headers: {} }), false)
})

test('http server: static files, API, errors, CSRF refusal', async () => {
  const d = seeded()
  const server = createActionCenter(d, WEB)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const html = await fetch(`${base}/`)
    assert.equal(html.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.match(await html.text(), /Software Factory/)
    assert.match((await fetch(`${base}/app.js`)).headers.get('content-type')!, /javascript/)
    assert.match((await fetch(`${base}/styles.css`)).headers.get('content-type')!, /css/)
    assert.equal((await fetch(`${base}/nope`)).status, 404)
    assert.equal((await fetch(`${base}/api/projects`)).status, 200)
    const post = (path: string, body: string, headers: Record<string, string> = { 'content-type': 'application/json' }) => fetch(`${base}${path}`, { method: 'POST', headers, body })
    assert.equal((await post('/api/tickets/SRI-1/start', '{}', { 'content-type': 'text/plain' })).status, 403)
    assert.equal((await post('/api/tickets/SRI-1/start', '{}', { 'content-type': 'application/json', origin: 'http://evil.example' })).status, 403)
    assert.equal((await post('/api/tickets/SRI-1/start', '')).status, 200)
    assert.equal((await post('/api/tickets/SRI-1/act', '[1]')).status, 200)
    const err = await post('/api/tickets/SRI-1/start', '{}')
    assert.equal(err.status, 500)
    assert.match((await err.json()).error, /already running/)
    assert.equal((await post('/api/tickets/SRI-1/act', '{bad')).status, 500)
    assert.equal((await post('/api/tickets/SRI-1/act', JSON.stringify({ prompt: 'x'.repeat(70_000) }))).status, 500)
    assert.equal((await post('/api/tickets/SRI-1/act', 'null')).status, 200)
    const raw = await fetch(`${base}/api/projects`, { method: 'PUT', headers: { 'content-type': 'application/json' } })
    assert.equal(raw.status, 404)
    // a request with no url falls back to "/"
    const res = await new Promise<number>((r) => {
      const handler = server.listeners('request')[0] as (req: unknown, res: unknown) => void
      const out = { writeHead: (s: number) => r(s), end: () => {} }
      handler({ method: 'GET', headers: {}, url: undefined }, out)
    })
    assert.equal(res, 200)
  } finally {
    server.close()
  }
})

test('cli: arg parsing and usage', async () => {
  assert.deepEqual(parseArgs(['start', 'SRI-1', '--force', '--note=a=b', '--port', '9', '--json']), { pos: ['start', 'SRI-1'], flags: { force: true, note: 'a=b', port: '9', json: true } })
  assert.deepEqual(parseArgs(['--x', '--y']), { pos: [], flags: { x: true, y: true } })
  const d = makeDeps()
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(`ERR ${s}`), env: { SF_HOME: d.cfg.home } }
  assert.equal(await runCli([], d, io, noListen), 0)
  assert.equal(await runCli(['help'], d, io, noListen), 0)
  assert.equal(out[0], USAGE)
  assert.equal(await runCli(['frobnicate'], d, io, noListen), 64)
  assert.match(out.at(-1)!, /^ERR unknown command: frobnicate/)
})

test('cli: every verb end to end against the fake world', async () => {
  const d = makeDeps()
  const w = d.world
  w.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(`ERR ${s}`), env: { SF_HOME: d.cfg.home } as NodeJS.ProcessEnv }
  const run = (...a: string[]) => runCli(a, d, io, noListen)
  const last = () => out.at(-1)!

  // init + config
  await assert.rejects(run('init', '--team', 'SRI'), /missing --owner/)
  assert.equal(await run('init', '--owner', 'octo', '--repo', 'octo/tix'), 0)
  assert.deepEqual(JSON.parse(readFileSync(join(d.cfg.home, 'config.json'), 'utf8')).tracker, { kind: 'github', repo: 'octo/tix' })
  await assert.rejects(run('init', '--workspace', 'ws1'), /missing --team/)
  assert.equal(await run('init', '--workspace', 'ws1', '--team', 'SRI', '--owner', 'octo'), 0)
  const cfgFile = join(d.cfg.home, 'config.json')
  assert.deepEqual(JSON.parse(readFileSync(cfgFile, 'utf8')).github, { owner: 'octo' })
  writeFileSync(cfgFile, JSON.stringify({ github: { visibility: 'public' }, linear: { states: { done: 'Shipped' } } }))
  await run('init', '--workspace', 'ws2', '--team', 'SRI')
  const saved = JSON.parse(readFileSync(cfgFile, 'utf8'))
  assert.deepEqual([saved.github.visibility, saved.linear.workspaceId, saved.linear.states.done], ['public', 'ws2', 'Shipped'])
  await run('config')
  assert.match(last(), /"teamKey": "SRI"/)

  // watch + projects
  assert.equal(await run('watch', '--check'), 0)
  assert.equal(last(), 'new: Demo')
  await run('watch', '--dry-run')
  assert.equal(last(), 'would bootstrap Demo (p1)')
  await run('watch')
  assert.match(last(), /bootstrapped Demo → octo\/demo/)
  await run('watch')
  assert.equal(last(), 'no new started projects')
  assert.equal(await run('watch', '--check'), 1)
  await run('projects')
  assert.match(last(), /^bootstrapped +Demo +octo\/demo +\(p1\)$/)
  await run('project', 'bootstrap', 'p1', '--no-planner', '--json')
  assert.match(last(), /"repo": "octo\/demo"/)
  await run('project', 'bootstrap', 'p1', '--no-planner')
  assert.match(last(), /^bootstrapped Demo → octo\/demo at /)
  await assert.rejects(run('project', 'bootstrap', 'nope'), /not found/)
  await assert.rejects(run('project', 'frob'), /unknown: sf project frob/)
  await assert.rejects(run('project'), /unknown: sf project/)
  await assert.rejects(run('project', 'create', 'X'), /API key missing/)

  // plan validate / apply
  const planFile = join(d.cfg.home, 'plan.json')
  writeFileSync(planFile, JSON.stringify({ projectId: 'p1', summary: 's', tickets: [
    { key: 'scaffold', title: 'Scaffold', description: 'd', acceptance: ['a'], dependsOn: [] },
    { key: 'api', title: 'API', description: 'd', acceptance: ['a'], dependsOn: ['scaffold'] }
  ] }))
  await run('plan', 'validate', planFile)
  assert.equal(last(), 'plan ok: 2 tickets')
  await run('plan', 'apply', planFile)
  assert.equal(last(), 'SRI-101  scaffold\nSRI-102  api')
  assert.equal(d.store.getProject('p1')!.phase, 'planned')
  await run('plan', 'apply', planFile, '--json')
  assert.match(last(), /"scaffold": "SRI-101"/)
  writeFileSync(planFile, JSON.stringify({ projectId: 'p-unknown', summary: 's', tickets: [{ key: 'x', title: 'X', description: 'd', acceptance: ['a'], dependsOn: [] }] }))
  await run('plan', 'apply', planFile)
  // a factory-only project: tickets are created without a Linear project and recorded locally
  d.store.putProject({ id: 'local-meta', name: 'Meta', slug: 'meta', phase: 'bootstrapped', createdAt: 0 })
  writeFileSync(planFile, JSON.stringify({ projectId: 'local-meta', summary: 's', tickets: [
    { key: 'one', title: 'One', description: 'd', acceptance: ['a'], dependsOn: [] },
    { key: 'two', title: 'Two', description: 'd', acceptance: ['a'], dependsOn: ['one'] }
  ] }))
  await run('plan', 'apply', planFile)
  const [one, two] = last().split('\n').map((l) => l.split(' ')[0])
  assert.equal(w.issues[one].project, null)
  assert.deepEqual(w.issues[two].blockedBy, [one])
  assert.equal(d.store.getTicket(two)!.projectId, 'local-meta')
  assert.deepEqual([d.store.getTicket(one)!.status, d.store.getTicket(two)!.status], ['ready', 'blocked'])
  await run('plan', 'apply', planFile)
  assert.equal(d.store.getProject('local-meta')!.phase, 'planned')
  await run('graph', 'local-meta')
  assert.ok(out.slice(-4).some((l) => l.includes(`${two} Two  ← ${one}`)))
  // later, a real Linear project exists: link moves tickets and the project record
  await run('project', 'link', 'local-meta', 'lin-123')
  assert.equal(last(), 'linked Meta → project lin-123')
  assert.deepEqual(w.issues[one].project, { id: 'lin-123' })
  assert.equal(d.store.getTicket(one)!.projectId, 'lin-123')
  assert.equal(d.store.getProject('lin-123')!.phase, 'planned')
  await assert.rejects(run('project', 'link', 'local-none', 'x'), /unknown project/)
  await assert.rejects(run('project', 'link', 'p1', 'x'), /already a tracker project/)
  await assert.rejects(run('plan', 'frob', planFile), /unknown: sf plan frob/)
  await assert.rejects(run('plan', 'apply'), /missing plan.json/)

  // graph / ready
  await run('graph', 'p1')
  assert.deepEqual(out.slice(-4), ['Stage 1 (1 parallel)', '  ⚪ SRI-101 Scaffold', 'Stage 2 (1 parallel)', '  ⏸ SRI-102 API  ← SRI-101'])
  await run('graph', 'p1', '--json')
  assert.match(last(), /"levels"/)
  await run('ready', 'p1')
  assert.equal(last(), 'SRI-101')
  d.store.putProject({ id: 'p0', name: 'Bare', slug: 'bare', phase: 'detected', createdAt: 0 })
  await run('projects')
  assert.match(out.at(-2)!, /^detected +Bare +\(p0\)$/)

  // start / stage / act / status / model
  await run('ready', 'p1', '--start')
  assert.equal(last(), 'started: SRI-101')
  await run('ready', 'p1', '--start')
  assert.equal(last(), 'started: none')
  d.world.terminals[d.store.getTicket('SRI-101')!.agentTerminal!].alive = false
  await run('start', 'SRI-101')
  assert.equal(last(), 'SRI-101 started in /wt/sri-101')
  await run('graph', 'p1')
  assert.equal(out.at(-3), '  🟡 SRI-101 Scaffold')
  await run('ready', 'p1')
  assert.equal(last(), 'none ready')
  w.addIssue('SRI-60', 'Adopted')
  await run('start', 'SRI-60', '--project', 'p1', '--force')
  assert.equal(d.store.getTicket('SRI-60')!.projectId, 'p1')
  await run('start', 'SRI-102', '--force', '--json')
  assert.match(last(), /"identifier": "SRI-102"/)
  d.store.updateTicket('SRI-101', (t) => ({ ...t, stage: 'plan' }))
  await run('graph', 'p1')
  assert.equal(out.at(-3), '  🟡 SRI-101 Scaffold  [Plan]')
  await run('stage', 'SRI-101', 'plan', 'done', '--note', 'ok', '--pr', 'https://pr/1')
  assert.equal(last(), 'SRI-101 plan done (status running)')
  await run('stage', 'SRI-101', 'plan', 'fail')
  await assert.rejects(run('stage', 'SRI-101', 'plan', 'maybe'), /outcome must be/)
  await assert.rejects(run('stage', 'SRI-101', 'bogus', 'done'), /stage must be one of/)
  await assert.rejects(run('stage'), /missing ticket id/)
  await run('act', 'SRI-101', 'please', 'continue')
  assert.equal(last(), 'SRI-101 ← please continue')
  d.world.terminals[d.store.getTicket('SRI-101')!.agentTerminal!].alive = false
  await run('act', 'SRI-101')
  assert.equal(last(), 'SRI-101 started')
  const n = out.length
  await run('status')
  assert.ok(out.slice(n).some((l) => /SRI-101 +running +plan +Scaffold/.test(l)))
  await run('status', 'SRI-102', '--json')
  assert.match(last(), /"identifier": "SRI-102"/)
  await assert.rejects(run('status', 'SRI-999'), /unknown ticket/)
  await run('model', 'implement')
  assert.equal(last(), 'claude-sonnet-5-5')
  d.store.updateTicket('SRI-102', (t) => ({ ...t, estimate: 13 }))
  await run('model', 'implement', '--ticket', 'SRI-102')
  assert.equal(last(), 'claude-opus-5-5')
  await run('model', 'qa', '--ticket', 'SRI-404')
  assert.equal(last(), 'claude-sonnet-5-5')

  // qa-report
  const rep = join(d.cfg.home, 'qa.json')
  writeFileSync(rep, JSON.stringify({ passed: 2, failed: 0, summary: 'ok', details: 'table' }))
  assert.equal(await run('qa-report', 'SRI-101', rep), 0)
  writeFileSync(rep, JSON.stringify({ passed: 1, failed: 1, summary: 'bad' }))
  assert.equal(await run('qa-report', 'SRI-101', rep), 2)
  assert.match(w.issues['SRI-101'].comments.at(-1)!, /FAIL/)
  writeFileSync(rep, JSON.stringify({ passed: 'x' }))
  await assert.rejects(run('qa-report', 'SRI-101', rep), /report needs/)

  // conduct (finishes immediately because we mark the last stage done and the agent idle)
  d.store.updateTicket('SRI-102', (t) => ({ ...t, stage: 'merge', stageDoneThisTurn: true, stages: { merge: { status: 'done' } } }))
  w.agents.push({ state: 'done', worktreeId: 'repo-1::/wt/sri-102', terminalHandle: d.store.getTicket('SRI-102')!.agentTerminal!, sessionId: 's' })
  await run('conduct', 'SRI-102')
  assert.equal(last(), 'conductor for SRI-102 exited: done')
  assert.ok(out.some((l) => /\[\d\d:\d\d:\d\d\] SRI-102: finish/.test(l)))

  // agent loop through the CLI uses the injected spawner
  const spawned: string[] = []
  d.store.updateTicket('SRI-101', (t) => ({ ...t, launch: { model: 'claude-opus-5-5', resume: false, seq: 7 } }))
  await runCli(['agent', 'SRI-101'], d, io, { listen: () => {}, spawn: (c, a) => (spawned.push([c, ...a].join(' ')), 0) })
  assert.deepEqual(spawned, ['claude --model claude-opus-5-5 --permission-mode auto'])
  assert.equal(last(), 'SRI-101: agent exited after 1 launch')
  await runCli(['agent', 'SRI-404'], d, io, noListen)
  assert.equal(last(), 'SRI-404: agent exited after 0 launches')

  // close
  await run('close', 'SRI-102')
  assert.equal(last(), 'SRI-102 closed')

  // serve uses the injected listener
  let port = 0
  await runCli(['serve', '--port', '9999'], d, io, { listen: (_d, p) => (port = p), spawn: () => 0 })
  assert.equal(port, 9999)
  await runCli(['serve'], d, io, { listen: (_d, p) => (port = p), spawn: () => 0 })
  assert.equal(port, 4777)
})

test('cli: project create with an API key', async () => {
  const d = makeDeps({
    fetcher: graphqlFetcher({
      'teams {': { teams: { nodes: [{ id: 't', key: 'SRI' }] } },
      projectStatuses: { projectStatuses: { nodes: [{ id: 's', type: 'started' }] } },
      projectCreate: { projectCreate: { success: true, project: { id: 'np', name: 'Software Factory', url: 'https://l/np', status: { name: 'In Progress', type: 'started' } } } }
    })
  })
  writeFileSync(d.cfg.linear.apiKeyFile, 'k')
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: () => {}, env: {} }
  await runCli(['project', 'create', 'Software', 'Factory', '--description', 'meta'], d, io, noListen)
  assert.equal(out.at(-1), 'created project Software Factory (np) https://l/np')
  await runCli(['project', 'create', 'Bare', '--json'], d, io, noListen)
  assert.match(out.at(-1)!, /"id": "np"/)
  const noUrl = makeDeps({ fetcher: graphqlFetcher({ 'teams {': { teams: { nodes: [{ id: 't', key: 'SRI' }] } }, projectStatuses: { projectStatuses: { nodes: [] } }, projectCreate: { projectCreate: { success: true, project: { id: 'z', name: 'Z', status: null } } } }) })
  writeFileSync(noUrl.cfg.linear.apiKeyFile, 'k')
  await runCli(['project', 'create', 'Z'], noUrl, io, noListen)
  assert.equal(out.at(-1), 'created project Z (z) ')
})

test('install links skills and writes the sf wrapper, refusing foreign dirs', async () => {
  const root = tmp()
  mkdirSync(join(root, 'skills', 'sf-a'), { recursive: true })
  mkdirSync(join(root, 'skills', 'sf-b'), { recursive: true })
  const skills = join(tmp(), 'skills')
  const bin = join(tmp(), 'bin')
  const lines = install(root, skills, bin)
  assert.equal(lines.length, 3)
  assert.equal(readlinkSync(join(skills, 'sf-a')), join(root, 'skills', 'sf-a'))
  const wrapper = readFileSync(join(bin, 'sf'), 'utf8')
  assert.match(wrapper, /PATH="\/Applications\/Orca\.app\/Contents\/Resources\/bin:/)
  assert.ok(wrapper.includes(`exec ${JSON.stringify(process.execPath)} --no-warnings=ExperimentalWarning`))
  assert.match(wrapper, /bin\/sf.ts" "\$@"/)
  assert.equal(lstatSync(join(bin, 'sf')).mode & 0o111, 0o111)
  install(root, skills, bin) // re-install replaces our own links
  assert.ok(lstatSync(join(skills, 'sf-b')).isSymbolicLink())
  mkdirSync(join(root, 'skills', 'sf-c'))
  mkdirSync(join(skills, 'sf-c'))
  assert.throws(() => install(root, skills, bin), /not a Software Factory link/)

  const d = makeDeps()
  d.factoryRoot = root
  const out: string[] = []
  const home = tmp()
  await runCli(['install', '--skills-dir', join(home, 's'), '--bin-dir', join(home, 'b')], d, { out: (s) => out.push(s), err: () => {}, env: {} }, noListen)
  assert.ok(existsSync(join(home, 'b', 'sf')))
  await runCli(['install'], { ...d, factoryRoot: join(root, 'skills', 'sf-a') }, { out: (s) => out.push(s), err: () => {}, env: { HOME: home } }, noListen).catch((e: Error) => assert.match(e.message, /ENOENT/))
  const empty = tmp()
  mkdirSync(join(empty, 'skills'))
  await runCli(['install'], { ...d, factoryRoot: empty }, { out: (s) => out.push(s), err: () => {}, env: { HOME: home } }, noListen)
  assert.ok(existsSync(join(home, '.local', 'bin', 'sf')))
  await assert.rejects(runCli(['install'], { ...d, factoryRoot: empty }, { out: (s) => out.push(s), err: () => {}, env: {} }, noListen), /missing HOME/)
})
