import assert from 'node:assert/strict'
import { test } from 'node:test'
import { conduct, conductTick, decide, describe, enterStage } from '../src/conductor.ts'
import { actOnTicket, agentLaunchCommand, bootstrapProject, branchFor, closeTicket, detectNewProjects, markPlanned, postQaReport, projectView, reportStage, sfCommand, shq, startReady, startTicket, syncSidebar, ticketStatus } from '../src/factory.ts'
import { STAGE_IDS } from '../src/config.ts'
import type { TicketRecord } from '../src/state.ts'
import { makeDeps } from './fake.ts'

/** A bootstrapped project p1 with SRI-1 <- SRI-2, SRI-1 <- SRI-3, SRI-2/3 <- SRI-4. */
function seeded(cfg = {}) {
  const d = makeDeps({ cfg })
  const w = d.world
  w.projects.push({ id: 'p1', name: 'Demo App', url: 'https://linear/p1', description: 'demo', state: 'started' })
  w.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  w.addIssue('SRI-2', 'API', { project: { id: 'p1' }, blockedBy: ['SRI-1'], estimate: 8 })
  w.addIssue('SRI-3', 'Docs', { project: { id: 'p1' }, blockedBy: ['SRI-1'] })
  w.addIssue('SRI-4', 'UI', { project: { id: 'p1' }, blockedBy: ['SRI-2', 'SRI-3'] })
  return d
}

test('projects: detect, bootstrap (repo, orca, planner), plan mark', async () => {
  const d = seeded()
  d.world.projects.push({ id: 'p0', name: 'Old', url: '', description: '', state: 'backlog' })
  assert.deepEqual((await detectNewProjects(d)).map((p) => p.id), ['p1'])
  const [p] = await detectNewProjects(d)
  const rec = bootstrapProject(d, p)
  assert.equal(rec.repo, 'octo/demo-app')
  assert.equal(rec.phase, 'bootstrapped')
  assert.equal(d.world.repos[0].path, rec.localPath)
  const planner = Object.values(d.world.terminals)[0]
  assert.match(planner.command, /--model claude-opus-5-5 .*'\/sf-plan-project p1'/)
  assert.equal(planner.title, 'Plan: Demo App')
  assert.deepEqual(await detectNewProjects(d), [])

  assert.equal(markPlanned(d, 'p1').phase, 'planned')
  const again = bootstrapProject(d, p)
  assert.equal(again.phase, 'planned')
  assert.equal(again.createdAt, rec.createdAt)
  assert.equal(Object.keys(d.world.terminals).length, 1, 'planned projects do not relaunch the planner')
  bootstrapProject(d, { ...p, id: 'p9', name: 'Quiet' }, { launchPlanner: false })
  assert.equal(Object.keys(d.world.terminals).length, 1)
})

