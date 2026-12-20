import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { conductTick } from '../src/conductor.ts'
import { answerTicket, bootstrapProject, markPlanned, projectView, reportStage, startTicket } from '../src/factory.ts'
import { Orca } from '../src/orca.ts'
import { applyPlan, validatePlan, type Plan } from '../src/plan.ts'
import { advance, pauseProject, projectPaused, replanProject, resumeProject, runOf, startProject } from '../src/projectrun.ts'
import { answerInput, parseQuestion, withHistory } from '../src/question.ts'
import { api, ViewCache } from '../src/server.ts'
import { makeDeps, tmp } from './fake.ts'

function seeded() {
  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  d.world.addIssue('SRI-2', 'API', { project: { id: 'p1' }, blockedBy: ['SRI-1'] })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  return d
}

const PERMISSION = [
  '⏺ Running tests',
  '────────────────────────────────────────',
  ' Bash command',
  ' Run shell command',
  '╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌',
  ' │ npm test && git push',
  ' │ echo done',
  '╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and don’t ask again for: npm test',
  '   3. No',
  ' Esc to cancel'
].join('\n')

test('question: permission prompts, choices, free-form questions', () => {
  const p = parseQuestion(PERMISSION, 'ignored', 5)!
  assert.equal(p.kind, 'permission')
  assert.deepEqual(p.options, [{ key: '1', label: 'Yes' }, { key: '2', label: 'Yes, and don’t ask again for: npm test' }, { key: '3', label: 'No' }])
  assert.match(p.prompt, /^npm test && git push\necho done\n/)
  assert.match(p.prompt, /Do you want to proceed\?$/)
  const c = parseQuestion(['Which database?', '❯ 1. Postgres', '  2. SQLite'].join('\n'), null, 1)!
  assert.deepEqual([c.kind, c.prompt], ['choice', 'Which database?'])
  assert.equal(parseQuestion(['❯ 1. A', '  2. B'].join('\n'), null, 1)!.prompt, 'The agent is asking you to choose')
  const q = parseQuestion('just output\n❯ 1. only one option', 'Should I use Postgres or SQLite?\n', 9)!
  assert.deepEqual(q, { kind: 'question', prompt: 'Should I use Postgres or SQLite?', options: [], at: 9 })
  assert.equal(parseQuestion('', null, 1), null)
  assert.equal(parseQuestion('', '   ', 1), null)

  assert.deepEqual(answerInput(p, '2'), { text: '2', enter: false })
  assert.deepEqual(answerInput(p, ' use SQLite '), { text: 'use SQLite', enter: true })
  assert.deepEqual(answerInput(null, '1'), { text: '1', enter: true })
  const t = withHistory({ identifier: 'X-1', projectId: 'p', title: 't', stages: {}, status: 'running', updatedAt: 0 }, { at: 1, stage: 'plan', event: 'start' })
  assert.deepEqual(t.history, [{ at: 1, stage: 'plan', event: 'start', run: 1 }])
  let big = t
  for (let i = 0; i < 305; i++) big = withHistory(big, { at: i, stage: null, event: 'answer' })
  assert.equal(big.history!.length, 300)
})

