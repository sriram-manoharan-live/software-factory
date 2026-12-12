import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentReady, conduct, conductTick, decide, describe, enterStage, pendingInput, resumeInterrupted, submitPrompt, waitFor } from '../src/conductor.ts'
import { agentLoop, initialLaunch } from '../src/agent.ts'
import { providerArgs } from '../src/providers.ts'
import { actOnTicket, autoCloseTicket, bootstrapProject, branchFor, closeTicket, detectNewProjects, markPlanned, postQaReport, projectView, reportStage, sfCommand, shq, startReady, startTicket, syncSidebar, ticketStatus, workspacePushed } from '../src/factory.ts'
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
  // a new project is scoped first: the most capable model at high effort, then it opens the planner
  const scoper = Object.values(d.world.terminals)[0]
  assert.match(scoper.command, /--model claude-opus-5-5 --effort high .*'\/sf-project-scope p1'/)
  assert.equal(scoper.title, 'Scope: Demo App')
  assert.equal(d.store.getProject('p1')!.scope!.state, 'scoping')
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
  assert.equal(api.hasWorkspace, false)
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
  assert.throws(() => startTicket(d, 'SRI-50'), /no Linear project \(pass --project/)
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  assert.throws(() => startTicket(d, 'SRI-2'), /blocked by SRI-1/)

  let seenAtSpawn: unknown = 'unset'
  d.world.onSplit = () => (seenAtSpawn = d.store.getTicket('SRI-1')?.agentTerminal)
  const rec = startTicket(d, 'SRI-1')
  d.world.onSplit = null
  assert.ok(typeof seenAtSpawn === 'string' && seenAtSpawn.startsWith('term_'), 'record exists before the conductor pane starts')
  assert.equal(rec.conductorTerminal, d.world.calls.find((c) => c.args[1] === 'split') && rec.conductorTerminal)
  assert.ok(rec.conductorTerminal)
  assert.equal(rec.status, 'running')
  assert.equal(rec.worktreePath, '/wt/sri-1')
  const wt = d.world.worktrees['/wt/sri-1']
  assert.equal(wt.branch, 'sf/sri-1-scaffold')
  assert.equal(wt.displayName, '🟡 SRI-1 Scaffold')
  assert.equal(wt.status, 'in-progress')
  assert.match(d.world.terminals[rec.agentTerminal!].command, /sf\.ts' agent SRI-1$/)
  assert.deepEqual(rec.launch, { provider: 'claude', model: 'claude-opus-5-5', resume: false, seq: 1 })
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

  // a project-less issue adopted into a factory project, and remembered on restart
  const orphan = startTicket(d, 'SRI-50', { project: 'p1', force: true })
  assert.equal(orphan.projectId, 'p1')
  d.world.terminals[orphan.agentTerminal!].alive = false
  assert.equal(startTicket(d, 'SRI-50', { force: true }).projectId, 'p1')

  // restart after the agent terminal died reuses the workspace
  d.world.terminals[rec.agentTerminal!].alive = false
  const before = Object.keys(d.world.worktrees).length
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'running', stage: 'qa' }))
  const re = startTicket(d, 'SRI-1', { force: true })
  assert.equal(Object.keys(d.world.worktrees).length, before)
  assert.equal(re.stage, 'qa')
  assert.deepEqual(re.launch, { provider: 'claude', model: 'claude-opus-5-5', resume: true, seq: 2 }, 'restart continues the conversation')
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
  // the default prompt follows the ticket's provider (Codex has no /sf-stage); legacy records are Claude
  const launch = d.store.getTicket('SRI-1')!.launch
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: { ...t.launch!, provider: 'codex' } }))
  assert.match(actOnTicket(d, 'SRI-1').prompt!, /^Read and follow .*skills\/sf-stage\/SKILL\.md to run stage "plan" of ticket SRI-1/)
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: undefined }))
  assert.equal(actOnTicket(d, 'SRI-1').prompt, '/sf-stage SRI-1 plan')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch }))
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