test('helpers: shell quoting, branch names, launch command', () => {
  const d = makeDeps()
  assert.equal(shq(`it's`), `'it'\\''s'`)
  assert.equal(sfCommand(d), `node --no-warnings=ExperimentalWarning '/factory/bin/sf.ts'`)
  assert.equal(branchFor({ identifier: 'SRI-12', title: 'Add OAuth login & sessions for the dashboard area!' }), 'sf/sri-12-add-oauth-login-sessions-for-the-dashboa')
  assert.equal(agentLaunchCommand(d, 'm1'), 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=75 claude --model m1 --permission-mode acceptEdits')
})

test('project view: stages, statuses, ready set, counts', () => {
  const d = seeded()
  assert.throws(() => projectView(d, 'p1'), /unknown project/)
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  let v = projectView(d, 'p1')
  assert.deepEqual(v.levels, [['SRI-1'], ['SRI-2', 'SRI-3'], ['SRI-4']])
  assert.deepEqual(v.ready, ['SRI-1'])
  assert.equal(v.tickets.find((t) => t.id === 'SRI-4')!.status, 'blocked')
  assert.equal(v.counts.ready, 1)
  assert.equal(v.tickets[0].stages.length, STAGE_IDS.length)

  d.world.issues['SRI-1'].state = { name: 'Done', type: 'completed' }
  d.store.upsertTicket('SRI-2', () => ({ identifier: 'SRI-2', projectId: 'p1', title: 'API', stages: { plan: { status: 'done' } }, stage: 'implement', status: 'needs_input', contextTokens: 150_000, agentTerminal: 't' }))
  v = projectView(d, 'p1')
  const api = v.tickets.find((t) => t.id === 'SRI-2')!
  assert.equal(api.status, 'needs_input')
  assert.equal(api.color, '#ef4444')
  assert.equal(api.stageLabel, 'Implement')
  assert.equal(api.contextPct, 75)
  assert.equal(api.hasTerminal, true)
  assert.equal(api.stages[0].status, 'done')
  assert.deepEqual(v.ready, ['SRI-3'])
  assert.equal(v.counts.done, 1)
})

test('ticketStatus precedence', () => {
  const issue = { stateType: 'unstarted' } as never
  const rec = (status: TicketRecord['status']) => ({ status }) as TicketRecord
  assert.equal(ticketStatus(issue, null, true), 'ready')
  assert.equal(ticketStatus(issue, rec('running'), false), 'running')
  assert.equal(ticketStatus(issue, rec('closed'), false), 'closed')
  assert.equal(ticketStatus(issue, rec('done'), false), 'done')
  assert.equal(ticketStatus(issue, rec('ready'), false), 'blocked')
})

test('tickets: start guards, workspace + panes, sidebar, Linear state', () => {
  const d = seeded()
  assert.throws(() => startTicket(d, 'SRI-1'), /not bootstrapped/)
  d.world.addIssue('SRI-50', 'Orphan')
  assert.throws(() => startTicket(d, 'SRI-50'), /no Linear project/)
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  assert.throws(() => startTicket(d, 'SRI-2'), /blocked by SRI-1/)

  const rec = startTicket(d, 'SRI-1')
  assert.equal(rec.status, 'running')
  assert.equal(rec.worktreePath, '/wt/sri-1')
  const wt = d.world.worktrees['/wt/sri-1']
  assert.equal(wt.branch, 'sf/sri-1-scaffold')
  assert.equal(wt.displayName, '🟡 SRI-1 Scaffold')
  assert.equal(wt.status, 'in-progress')
  assert.match(d.world.terminals[rec.agentTerminal!].command, /claude --model claude-opus-5-5/)
  assert.match(d.world.terminals[rec.conductorTerminal!].command, /sf\.ts' conduct SRI-1$/)
  assert.equal(d.world.issues['SRI-1'].state.name, 'In Progress')
  assert.throws(() => startTicket(d, 'SRI-1'), /already running/)

  // --force bypasses dependency checks; a dependency marked done in the store also unblocks
  assert.equal(startTicket(d, 'SRI-2', { force: true }).status, 'running')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'done' }))
  assert.equal(startTicket(d, 'SRI-3').identifier, 'SRI-3')
  d.world.issues['SRI-2'].state = { name: 'Done', type: 'completed' }
  d.store.updateTicket('SRI-3', (t) => ({ ...t, status: 'done' }))
  assert.equal(startTicket(d, 'SRI-4').status, 'running')

  // restart after the agent terminal died reuses the workspace
  d.world.terminals[rec.agentTerminal!].alive = false
  const before = Object.keys(d.world.worktrees).length
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'running', stage: 'qa' }))
  const re = startTicket(d, 'SRI-1', { force: true })
  assert.equal(Object.keys(d.world.worktrees).length, before)
  assert.equal(re.stage, 'qa')
})