test('project runs: start, pause, resume, replan, stage advance, finish', () => {
  const d = seeded()
  assert.throws(() => startProject(d, 'nope'), /unknown project/)
  assert.throws(() => startProject(d, 'p1'), /has no plan yet/)
  markPlanned(d, 'p1')
  assert.equal(runOf(d.store.getProject('p1')!).state, 'idle')
  assert.throws(() => pauseProject(d, 'p1'), /not running/)
  assert.throws(() => resumeProject(d, 'p1'), /idle, not paused/)
  let p = startProject(d, 'p1')
  assert.deepEqual([p.run!.state, p.run!.runs, p.run!.log[0].message], ['running', 1, 'run 1 started'])
  assert.throws(() => startProject(d, 'p1'), /already running/)
  assert.equal(projectPaused(d, 'p1'), false)
  p = pauseProject(d, 'p1')
  assert.equal(projectPaused(d, 'p1'), true)
  assert.equal(p.run!.log.at(-1)!.kind, 'paused')
  p = resumeProject(d, 'p1')
  assert.equal(p.run!.state, 'running')
  assert.equal(projectPaused(d, 'nope'), false)

  // advance: stage 1 first, then stage 2, then finished; stored status of waiting tickets follows deps
  d.store.upsertTicket('SRI-2', () => ({ identifier: 'SRI-2', projectId: 'p1', title: 'API', stages: {}, status: 'ready' }))
  assert.deepEqual(advance(d, projectView(d, 'p1')), ['SRI-1'])
  assert.equal(d.store.getTicket('SRI-2')!.status, 'blocked')
  assert.deepEqual(advance(d, projectView(d, 'p1')), ['SRI-1'], 'no duplicate stage log')
  assert.equal(d.store.getProject('p1')!.run!.log.filter((e) => e.kind === 'stage').length, 1)
  d.world.issues['SRI-1'].state = { name: 'Done', type: 'completed' }
  assert.deepEqual(advance(d, projectView(d, 'p1')), ['SRI-2'])
  assert.equal(d.store.getTicket('SRI-2')!.status, 'ready')
  assert.equal(d.store.getProject('p1')!.run!.level, 1)
  d.world.issues['SRI-2'].state = { name: 'Done', type: 'completed' }
  assert.equal(projectView(d, 'p1').level, null)
  assert.deepEqual(advance(d, projectView(d, 'p1')), [])
  p = d.store.getProject('p1')!
  assert.deepEqual([p.run!.state, p.run!.level], ['done', null])
  assert.ok(p.run!.finishedAt)
  // a second run counts up
  assert.equal(startProject(d, 'p1').run!.runs, 2)

  // replan pauses a running project and opens the planner in replan mode
  const r = replanProject(d, 'p1')
  assert.equal(r.project.run!.state, 'paused')
  assert.deepEqual(r.project.run!.log.slice(-2).map((e) => e.kind), ['paused', 'replan'])
  assert.match(d.world.terminals[r.terminal].command, /--model claude-opus-5-5 .*'\/sf-plan-project p1 replan'/)
  // a goal goes to the planner (one line) and into the run log
  const rg = replanProject(d, 'p1', 'Add a --version flag\n and   docs ')
  assert.match(d.world.terminals[rg.terminal].command, /'\/sf-plan-project p1 replan Add a --version flag and docs'$/)
  assert.equal(rg.project.run!.log.at(-1)!.message, 'planner opened: Add a --version flag and docs')
  // replanning an idle project does not pause it
  d.store.putProject({ id: 'p9', name: 'Idle', slug: 'i', localPath: '/x', phase: 'planned', createdAt: 1 })
  assert.equal(replanProject(d, 'p9').project.run!.state, 'idle')
  d.store.putProject({ id: 'p8', name: 'NoRepo', slug: 'n', phase: 'planned', createdAt: 1 })
  assert.throws(() => replanProject(d, 'p8'), /no local repo/)
  // run log is capped
  resumeProject(d, 'p1')
  for (let i = 0; i < 205; i++) {
    pauseProject(d, 'p1')
    resumeProject(d, 'p1')
  }
  assert.equal(d.store.getProject('p1')!.run!.log.length, 200)
})