/** Script the fake git/gh answers for a ticket workspace: tree state, HEAD, PR head, base branch. */
function gitWorld(d: ReturnType<typeof seeded>, o: { dirty?: boolean; statusFails?: boolean; head?: string; prHead?: string | null; fetchOk?: boolean; onBase?: boolean; rmFails?: boolean }) {
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
  const no = { code: 1, stdout: '', stderr: 'no' }
  d.world.fail = (c) => {
    if (c.cmd === 'git' && c.args[0] === 'status') return o.statusFails ? no : ok(o.dirty ? ' M greet.js\n' : '')
    if (c.cmd === 'git' && c.args[0] === 'rev-parse') return ok(`${o.head ?? 'abc'}\n`)
    if (c.cmd === 'gh' && c.args[0] === 'pr') return o.prHead === null ? no : ok(JSON.stringify({ headRefOid: o.prHead ?? 'abc' }))
    if (c.cmd === 'git' && c.args[0] === 'fetch') return o.fetchOk === false ? no : ok()
    if (c.cmd === 'git' && c.args[0] === 'merge-base') return o.onBase ? ok() : no
    if (c.cmd === 'orca' && c.args[0] === 'worktree' && c.args[1] === 'rm' && o.rmFails) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'busy', message: 'worktree busy' } }), stderr: 'worktree busy' }
    if (c.cmd === 'orca' && c.args[0] === 'terminal' && c.args[1] === 'close' && o.rmFails) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'terminal_not_found', message: 'gone' } }), stderr: 'gone' }
    return null
  }
}

test('workspacePushed: clean tree whose HEAD is the PR head or on the base branch', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  startTicket(d, 'SRI-1')
  const rec = d.store.updateTicket('SRI-1', (t) => ({ ...t, prUrl: 'https://github.com/octo/demo-app/pull/7' }))
  gitWorld(d, {})
  assert.equal(workspacePushed(d, rec), true, 'HEAD is the PR head (merged or open)')
  gitWorld(d, { dirty: true })
  assert.equal(workspacePushed(d, rec), false, 'uncommitted changes')
  gitWorld(d, { statusFails: true })
  assert.equal(workspacePushed(d, rec), false, 'git status failed')
  gitWorld(d, { head: '' })
  assert.equal(workspacePushed(d, rec), false, 'no HEAD')
  gitWorld(d, { prHead: 'old', onBase: true })
  assert.equal(workspacePushed(d, rec), true, 'HEAD already on main')
  gitWorld(d, { prHead: null, onBase: false })
  assert.equal(workspacePushed(d, rec), false, 'local commits not on GitHub')
  gitWorld(d, { prHead: 'old', fetchOk: false, onBase: true })
  assert.equal(workspacePushed(d, rec), false, 'cannot reach GitHub')
  gitWorld(d, { onBase: true })
  assert.equal(workspacePushed(d, { ...rec, prUrl: null }), true, 'no PR: on main')
  assert.equal(workspacePushed(d, { ...rec, projectId: 'nope' }), true, 'no repo: on main')
  assert.equal(workspacePushed(d, { ...rec, worktreePath: undefined }), false, 'no workspace')
})