test('tickets: report stage, act, QA report, close', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'commit_push' }))
  let r = reportStage(d, 'SRI-1', 'commit_push', 'done', 'pushed', 'https://gh/pr/1')
  assert.equal(r.stages.commit_push!.status, 'done')
  assert.equal(r.stages.commit_push!.note, 'pushed')
  assert.equal(r.stageDoneThisTurn, true)
  assert.equal(r.prUrl, 'https://gh/pr/1')
  assert.deepEqual(d.world.issues['SRI-1'].attachments, ['https://gh/pr/1'])
  r = reportStage(d, 'SRI-1', 'plan', 'done')
  assert.equal(r.stageDoneThisTurn, true, 'reporting another stage leaves the flag alone')
  r = reportStage(d, 'SRI-1', 'commit_push', 'fail', 'auth')
  assert.equal(r.status, 'failed')
  assert.equal(r.stageDoneThisTurn, false)
  assert.equal(d.world.worktrees['/wt/sri-1'].displayName, '❌ SRI-1 Scaffold')
  r = reportStage(d, 'SRI-1', 'commit_push', 'done')
  assert.equal(r.status, 'running')
  assert.throws(() => reportStage(d, 'SRI-1', 'bogus' as never, 'done'), /unknown stage/)

  // act: custom prompt, default stage prompt, and resetting failed/needs_input to running
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'needs_input' }))
  assert.deepEqual(actOnTicket(d, 'SRI-1', 'yes, use postgres'), { started: false, prompt: 'yes, use postgres' })
  assert.equal(d.store.getTicket('SRI-1')!.status, 'running')
  assert.equal(actOnTicket(d, 'SRI-1').prompt, '/sf-stage SRI-1 commit_push')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: null, status: 'failed' }))
  assert.equal(actOnTicket(d, 'SRI-1', '  ').prompt, '/sf-stage SRI-1 plan')
  assert.equal(d.store.getTicket('SRI-1')!.status, 'running')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'done' }))
  actOnTicket(d, 'SRI-1', 'x')
  assert.equal(d.store.getTicket('SRI-1')!.status, 'done')
  assert.deepEqual(d.world.sentTo(rec.agentTerminal!).slice(-1), ['x'])
  // act on a ticket with no live terminal starts it
  assert.deepEqual(actOnTicket(d, 'SRI-3'), { started: true, prompt: null })

  postQaReport(d, 'SRI-1', { passed: 3, failed: 0, summary: 'all good', details: '| a |' })
  assert.match(d.world.issues['SRI-1'].comments.at(-1)!, /Manual QA: ✅ PASS[\s\S]*3 passed, 0 failed/)
  postQaReport(d, 'SRI-1', { passed: 1, failed: 2, summary: 's', details: '' })
  assert.match(d.world.issues['SRI-1'].comments.at(-1)!, /❌ FAIL/)

  assert.throws(() => closeTicket(d, 'SRI-9'), /unknown ticket/)
  assert.throws(() => closeTicket(d, 'SRI-3'), /only done tickets/)
  const closed = closeTicket(d, 'SRI-1')
  assert.equal(closed.status, 'closed')
  assert.equal(d.world.worktrees['/wt/sri-1'], undefined)
  d.store.upsertTicket('SRI-77', () => ({ identifier: 'SRI-77', projectId: 'p1', title: 'x', stages: {}, status: 'done' }))
  assert.equal(closeTicket(d, 'SRI-77').status, 'closed')
})

test('sidebar sync: review column, closed and unbound tickets are skipped', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  syncSidebar(d, { ...rec, stage: 'code_review' })
  assert.equal(d.world.worktrees['/wt/sri-1'].status, 'in-review')
  assert.equal(d.world.worktrees['/wt/sri-1'].displayName, '🟡 SRI-1 Scaffold · Code review')
  syncSidebar(d, { ...rec, stage: 'code_review', status: 'done' })
  assert.equal(d.world.worktrees['/wt/sri-1'].status, 'completed')
  const calls = d.world.calls.length
  syncSidebar(d, { ...rec, status: 'closed' })
  syncSidebar(d, { ...rec, worktreeSelector: undefined })
  assert.equal(d.world.calls.length, calls)
})

test('startReady respects maxParallel', () => {
  const d = seeded({ pipeline: { autoMerge: true, autoStartReady: false, pollMs: 0, maxParallel: 1 } })
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  d.world.issues['SRI-1'].state = { name: 'Done', type: 'completed' }
  assert.deepEqual(startReady(d, 'p1'), ['SRI-2'])
  assert.deepEqual(startReady(d, 'p1'), [])
})

// ---------- conductor ----------

const base = (over: Partial<TicketRecord> = {}): TicketRecord => ({ identifier: 'SRI-1', projectId: 'p1', title: 't', stages: {}, status: 'running', updatedAt: 0, ...over })