test('conductor: project pause holds new stages; questions captured; answers sent; history kept', () => {
  const d = seeded()
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  const rec = startTicket(d, 'SRI-1')
  assert.equal(rec.run, 1)
  const agent: (typeof d.world.agents)[number] & { lastAssistantMessage?: string } = { state: 'done', worktreeId: `repo-1::${d.world.wtRoot}/sri-1`, terminalHandle: rec.agentTerminal!, sessionId: 's' }
  d.world.agents.push(agent)
  const tick = (seen = true) => conductTick(d, 'SRI-1', seen, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  // first stage starts and is recorded in history
  tick(false)
  assert.deepEqual(d.store.getTicket('SRI-1')!.history!.map((h) => [h.stage, h.event, h.model]), [['plan', 'start', 'claude-opus-5-5']])
  // agent stops on a permission prompt: needs input with the question captured
  d.world.terminals[rec.agentTerminal!].screen = PERMISSION
  agent.state = 'working'
  agent.programStatus = { state: 'blocked', kind: 'permission' }
  tick()
  let t = d.store.getTicket('SRI-1')!
  assert.equal(t.status, 'needs_input')
  assert.equal(t.question!.kind, 'permission')
  assert.equal(t.history!.at(-1)!.event, 'needs-input')
  assert.match(t.history!.at(-1)!.note!, /^npm test && git push/)
  // the decision panel answers option 2: the key is pressed without Enter
  t = answerTicket(d, 'SRI-1', '2')
  assert.deepEqual([t.status, t.question], ['running', null])
  assert.equal(t.history!.at(-1)!.note, '2. Yes, and don’t ask again for: npm test')
  assert.deepEqual(d.world.calls.at(-1)!.args.slice(0, 6), ['terminal', 'send', '--terminal', rec.agentTerminal, '--text', '2'])
  assert.ok(!d.world.calls.at(-1)!.args.includes('--enter'))
  // a free-form question (no options) comes from the agent's last message; text answers press Enter
  agent.programStatus = null
  agent.state = 'done'
  agent.lastAssistantMessage = 'Postgres or SQLite?'
  d.world.terminals[rec.agentTerminal!].screen = 'plain'
  d.store.updateTicket('SRI-1', (x) => ({ ...x, agentDoneAt: -1e9 }))
  tick()
  t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.status, t.question!.kind, t.question!.prompt], ['needs_input', 'question', 'Postgres or SQLite?'])
  answerTicket(d, 'SRI-1', 'SQLite please')
  assert.ok(d.world.calls.at(-1)!.args.includes('--enter'))
  // nothing readable on screen and no message: still red, with no question to show
  agent.state = 'done'
  agent.lastAssistantMessage = undefined
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'running', agentDoneAt: -1e9 }))
  tick()
  t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.status, t.question, t.history!.at(-1)!.note], ['needs_input', null, undefined])
  agent.lastAssistantMessage = 'Postgres or SQLite?'
  // the agent is busy again: running, question cleared
  agent.state = 'working'
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'needs_input', question: { kind: 'question', prompt: 'q', options: [], at: 1 } }))
  tick()
  t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.status, t.question], ['running', null])
  // answering without a live agent or with nothing
  assert.throws(() => answerTicket(d, 'SRI-1', '  '), /empty answer/)
  assert.throws(() => answerTicket(d, 'SRI-404', 'x'), /no live agent/)
  // project paused: the finished stage does not open the next one
  reportStage(d, 'SRI-1', 'plan', 'done', 'ok')
  agent.state = 'done'
  pauseProject(d, 'p1')
  const r = tick()
  assert.deepEqual([r.actions, r.held, r.heldBy], [[], true, 'project paused'])
  resumeProject(d, 'p1')
  assert.equal(tick().rec.stage, 'implement')
  const h = d.store.getTicket('SRI-1')!.history!.map((x) => `${x.stage}:${x.event}`)
  assert.ok(h.includes('plan:done') && h.includes('implement:start'))
  // restarting the ticket counts a new run and keeps history
  d.world.terminals[rec.agentTerminal!].alive = false
  const again = startTicket(d, 'SRI-1', { force: true })
  assert.equal(again.run, 2)
  assert.ok(again.history!.length > 3)
  // orca: last message lookup
  assert.equal(d.orca.lastMessage(`path:${d.world.wtRoot}/sri-1`), 'Postgres or SQLite?')
  assert.equal(d.orca.lastMessage('path:/none'), null)
  assert.equal(new Orca(d.cfg, () => ({ code: 1, stdout: '', stderr: 'x' })).lastMessage('path:/x'), null)
})