test('autoCloseTicket: removes a pushed workspace, keeps one with unpushed work', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  assert.equal(autoCloseTicket(d, 'SRI-404'), 'kept')
  const started = startTicket(d, 'SRI-1')
  assert.equal(autoCloseTicket(d, 'SRI-1'), 'kept', 'not done yet')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'done', prUrl: 'https://github.com/octo/demo-app/pull/7' }))

  // Unpushed: the agent pane closes, the workspace stays, the history says why.
  gitWorld(d, { dirty: true })
  assert.equal(autoCloseTicket(d, 'SRI-1'), 'kept')
  let t = d.store.getTicket('SRI-1')!
  assert.equal(t.status, 'done')
  assert.equal(t.agentTerminal, undefined)
  assert.equal(d.world.terminals[started.agentTerminal!].alive, false)
  assert.ok(d.world.worktrees['/wt/sri-1'])
  assert.match(t.history!.at(-1)!.note!, /workspace kept: it has work that is not on GitHub/)

  // Removal refused by Orca: the ticket goes back to done and the workspace stays.
  d.store.updateTicket('SRI-1', (r) => ({ ...r, agentTerminal: started.agentTerminal }))
  gitWorld(d, { rmFails: true })
  assert.equal(autoCloseTicket(d, 'SRI-1'), 'kept')
  t = d.store.getTicket('SRI-1')!
  assert.equal(t.status, 'done')
  assert.match(t.history!.at(-1)!.note!, /could not remove it \(.*worktree busy/)

  // Pushed: closed, workspace removed.
  gitWorld(d, {})
  assert.equal(autoCloseTicket(d, 'SRI-1'), 'removed')
  t = d.store.getTicket('SRI-1')!
  assert.equal(t.status, 'closed')
  assert.equal(d.world.worktrees['/wt/sri-1'], undefined)
  assert.equal(t.history!.at(-1)!.note, 'workspace removed: all work is on GitHub')

  // No workspace at all: nothing to remove.
  d.store.upsertTicket('SRI-77', () => ({ identifier: 'SRI-77', projectId: 'p1', title: 'x', stages: {}, status: 'done' }))
  assert.equal(autoCloseTicket(d, 'SRI-77'), 'kept')
  assert.equal(d.store.getTicket('SRI-77')!.history!.at(-1)!.note, 'agent pane closed')
})

test('conductor auto-closes a finished ticket: removed when pushed, kept (and said so) when not', () => {
  for (const pushed of [true, false]) {
    const d = seeded({ pipeline: { autoMerge: false, autoStartReady: false, autoClose: true, pollMs: 0, questionGraceMs: 20_000 } })
    bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
    const rec = startTicket(d, 'SRI-1')
    d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'qa', stageDoneThisTurn: true, stages: { ...t.stages, qa: { status: 'done' } } }))
    d.world.agents.push({ state: 'done', worktreeId: 'repo-1::/wt/sri-1', terminalHandle: rec.agentTerminal!, sessionId: 's' })
    gitWorld(d, { dirty: !pushed, onBase: true })
    const logs: string[] = []
    assert.equal(conduct(d, 'SRI-1', { log: (l) => logs.push(l), sleep: () => {} }), pushed ? 'closed' : 'done')
    assert.equal(Boolean(d.world.worktrees['/wt/sri-1']), !pushed)
    assert.equal(logs.some((l) => l.includes('workspace kept')), !pushed)
  }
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