test('conductor decide: entering, advancing, needs-input, failure, finish', () => {
  const { cfg } = makeDeps()
  const obs = (agent: 'working' | 'blocked' | 'waiting' | 'done' | null, turnSeen = true, contextTokens: number | null = null) => ({ agent, turnSeen, contextTokens })
  assert.deepEqual(decide(base({ status: 'done' }), obs('done'), cfg), [])
  assert.deepEqual(decide(base({ status: 'closed' }), obs('done'), cfg), [])

  const first = decide(base({ stage: null }), obs('done', false), cfg)
  assert.deepEqual(first.map((a) => a.kind), ['send', 'start-stage', 'send'])
  assert.deepEqual(first[0], { kind: 'send', text: '/model claude-opus-5-5', waitIdle: true })
  assert.deepEqual(first[2], { kind: 'send', text: '/sf-stage SRI-1 plan', waitIdle: false })

  // stage finished and the turn ended: advance; complex ticket gets the complex model
  const adv = decide(base({ stage: 'plan', estimate: 8, stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }), obs('done'), cfg)
  assert.deepEqual(adv[1], { kind: 'start-stage', stage: 'implement', model: 'claude-opus-5-5' })
  // compaction policy before advisor, clear before qa, compaction on token pressure
  const toAdvisor = enterStage(base({ stage: 'commit_push' }), 'advisor', null, cfg)
  assert.match((toAdvisor[0] as { text: string }).text, /^\/compact Keep: ticket SRI-1/)
  assert.equal((enterStage(base({ stage: 'push' }), 'qa', null, cfg)[0] as { text: string }).text, '/clear')
  assert.match((enterStage(base({ stage: 'plan' }), 'implement', 190_000, cfg)[0] as { text: string }).text, /^\/compact/)
  // finish after the last stage
  assert.deepEqual(decide(base({ stage: 'merge', stageDoneThisTurn: true, stages: { merge: { status: 'done' } } }), obs('done'), cfg), [{ kind: 'finish' }])
  // done reported but turn still running: wait
  assert.deepEqual(decide(base({ stage: 'plan', stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }), obs('working'), cfg), [])

  // agent asks for permission / question: needs input (red), and back to running
  assert.deepEqual(decide(base({ stage: 'implement', stages: { implement: { status: 'running' } } }), obs('blocked'), cfg), [{ kind: 'status', status: 'needs_input' }])
  assert.deepEqual(decide(base({ stage: 'implement' }), obs('done'), cfg), [{ kind: 'status', status: 'needs_input' }])
  assert.deepEqual(decide(base({ stage: 'implement', status: 'needs_input' }), obs('working'), cfg), [{ kind: 'status', status: 'running' }])
  // before the prompt is picked up, a stale "done" is not a question
  assert.deepEqual(decide(base({ stage: 'implement' }), obs('done', false), cfg), [])
  // failure
  assert.deepEqual(decide(base({ stage: 'qa', stages: { qa: { status: 'failed' } } }), obs('done'), cfg), [{ kind: 'status', status: 'failed' }])
  assert.deepEqual(decide(base({ stage: 'qa', status: 'failed', stages: { qa: { status: 'failed' } } }), obs('done'), cfg), [])

  assert.equal(describe({ kind: 'send', text: 'line1\nline2', waitIdle: false }), '→ line1')
  assert.equal(describe({ kind: 'start-stage', stage: 'qa', model: 'm' }), '▶ stage Manual QA on m')
  assert.equal(describe({ kind: 'status', status: 'failed' }), 'status failed')
  assert.equal(describe({ kind: 'finish' }), 'finish')
})