test('replan plans: existing-ticket dependencies and cancellations', () => {
  const plan: Plan = {
    projectId: 'p1',
    summary: 'replan',
    tickets: [{ key: 'cache', title: 'Cache', description: 'd', acceptance: ['a'], dependsOn: ['SRI-1'] }],
    cancel: ['SRI-2']
  }
  validatePlan(plan)
  validatePlan({ projectId: 'p1', summary: 's', tickets: [], cancel: ['SRI-2'] })
  assert.throws(() => validatePlan({ projectId: 'p1', summary: 's', tickets: [] }), /non-empty array \(or cancel something\)/)
  assert.throws(() => validatePlan({ ...plan, cancel: ['nope'] }), /cancel must be a list of ticket identifiers/)
  assert.throws(() => validatePlan({ ...plan, cancel: 'SRI-2' as never }), /cancel must be/)
  assert.throws(() => validatePlan({ ...plan, tickets: [{ ...plan.tickets[0], dependsOn: ['ghost'] }] }), /unknown ticket ghost/)

  const d = seeded()
  const dir = join(d.cfg.home, 'plans')
  const applied = applyPlan(plan, d.linear, dir)
  const id = applied.keys.cache
  assert.deepEqual(d.world.issues[id].blockedBy, ['SRI-1'])
  assert.match(d.world.issues[id].description, /Depends on: SRI-1/)
  assert.equal(d.world.issues['SRI-2'].state.name, 'Canceled')
  assert.deepEqual(applied.canceled, ['SRI-2'])
  const n = d.world.calls.length
  applyPlan(plan, d.linear, dir)
  assert.equal(d.world.calls.length, n, 'idempotent, cancellations included')
  assert.equal(projectView(d, 'p1').tickets.find((t) => t.id === 'SRI-2')!.status, 'closed')
})