test('startReady respects the live agent cap across projects', () => {
  const d = seeded()
  d.store.putDoc('supervisor-settings', { maxAgents: 1 })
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

  // first stage: the agent was launched on the plan model, so just start and prompt
  const opus = { model: 'claude-opus-5-5', resume: false, seq: 1 }
  const first = decide(base({ stage: null, launch: opus }), obs('done', false), cfg)
  assert.deepEqual(first, [{ kind: 'start-stage', stage: 'plan', model: 'claude-opus-5-5', provider: 'claude' }, { kind: 'prompt', text: '/sf-stage SRI-1 plan' }])
  assert.deepEqual(decide(base({ stage: null }), obs(null, false), cfg).map((a) => a.kind), ['start-stage', 'prompt'])

  // advance: a different model means a relaunch that keeps the conversation
  const adv = decide(base({ stage: 'plan', launch: opus, stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }), obs('done'), cfg)
  assert.deepEqual(adv.slice(0, 2), [{ kind: 'relaunch', model: 'claude-sonnet-5-5', resume: true, provider: 'claude' }, { kind: 'start-stage', stage: 'implement', model: 'claude-sonnet-5-5', provider: 'claude' }])
  // complex ticket stays on opus: no relaunch
  const complex = decide(base({ stage: 'plan', launch: opus, estimate: 8, stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }), obs('done'), cfg)
  assert.deepEqual(complex.map((a) => a.kind), ['start-stage', 'prompt'])
  // compaction before advisor (then relaunch on opus), fresh context before qa, compaction on token pressure
  const toAdvisor = enterStage(base({ stage: 'commit_push', launch: { ...opus, model: 'claude-haiku-5-5' } }), 'advisor', null, cfg)
  assert.equal(toAdvisor[0].kind, 'compact')
  assert.match((toAdvisor[0] as { text: string }).text, /^\/compact Keep: ticket SRI-1/)
  assert.deepEqual(toAdvisor[1], { kind: 'relaunch', model: 'claude-opus-5-5', resume: true, provider: 'claude' })
  assert.deepEqual(enterStage(base({ stage: 'push', launch: { ...opus, model: 'claude-sonnet-5-5' } }), 'qa', null, cfg)[0], { kind: 'relaunch', model: 'claude-sonnet-5-5', resume: false, provider: 'claude' })
  assert.equal(enterStage(base({ stage: 'plan', launch: opus }), 'implement', 190_000, cfg)[0].kind, 'compact')
  // merge is the factory's own step: no agent turn, whatever (or no) launch spec the ticket has
  assert.deepEqual(enterStage(base({ stage: 'qa', launch: undefined }), 'merge', null, cfg), [{ kind: 'start-stage', stage: 'merge', model: '', provider: 'claude' }, { kind: 'merge' }])
  assert.deepEqual(enterStage(base({ stage: 'qa', launch: { ...opus, provider: 'codex' } }), 'merge', null, cfg)[0], { kind: 'start-stage', stage: 'merge', model: opus.model, provider: 'codex' })
  // finish after the last stage
  assert.deepEqual(decide(base({ stage: 'merge', stageDoneThisTurn: true, stages: { merge: { status: 'done' } } }), obs('done'), cfg), [{ kind: 'finish' }])
  // done reported but turn still running: wait
  assert.deepEqual(decide(base({ stage: 'plan', stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }), obs('working'), cfg), [])

  // agent asks for permission / question: needs input (red), and back to running
  assert.deepEqual(decide(base({ stage: 'implement', stages: { implement: { status: 'running' } } }), obs('blocked'), cfg), [{ kind: 'status', status: 'needs_input' }])
  assert.deepEqual(decide(base({ stage: 'implement' }), obs('done'), cfg), [{ kind: 'status', status: 'needs_input' }])
  assert.deepEqual(decide(base({ stage: 'implement', status: 'needs_input' }), obs('working'), cfg), [{ kind: 'status', status: 'running' }])
  // a turn that ended while a background subagent runs is not a question
  assert.deepEqual(decide(base({ stage: 'advisor' }), { agent: 'done', turnSeen: true, contextTokens: null, backgroundPending: true }, cfg), [])
  assert.deepEqual(decide(base({ stage: 'advisor', status: 'needs_input' }), { agent: 'done', turnSeen: true, contextTokens: null, backgroundPending: true }, cfg), [{ kind: 'status', status: 'running' }])
  // before the prompt is picked up, a stale "done" is not a question
  assert.deepEqual(decide(base({ stage: 'implement' }), obs('done', false), cfg), [])
  // failure
  assert.deepEqual(decide(base({ stage: 'qa', stages: { qa: { status: 'failed' } } }), obs('done'), cfg), [{ kind: 'status', status: 'failed' }])
  assert.deepEqual(decide(base({ stage: 'qa', status: 'failed', stages: { qa: { status: 'failed' } } }), obs('done'), cfg), [])

  assert.equal(describe({ kind: 'compact', text: '/compact Keep: x' }), '→ /compact')
  assert.equal(describe({ kind: 'relaunch', model: 'm', resume: true, provider: 'claude' }), '↻ relaunch on m')
  assert.equal(describe({ kind: 'relaunch', model: 'm', resume: false, provider: 'claude' }), '↻ relaunch on m (fresh context)')
  assert.equal(describe({ kind: 'prompt', text: '/sf-stage X qa' }), '→ /sf-stage X qa')
  assert.equal(describe({ kind: 'start-stage', stage: 'qa', model: 'm' }), '▶ stage Manual QA on m')
  assert.equal(describe({ kind: 'status', status: 'failed' }), 'status failed')
  assert.equal(describe({ kind: 'finish' }), 'finish')
})