test('conductor drives a ticket through every stage end to end', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  const term = rec.agentTerminal!
  const agent = { state: 'done' as 'working' | 'blocked' | 'done', worktreeId: 'repo-1::/wt/sri-1', terminalHandle: term, sessionId: 'sess' }
  d.world.agents.push(agent)
  const log: string[] = []
  let ticks = 0
  // Simulated agent: after each stage prompt, works one tick, reports done, ends its turn.
  const sleep = () => {
    ticks++
    const t = d.store.getTicket('SRI-1')!
    const last = d.world.sentTo(term).at(-1) ?? ''
    if (agent.state === 'done' && last.startsWith('/sf-stage') && !t.stageDoneThisTurn && t.stages[t.stage!]?.status === 'running') {
      agent.state = 'working'
    } else if (agent.state === 'working') {
      if (t.stage === 'implement' && !log.some((l) => l.includes('asked'))) {
        agent.state = 'blocked'
        log.push('asked')
        return
      }
      reportStage(d, 'SRI-1', t.stage!, 'done', undefined, t.stage === 'commit_push' ? 'https://gh/pr/7' : undefined)
      agent.state = 'done'
    } else if (agent.state === 'blocked') {
      agent.state = 'working'
    }
  }
  const final = conduct(d, 'SRI-1', { log: (l) => log.push(l), sleep, readTokens: () => 1000 })
  assert.equal(final, 'done')
  const t = d.store.getTicket('SRI-1')!
  assert.equal(t.status, 'done')
  assert.equal(t.sessionId, 'sess')
  assert.equal(t.contextTokens, 1000)
  for (const s of STAGE_IDS) assert.equal(t.stages[s]?.status, 'done', s)
  assert.equal(d.world.issues['SRI-1'].state.name, 'Done')
  assert.equal(d.world.worktrees['/wt/sri-1'].displayName, '✅ SRI-1 Scaffold')
  assert.equal(d.world.worktrees['/wt/sri-1'].status, 'completed')
  const sent = d.world.sentTo(term)
  assert.deepEqual(sent.filter((s) => s.startsWith('/sf-stage')).map((s) => s.split(' ')[2]), [...STAGE_IDS])
  assert.ok(sent.includes('/clear'))
  assert.equal(sent.filter((s) => s.startsWith('/compact')).length, 2)
  assert.ok(sent.includes('/model claude-haiku-5-5'))
  assert.ok(log.includes('SRI-1: status needs_input'), 'blocked agent shows red')
  assert.ok(log.some((l) => l.includes('pipeline complete')))
  assert.ok(ticks > STAGE_IDS.length)
})

test('conductor stops on closed terminals, missing tickets, tick limits; autoStartReady starts dependents', () => {
  const d = seeded({ pipeline: { autoMerge: false, autoStartReady: true, pollMs: 0, maxParallel: 4 } })
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  assert.equal(conduct(d, 'SRI-404', { log: () => {} }), 'closed')
  assert.throws(() => conductTick(d, 'SRI-404', false), /no agent terminal/)
  const rec = startTicket(d, 'SRI-1')
  const logs: string[] = []
  assert.equal(conduct(d, 'SRI-1', { log: (l) => logs.push(l), sleep: () => {}, maxTicks: 2, readTokens: () => null }), 'running')
  d.world.terminals[rec.agentTerminal!].alive = false
  assert.equal(conduct(d, 'SRI-1', { log: (l) => logs.push(l), sleep: () => {} }), 'running')
  assert.ok(logs.some((l) => l.includes('agent terminal closed')))

  // last stage (qa when autoMerge is off) done -> Linear In Review, dependents auto-start
  d.world.terminals[rec.agentTerminal!].alive = true
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'qa', stageDoneThisTurn: true, stages: { ...t.stages, qa: { status: 'done' } } }))
  d.world.agents.push({ state: 'done', worktreeId: 'repo-1::/wt/sri-1', terminalHandle: rec.agentTerminal!, sessionId: 's' })
  assert.equal(conduct(d, 'SRI-1', { log: (l) => logs.push(l), sleep: () => {} }), 'done')
  assert.equal(d.world.issues['SRI-1'].state.name, 'In Review')
  assert.ok(logs.includes('started SRI-2') && logs.includes('started SRI-3'))
  assert.equal(conduct(d, 'SRI-1', { log: () => {} }), 'done')

  // unbound worktree path: tokens unknown
  d.store.updateTicket('SRI-2', (t) => ({ ...t, worktreePath: undefined }))
  assert.equal(conductTick(d, 'SRI-2', false).rec.contextTokens, null)
})