test('cli + api: project run verbs, answer, history', async () => {
  const d = seeded()
  markPlanned(d, 'p1')
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: {} }
  const run = (...a: string[]) => runCli(a, d, io, { listen: () => {}, spawn: () => 0 })
  const last = () => out.at(-1)!
  await run('project', 'start', 'p1')
  assert.equal(last(), 'Demo: running (run 1)')
  await run('project', 'pause', 'p1')
  assert.equal(last(), 'Demo: paused (run 1)')
  await run('project', 'resume', 'p1')
  assert.equal(last(), 'Demo: running (run 1)')
  advance(d, projectView(d, 'p1'))
  await run('project', 'run', 'p1')
  assert.equal(out.find((l) => l.startsWith('Demo:') && l.includes('stage')), 'Demo: running · run 1 · stage 1')
  assert.ok(out.some((l) => / stage +stage 1 of 2: SRI-1$/.test(l)))
  await run('project', 'run', 'p1', '--json')
  assert.match(last(), /"state": "running"/)
  await assert.rejects(run('project', 'run', 'nope'), /unknown project/)
  d.store.putProject({ ...d.store.getProject('p1')!, run: undefined })
  await run('project', 'run', 'p1')
  assert.equal(last(), 'Demo: idle · run 0')
  await run('project', 'replan', 'p1')
  assert.match(last(), /^Demo: planner opened in Orca terminal term_\d+; resume with sf project resume p1$/)
  await run('project', 'replan', 'p1', '--goal', 'add caching')
  assert.equal(d.store.getProject('p1')!.run!.log.at(-1)!.message, 'planner opened: add caching')

  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'needs_input', question: { kind: 'permission', prompt: 'npm test\nmore', options: [{ key: '1', label: 'Yes' }], at: 0 } }))
  await run('history', 'SRI-1')
  assert.equal(last(), 'waiting: npm test  [1=Yes]')
  await run('answer', 'SRI-1', '1')
  assert.equal(last(), 'SRI-1 ← 1. Yes')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, question: { kind: 'question', prompt: 'Which?', options: [], at: 0 } }))
  await run('history', 'SRI-1')
  assert.equal(last(), 'waiting: Which?')
  await run('answer', 'SRI-1', 'use', 'SQLite')
  assert.equal(last(), 'SRI-1 ← use SQLite')
  await run('history', 'SRI-1')
  assert.match(last(), /run 1 -  +answer +  use SQLite$/)
  reportStage(d, 'SRI-1', 'plan', 'done', 'planned', undefined)
  await run('history', 'SRI-1')
  assert.match(last(), /run 1 plan +done +  planned$/)
  await run('history', 'SRI-1', '--json')
  assert.match(last(), /"event": "answer"/)
  await assert.rejects(run('history', 'SRI-404'), /unknown ticket/)
  await assert.rejects(run('answer', 'SRI-1'), /missing answer/)
  d.store.putProject({ ...d.store.getProject('p1')!, phase: 'planned' })
  d.world.addIssue('SRI-9', 'bare')
  d.store.upsertTicket('SRI-9', () => ({ identifier: 'SRI-9', projectId: 'p1', title: 'bare', stages: {}, status: 'ready' }))
  await run('history', 'SRI-9')

  // API
  const c = new ViewCache(0)
  assert.equal((api(d, c, 'POST', '/api/projects/p1/start', {}).body as { run: { state: string } }).run.state, 'running')
  assert.equal((api(d, c, 'POST', '/api/projects/p1/pause', {}).body as { run: { state: string } }).run.state, 'paused')
  assert.equal((api(d, c, 'POST', '/api/projects/p1/resume', {}).body as { run: { state: string } }).run.state, 'running')
  assert.match((api(d, c, 'POST', '/api/projects/p1/replan', {}).body as { terminal: string }).terminal, /^term_/)
  api(d, c, 'POST', '/api/projects/p1/replan', { goal: 'split the API ticket' })
  assert.equal(d.store.getProject('p1')!.run!.log.at(-1)!.message, 'planner opened: split the API ticket')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'needs_input', question: null }))
  assert.equal((api(d, c, 'POST', '/api/tickets/SRI-1/answer', { answer: 'go on' }).body as { status: string }).status, 'running')
  assert.throws(() => api(d, c, 'POST', '/api/tickets/SRI-1/answer', {}), /empty answer/)
  const v = api(d, c, 'GET', '/api/projects/p1', {}).body as { tickets: { id: string; history: unknown[]; run: number; question: unknown }[]; level: number }
  const t1 = v.tickets.find((t) => t.id === 'SRI-1')!
  assert.ok(t1.history.length >= 3)
  assert.equal(t1.run, 1)
  assert.equal(v.level, 0)
  writeFileSync(join(tmp(), 'x'), '')
  assert.ok(rec)
})

test('lean project: tickets skip the review stages (shown as skipped) and go from commit_push to sync_main', () => {
  const d = seeded()
  markPlanned(d, 'p1')
  d.store.updateProject('p1', (p) => ({ ...p, lean: true }))
  startProject(d, 'p1')
  const rec = startTicket(d, 'SRI-1')
  const agent = { state: 'done', worktreeId: `repo-1::${d.world.wtRoot}/sri-1`, terminalHandle: rec.agentTerminal!, sessionId: 's' } as (typeof d.world.agents)[number]
  d.world.agents.push(agent)
  const view = projectView(d, 'p1').tickets.find((t) => t.id === 'SRI-1')!
  assert.equal(view.stages.find((s) => s.id === 'security_review')!.status, 'skipped')
  assert.equal(view.stages.find((s) => s.id === 'implement')!.status, 'pending')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'commit_push', stageDoneThisTurn: true, stages: { commit_push: { status: 'done' } }, agentDoneAt: -1e9 }))
  conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  assert.equal(d.store.getTicket('SRI-1')!.stage, 'sync_main')
})