test('conductor drives a ticket through every stage end to end', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  // GitHub: the PR the commit_push stage opened reports merged when the factory merges it
  d.world.fail = (c) => (c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === 'view' ? { code: 0, stdout: JSON.stringify({ state: 'MERGED', headRefOid: 'abc' }), stderr: '' } : null)
  const term = rec.agentTerminal!
  const agent: (typeof d.world.agents)[number] = { state: 'done', worktreeId: 'repo-1::/wt/sri-1', terminalHandle: term, sessionId: 'sess' }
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
        // Orca keeps the turn "working" and flags the pending permission prompt in programStatus.
        agent.programStatus = { state: 'blocked', kind: 'permission' }
        log.push('asked')
        return
      }
      if (agent.programStatus) {
        agent.programStatus = null
        return
      }
      reportStage(d, 'SRI-1', t.stage!, 'done', undefined, t.stage === 'commit_push' ? 'https://github.com/octo/demo/pull/7' : undefined)
      agent.state = 'done'
    }
  }
  const final = conduct(d, 'SRI-1', { log: (l) => log.push(l), sleep, readTokens: () => 1000, readBackground: () => [] })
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
  assert.deepEqual(sent.filter((s) => s.startsWith('/sf-stage')).map((s) => s.split(' ')[2]), STAGE_IDS.filter((s) => s !== 'merge'), 'every stage prompts the agent except merge, which the factory does itself')
  assert.ok(!sent.some((s) => s.startsWith('/model') || s === '/clear'), 'never touches the saved default model')
  assert.equal(sent.filter((s) => s.startsWith('/compact')).length, 2)
  assert.ok(log.some((l) => l === 'SRI-1: ↻ relaunch on claude-sonnet-5-5 (fresh context)'), 'fresh context before QA')
  assert.ok(log.some((l) => l === 'SRI-1: ↻ relaunch on claude-haiku-5-5'))
  assert.equal(t.launch!.seq, t.agentSeq)
  assert.ok(log.includes('SRI-1: status needs_input'), 'blocked agent shows red')
  assert.ok(log.some((l) => l.includes('pipeline complete')))
  assert.ok(ticks > STAGE_IDS.length)
})

test('conductor stops on closed terminals, missing tickets, tick limits; autoStartReady starts dependents', () => {
  const d = seeded({ pipeline: { autoMerge: false, autoStartReady: true, pollMs: 0, questionGraceMs: 20_000 } })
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

test('conductor accepts the folder-trust prompt and waits for the agent before the first stage', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  const term = d.world.terminals[rec.agentTerminal!]
  term.screen = 'Do you trust the files in this folder?\n❯ 1. Yes, I trust this folder\n  2. No, exit'
  let r = conductTick(d, 'SRI-1', false, { readTokens: () => null, sleep: () => {} })
  assert.deepEqual(r.actions, [])
  assert.deepEqual(term.sent, ['\r'])
  assert.equal(d.store.getTicket('SRI-1')!.stage, null)
  term.screen = '> '
  r = conductTick(d, 'SRI-1', false, { readTokens: () => null, sleep: () => {} })
  assert.equal(d.store.getTicket('SRI-1')!.stage, 'plan')
  assert.equal(term.sent.at(-1), '/sf-stage SRI-1 plan')
  // agent busy (TUI not idle) before reporting: wait
  const d2 = seeded()
  bootstrapProject(d2, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const r2 = startTicket(d2, 'SRI-1')
  d2.world.fail = (c) => (c.args[1] === 'wait' ? { code: 1, stdout: '{"ok":false,"error":{"code":"timeout","message":"t"}}', stderr: '' } : null)
  assert.equal(agentReady(d2, r2.agentTerminal!), false)
  assert.deepEqual(conductTick(d2, 'SRI-1', false, { readTokens: () => null, sleep: () => {} }).actions, [])
})

test('project view includes adopted tickets and local-only projects', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  d.world.addIssue('SRI-70', 'Adopted one')
  startTicket(d, 'SRI-70', { project: 'p1', force: true })
  assert.ok(projectView(d, 'p1').tickets.some((t) => t.id === 'SRI-70' && t.status === 'running' && t.hasWorkspace))
  bootstrapProject(d, { id: 'local-x', name: 'Local X', statusType: 'started' }, { launchPlanner: false })
  d.world.addIssue('SRI-71', 'Local ticket')
  startTicket(d, 'SRI-71', { project: 'local-x', force: true })
  const calls = d.world.calls.length
  const v = projectView(d, 'local-x')
  assert.deepEqual(v.tickets.map((t) => t.id), ['SRI-71'])
  assert.ok(!d.world.calls.slice(calls).some((c) => c.args[1] === 'list-issues'))
})

test('agent loop: launches on the requested model and relaunches on each new seq', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  startTicket(d, 'SRI-1')
  const runs: string[][] = []
  const logs: string[] = []
  const n = agentLoop(d, 'SRI-1', (cmd, args, env) => {
    runs.push([cmd, ...args, env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE])
    // while the first Claude runs, the conductor asks for a fresh sonnet session
    if (runs.length === 1) d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: { model: 'claude-sonnet-5-5', resume: true, seq: 2 } }))
    return 0
  }, (l) => logs.push(l))
  assert.equal(n, 2)
  assert.deepEqual(runs, [
    ['claude', '--model', 'claude-opus-5-5', '--permission-mode', 'auto', '75'],
    ['claude', '--model', 'claude-sonnet-5-5', '--permission-mode', 'auto', '--continue', '75']
  ])
  assert.match(logs[0], /launching Claude Code on claude-opus-5-5 \(fresh context\)/)
  assert.match(logs[1], /claude-sonnet-5-5 \(continuing conversation\)/)
  assert.equal(d.store.getTicket('SRI-1')!.agentSeq, 2)
  assert.equal(agentLoop(d, 'SRI-404', () => 0, () => {}), 0)
  assert.deepEqual(providerArgs(d.cfg, 'claude', 'm', true), ['--model', 'm', '--permission-mode', 'auto', '--continue'])
  assert.deepEqual(initialLaunch({ stage: null, estimate: 9 }, d), { provider: 'claude', model: 'claude-opus-5-5', resume: false, seq: 1 })
  assert.deepEqual(initialLaunch({ stage: 'implement', estimate: 1 }, d), { provider: 'claude', model: 'claude-sonnet-5-5', resume: true, seq: 1 })
})

test('conductor: unsent prompt gets a second Enter; relaunch waits are bounded', () => {
  const screen = ['⏺ done', '─'.repeat(40), '❯ /sf-stage SRI-1 plan', '─'.repeat(40), '  ⏵⏵ accept edits on'].join('\n')
  assert.equal(pendingInput(screen), '/sf-stage SRI-1 plan')
  assert.equal(pendingInput(['─'.repeat(40), '❯ ', '─'.repeat(40)].join('\n')), '')
  assert.equal(pendingInput('no box'), '')
  // Codex: the last › line and its wrapped continuation; its placeholder once submitted
  const codex = ['• Working', '› Read and follow /f/skills/sf-stage/SKILL.md to run stage "plan" of ticket SRI-1; where it', '  names a Claude command do that review yourself.', '', '  GPT-6 default · ~/w']
  assert.equal(pendingInput(codex.join('\n')), 'Read and follow /f/skills/sf-stage/SKILL.md to run stage "plan" of ticket SRI-1; where it names a Claude command do that review yourself.')
  assert.equal(pendingInput(['› only line', '  wrapped tail'].join('\n')), 'only line wrapped tail')
  const cd = seeded()
  const cterm = cd.orca.createTerminal('path:/x', 'c', 'codex', true)
  const long = 'Read and follow /f/skills/sf-stage/SKILL.md to run stage "plan" of ticket SRI-1; where it names a Claude command do that review yourself. Report it with `sf stage SRI-1 plan done`.'
  cd.world.onSend = (_h, text) => {
    if (text === long) cd.world.terminals[cterm].screen = ['› Read and follow /f/skills/sf-stage/SKILL.md to run stage "plan" of ticket SRI-1; where it', '  names a Claude command do that review yourself. Report it with sf stage SRI-1 plan done.', ''].join('\n')
  }
  submitPrompt(cd, cterm, long, () => {})
  assert.deepEqual(cd.world.sentTo(cterm).slice(-2), [long, '\r'], 'Codex gets its second Enter')
  cd.world.onSend = null
  cd.world.terminals[cterm].screen = '› Ask Codex to do anything'
  submitPrompt(cd, cterm, long, () => {})
  assert.equal(cd.world.sentTo(cterm).at(-1), long, 'already submitted: no extra Enter')
  let slept = 0
  assert.equal(waitFor(() => false, 1000, (ms) => (slept += ms)), false)
  assert.equal(slept, 1000)

  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  const term = d.world.terminals[rec.agentTerminal!]
  d.world.onSend = (_h, text) => {
    if (text.startsWith('/sf-stage')) term.screen = ['─'.repeat(40), `❯ ${text}`, '─'.repeat(40)].join('\n')
  }
  conductTick(d, 'SRI-1', false, { readTokens: () => null, sleep: () => {} })
  assert.deepEqual(term.sent.slice(-2), ['/sf-stage SRI-1 plan', '\r'])

  // relaunch whose agent never comes back: bounded wait, still proceeds to prompt
  d.world.onSend = null
  term.screen = ''
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }))
  d.world.agents.push({ state: 'done', worktreeId: 'repo-1::/wt/sri-1', terminalHandle: rec.agentTerminal!, sessionId: 's' })
  let waits = 0
  const r = conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => waits++, waitMs: 1000 })
  assert.deepEqual(r.actions.map((a) => a.kind), ['relaunch', 'start-stage', 'prompt'])
  assert.ok(waits >= 3)
  assert.equal(d.store.getTicket('SRI-1')!.launch!.seq, 2)
})

test('conductor resumes a stage that was interrupted mid-flight', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  assert.equal(resumeInterrupted(d, 'SRI-1', { sleep: () => {} }), null, 'no stage yet')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', stages: { implement: { status: 'running' } } }))
  const logs: string[] = []
  conduct(d, 'SRI-1', { log: (l) => logs.push(l), sleep: () => {}, maxTicks: 1, readTokens: () => null })
  assert.equal(logs[0], 'SRI-1: resumed interrupted stage → /sf-stage SRI-1 implement')
  assert.equal(d.world.sentTo(rec.agentTerminal!).at(-1), '/sf-stage SRI-1 implement')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stageDoneThisTurn: true }))
  assert.equal(resumeInterrupted(d, 'SRI-1'), null)
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stageDoneThisTurn: false, stages: { implement: { status: 'done' } } }))
  assert.equal(resumeInterrupted(d, 'SRI-1'), null)
  assert.equal(resumeInterrupted(d, 'SRI-404'), null)
  // a Codex agent is resumed with the Codex prompt; a legacy record (no launch spec) as Claude
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stages: { implement: { status: 'running' } }, launch: { ...t.launch!, provider: 'codex' } }))
  assert.match(resumeInterrupted(d, 'SRI-1', { sleep: () => {} })!, /^Read and follow .*stage "implement" of ticket SRI-1/)
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: undefined }))
  assert.equal(resumeInterrupted(d, 'SRI-1', { sleep: () => {} }), '/sf-stage SRI-1 implement')
})

test('question debounce: brief idle blips stay running, a settled idle turn goes red', () => {
  let clock = 0
  const d = makeDeps({ now: () => clock })
  const w = d.world
  w.projects.push({ id: 'p1', name: 'Demo App', url: 'u', description: 'd', state: 'started' })
  w.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'security_review', stages: { security_review: { status: 'running' } } }))
  const agent: (typeof w.agents)[number] = { state: 'done', worktreeId: 'repo-1::/wt/sri-1', terminalHandle: rec.agentTerminal!, sessionId: 's' }
  w.agents.push(agent)
  const tick = () => conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  clock = 1_000
  assert.deepEqual(tick().actions, [], 'first idle observation: within grace')
  assert.equal(d.store.getTicket('SRI-1')!.agentDoneAt, 1_000)
  clock = 15_000
  assert.deepEqual(tick().actions, [])
  clock = 21_000
  assert.deepEqual(tick().actions, [{ kind: 'status', status: 'needs_input' }])
  agent.state = 'working'
  clock = 22_000
  assert.deepEqual(tick().actions, [{ kind: 'status', status: 'running' }])
  assert.equal(d.store.getTicket('SRI-1')!.agentDoneAt, null)

  // a restarted conductor does not re-prompt an agent that is still busy
  assert.equal(resumeInterrupted(d, 'SRI-1', { sleep: () => {} }), null)
  assert.equal(w.sentTo(rec.agentTerminal!).length, 0)
})

test('conductor: a relaunched agent Orca has not seen yet moves on once it reported the stage and is idle', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  d.world.agents = []
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'advisor', stageDoneThisTurn: true, stages: { advisor: { status: 'done' } } }))
  const r = conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {}, providers: () => ({ installed: { claude: true }, usage: { claude: { pct: 1, resetsAt: null }, codex: { pct: null, resetsAt: null }, cursor: { pct: null, resetsAt: null } }, limitedUntil: {} }) })
  assert.ok(r.actions.some((a) => a.kind === 'start-stage' && a.stage === 'simplify'), 'next stage started')
  // not reported: an unseen agent is not assumed done
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'simplify', stageDoneThisTurn: false, stages: { ...t.stages, simplify: { status: 'running' } } }))
  const r2 = conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  assert.ok(!r2.actions.some((a) => a.kind === 'start-stage'))
  assert.equal(d.store.getTicket('SRI-1')!.agentState, null)
  assert.ok(rec.agentTerminal)
})

test('conductor: a Codex prompt Orca still holds as an unsent draft gets Enter, at submit and on later ticks', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  const term = d.world.terminals[rec.agentTerminal!]
  term.screen = '›'
  const prompt = 'Read and follow /f/skills/sf-stage/SKILL.md to run stage "plan" of ticket SRI-1.'
  term.draft = prompt
  submitPrompt(d, term.handle, prompt, () => {})
  assert.deepEqual(term.sent.slice(-2), [prompt, '\r'])
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'plan', stageDoneThisTurn: false, stages: { plan: { status: 'running' } } }))
  const before = term.sent.length
  const r = conductTick(d, 'SRI-1', false, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  assert.deepEqual(r.actions, [])
  assert.deepEqual(term.sent.slice(before), ['\r'])
  // someone else's half-typed text is left alone
  term.draft = '/sf-stage SRI-1 implement'
  conductTick(d, 'SRI-1', false, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  assert.equal(term.sent.length, before + 1, 'a suggestion for another stage is not submitted')
  term.draft = 'my own note'
  conductTick(d, 'SRI-1', false, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  assert.equal(term.sent.length, before + 1)
  assert.equal(d.orca.draft('gone'), '')
})

test('startTicket: restarting the agent keeps a stage it already reported, so the conductor moves on', () => {
  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'commit_push', stages: { commit_push: { status: 'running' } } }))
  reportStage(d, 'SRI-1', 'commit_push', 'done', 'pushed')
  // e.g. handed to another agent, or Orca restarted and the pane was gone
  const gone = () => (d.world.terminals[d.store.getTicket('SRI-1')!.agentTerminal!].alive = false)
  gone()
  assert.equal(startTicket(d, 'SRI-1', { force: true }).stageDoneThisTurn, true)
  // a stage still running is not marked reported
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'advisor', stages: { ...t.stages, advisor: { status: 'running' } } }))
  gone()
  assert.equal(startTicket(d, 'SRI-1', { force: true }).stageDoneThisTurn, false)
})
