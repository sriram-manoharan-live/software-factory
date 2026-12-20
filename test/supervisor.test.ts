import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { comboSummary, comboTickets, launchComboAgent, postComboReport, prepareCombo, TEST_FILE, type ComboManifest } from '../src/combo.ts'
import { conduct, conductTick, pidAlive } from '../src/conductor.ts'
import { validateConfig, defaultConfig } from '../src/config.ts'
import { claudeProjectDir, codexLimitForCwd, codexLimitFromRollout, rateLimitForCwd, rateLimitFromTranscript, resetTimeFrom } from '../src/context.ts'
import type { RunResult } from '../src/exec.ts'
import { bootstrapProject, markPlanned, projectView, startTicket } from '../src/factory.ts'
import { startProject } from '../src/projectrun.ts'
import { Orca } from '../src/orca.ts'
import { adversaryPrompt, chooseAdversary, codexBin, copilotGate, copilotReviewed, listThreads, prRef, requestCopilot, resolveThread, runAdversary } from '../src/review.ts'
import { api, ViewCache } from '../src/server.ts'
import { isPaused, memoTerminals, readyQueue, setSettings, settings, startSupervisorPane, supervise, superviseTick, throttle, type SupervisorStatus } from '../src/supervisor.ts'
import { makeDeps, tmp, type Call } from './fake.ts'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const fail = (stderr = 'nope'): RunResult => ({ code: 1, stdout: '', stderr })
/** Route commands the fake world does not model (gh api, git diff, claude -p, codex). */
const route = (d: ReturnType<typeof makeDeps>, fn: (c: Call) => RunResult | null) => (d.world.fail = fn)

/** Project p1 (planned) with SRI-1 <- SRI-2, SRI-3 independent. */
function seeded(clock?: () => number) {
  const d = makeDeps(clock ? { now: clock } : {})
  d.world.wtRoot = tmp('sf-wt-')
  const w = d.world
  w.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  w.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' }, description: 'Build the scaffold' })
  w.addIssue('SRI-2', 'API', { project: { id: 'p1' }, blockedBy: ['SRI-1'] })
  w.addIssue('SRI-3', 'Docs', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  return d
}

const noRate = () => null

test('config: supervisor and review validation', () => {
  const c = defaultConfig('/h')
  c.supervisor.maxAgents = 0
  ;(c.review as { adversary: string }).adversary = 'gpt'
  assert.throws(() => validateConfig(c), /maxAgents must be a positive integer.*review.adversary/)
})

test('usage, codex sign-in and rate-limit parsing', () => {
  const d = makeDeps()
  assert.deepEqual(d.orca.usage(), { sessionPct: 10, sessionResetsAt: 9_000_000, weeklyPct: 5, weeklyResetsAt: 99_000_000 })
  d.world.account = { rateLimits: { claude: { session: null } } }
  assert.deepEqual(d.orca.usage(), { sessionPct: null, sessionResetsAt: null, weeklyPct: null, weeklyResetsAt: null })
  d.world.account = { rateLimits: { claude: { session: {}, weekly: {} } } }
  assert.equal(d.orca.usage()!.sessionPct, null)
  d.world.account = {}
  assert.equal(d.orca.usage(), null)
  assert.equal(d.orca.codexSignedIn(), false)
  d.world.account = { codex: { accounts: [{ id: 'a' }] } }
  assert.equal(d.orca.codexSignedIn(), true)
  d.world.account = { codex: { systemDefault: { hasAuth: true } } }
  assert.equal(d.orca.codexSignedIn(), true)
  const broken = new Orca(d.cfg, () => fail())
  assert.equal(broken.usage(), null)
  assert.equal(broken.codexSignedIn(), false)
  // Codex's managed sign-in home: the pane's env first, then Orca's active (or first) account
  assert.equal(d.orca.codexHome({ CODEX_HOME: '/c' }), '/c')
  assert.equal(d.orca.codexHome({ ORCA_CODEX_HOME: '/o' }), '/o')
  d.world.account = { codex: { accounts: [{ id: 'a' }, { id: 'b' }], activeAccountId: 'b' } }
  assert.equal(d.orca.codexHome({}, '/app'), '/app/codex-accounts/b/home')
  d.world.account = { codex: { accounts: [{ id: 'a' }], activeAccountId: null } }
  assert.equal(d.orca.codexHome({}, '/app'), '/app/codex-accounts/a/home')
  assert.match(d.orca.codexHome({}) ?? '', /orca\/codex-accounts\/a\/home$/)
  d.world.account = { codex: { accounts: [] } }
  assert.equal(d.orca.codexHome({}), null)
  d.world.account = {}
  assert.equal(d.orca.codexHome({}), null)
  assert.equal(broken.codexHome({}), null)

  const row = (o: object) => JSON.stringify(o)
  const limit = row({ type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', apiErrorStatus: 429, timestamp: '2026-12-07T01:00:00Z', message: { content: [{ text: "You've hit your session limit · resets 12:20am (America/New_York)" }] } })
  assert.deepEqual(rateLimitFromTranscript([row({ type: 'user' }), limit, 'junk', ''].join('\n')), { at: Date.parse('2026-12-07T01:00:00Z'), text: "You've hit your session limit · resets 12:20am (America/New_York)" })
  assert.equal(rateLimitFromTranscript([limit, row({ type: 'assistant', message: {} })].join('\n')), null, 'recovered')
  assert.equal(rateLimitFromTranscript(row({ type: 'assistant', isApiErrorMessage: true, error: 'overloaded', apiErrorStatus: 529 })), null)
  assert.deepEqual(rateLimitFromTranscript(row({ type: 'assistant', isApiErrorMessage: true, apiErrorStatus: 429 })), { at: 0, text: 'rate limited' })
  assert.equal(rateLimitFromTranscript(''), null)
  const home = tmp()
  assert.equal(rateLimitForCwd('/w', home), null)
  mkdirSync(claudeProjectDir('/w', home), { recursive: true })
  writeFileSync(join(claudeProjectDir('/w', home), 's.jsonl'), limit)
  assert.ok(rateLimitForCwd('/w', home))

  const base = new Date(2026, 11, 6, 22, 0, 0).getTime()
  assert.equal(new Date(resetTimeFrom('resets 12:20am', base)!).getHours(), 0)
  assert.equal(resetTimeFrom('resets 12:20am', base)! - base, 2 * 3600_000 + 20 * 60_000)
  assert.equal(resetTimeFrom('resets 11pm', base)! - base, 3600_000)
  assert.equal(resetTimeFrom('resets 9PM', base)! - base, 23 * 3600_000, 'past time rolls to tomorrow')
  assert.equal(resetTimeFrom('no time here', base), null)
})

test('supervisor settings, throttle and pause visibility', () => {
  const d = seeded()
  setSettings(d, { autoStart: false })
  assert.deepEqual(superviseTick(d, { now: () => 1, readRateLimit: noRate }).status.queue, [], 'no queue built when nothing can start')
  d.store.putDoc('supervisor-settings', {})
  assert.deepEqual(settings(d), { maxAgents: 3, autoStart: true })
  assert.deepEqual(setSettings(d, { maxAgents: 5 }), { maxAgents: 5, autoStart: true })
  assert.deepEqual(setSettings(d, { autoStart: false }), { maxAgents: 5, autoStart: false })
  assert.throws(() => setSettings(d, { maxAgents: 0 }), /1..32/)
  assert.throws(() => setSettings(d, { maxAgents: 2.5 }), /1..32/)

  const u = (s: number | null, w: number | null) => ({ sessionPct: s, sessionResetsAt: 10, weeklyPct: w, weeklyResetsAt: 20 })
  assert.equal(throttle(null, null, 0, d.cfg), null)
  assert.equal(throttle(u(50, 50), null, 0, d.cfg), null)
  assert.equal(throttle(u(94, 94), null, 0, d.cfg), null)
  assert.deepEqual(throttle(u(96, 10), null, 0, d.cfg), { reason: 'session usage 96% ≥ 95%', until: 10 })
  assert.deepEqual(throttle(u(10, 95), null, 0, d.cfg), { reason: 'weekly usage 95% ≥ 95%', until: 20 })
  assert.deepEqual(throttle(u(10, 10), 500, 100, d.cfg), { reason: 'rate limit hit; cooling down', until: 500 })
  assert.equal(throttle(u(null, null), 50, 100, d.cfg), null, 'expired cooldown')

  assert.equal(isPaused(d, 0), false)
  const doc = (o: Partial<SupervisorStatus>) => d.store.putDoc('supervisor', { beat: 1000, paused: true, pauseUntil: null, ...o })
  doc({})
  assert.equal(isPaused(d, 2000), true)
  assert.equal(isPaused(d, 1000 + 10 * d.cfg.supervisor.tickMs + 1), false, 'stale supervisor does not pause')
  doc({ pauseUntil: 5000 })
  assert.equal(isPaused(d, 4000), true)
  assert.equal(isPaused(d, 6000), false)
  doc({ paused: false })
  assert.equal(isPaused(d, 2000), false)
})

test('supervisor schedules ready tickets one at a time under the cap, spaced out', () => {
  const d = seeded()
  let now = 1_000_000
  const tick = () => superviseTick(d, { now: () => now, readRateLimit: noRate })
  let r = tick()
  assert.deepEqual(r.events.map((e) => [e.kind, e.ticket]), [['started', 'SRI-1']])
  assert.equal(r.status.active, 1)
  assert.deepEqual(r.status.queue, ['SRI-3'])
  assert.equal(r.status.agents[0].id, 'SRI-1')
  assert.equal(r.status.agents[0].model, 'claude-opus-5-5')
  now += 10_000
  r = tick()
  assert.deepEqual(r.events, [], 'start gap not elapsed')
  assert.deepEqual(r.status.queue, ['SRI-3'], 'queue kept from the last build without re-reading Linear')
  now += d.cfg.supervisor.minStartGapMs
  r = tick()
  assert.deepEqual(r.events.map((e) => e.ticket), ['SRI-3'])
  // SRI-2 starts once its own dependency is done, even with SRI-3 still running
  setSettings(d, { maxAgents: 2 })
  d.world.issues['SRI-1'].state = { name: 'Done', type: 'completed' }
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'done' }))
  now += d.cfg.supervisor.minStartGapMs
  r = tick()
  assert.deepEqual(r.events.map((e) => e.ticket), ['SRI-2'])
  d.store.updateTicket('SRI-3', (t) => ({ ...t, status: 'done' }))
  const log = d.store.getProject('p1')!.run!.log.map((e) => e.message)
  assert.deepEqual(log.filter((m) => m.startsWith('stage')), ['stage 1 of 2: SRI-1, SRI-3'])
  now += d.cfg.supervisor.minStartGapMs
  assert.deepEqual(tick().status.queue, [])
  // all done: the run finishes by itself
  d.store.updateTicket('SRI-2', (t) => ({ ...t, status: 'done' }))
  now += d.cfg.supervisor.minStartGapMs
  tick()
  const run = d.store.getProject('p1')!.run!
  assert.equal(run.state, 'done')
  assert.match(run.log.at(-2)!.message, /^run 1 finished: all 3 tickets done$/)
  // ...and the whole project's final QA agent opens in its repo
  assert.equal(run.log.at(-1)!.message, 'final QA started')
  assert.equal(run.qa!.state, 'running')
  assert.match(d.world.terminals[run.qa!.terminal!].command, /'\/sf-project-qa p1'$/)
  // a supervisor started by another process keeps its own startedAt
  assert.equal(tick().status.startedAt, r.status.startedAt)
  d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor'), pid: -1 })
  assert.equal(tick().status.startedAt, now)
})

test('supervisor pauses on usage and rate limits, and holds conductors', () => {
  const d = seeded()
  let now = 1_000_000
  d.world.account = { rateLimits: { claude: { session: { usedPercent: 96, resetsAt: now + 60_000 } } } }
  let r = superviseTick(d, { now: () => now, readRateLimit: noRate })
  assert.deepEqual(r.events.map((e) => e.kind), ['paused'])
  assert.equal(r.status.paused, true)
  assert.equal(r.status.active, 0, 'no starts while paused')
  assert.equal(isPaused(d, now), true)

  // a conductor ready to open its next stage waits while paused
  d.world.account = {}
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'plan', stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }))
  d.world.agents.push({ state: 'done', worktreeId: `repo-1::${d.world.wtRoot}/sri-1`, terminalHandle: rec.agentTerminal!, sessionId: 's' })
  assert.deepEqual(conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} }).actions, [])
  assert.equal(d.store.getTicket('SRI-1')!.stage, 'plan')
  const clogs: string[] = []
  conduct(d, 'SRI-1', { log: (l) => clogs.push(l), sleep: () => {}, maxTicks: 2, readTokens: () => null, readBackground: () => [], pidAlive: () => false })
  assert.deepEqual(clogs, ['SRI-1: next stage waiting — supervisor paused for usage limits'])
  clogs.length = 0
  let flip = 0
  conduct(d, 'SRI-1', { log: (l) => clogs.push(l), sleep: () => { if (++flip === 1) d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor')!, paused: false }) }, maxTicks: 2, readTokens: () => null, readBackground: () => [], pidAlive: () => false })
  assert.equal(clogs[0], 'SRI-1: next stage waiting — supervisor paused for usage limits')
  assert.ok(clogs.includes('SRI-1: supervisor resumed; continuing'))
  d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor')!, paused: true })
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'plan', stageDoneThisTurn: true, stages: { plan: { status: 'done' } } }))

  now += 1000
  r = superviseTick(d, { now: () => now, readRateLimit: noRate })
  assert.ok(r.events.some((e) => e.kind === 'unpaused'))
  assert.equal(d.store.getTicket('SRI-1')!.conductorBeat !== undefined, true)

  // an agent parked on a rate-limit error pauses everything until its reset, then is resumed
  const limitAt = now
  r = superviseTick(d, { now: () => now, readRateLimit: () => ({ at: limitAt, text: 'You have hit your limit' }) })
  assert.ok(r.events.some((e) => e.kind === 'rate-limited'))
  assert.equal(r.status.pauseUntil, limitAt + d.cfg.supervisor.rateLimitCooldownMs)
  assert.ok(r.events.some((e) => e.kind === 'paused'))
  r = superviseTick(d, { now: () => now + 1000, readRateLimit: () => ({ at: limitAt, text: 'You have hit your limit' }) })
  assert.ok(!r.events.some((e) => e.kind === 'rate-limited'), 'reported once')
  assert.equal(r.status.paused, true, 'cooldown persists across ticks')
  now = limitAt + d.cfg.supervisor.rateLimitCooldownMs + 1
  r = superviseTick(d, { now: () => now, readRateLimit: () => ({ at: limitAt, text: 'You have hit your limit' }) })
  assert.ok(r.events.some((e) => e.kind === 'resumed'))
  assert.equal(d.world.sentTo(rec.agentTerminal!).at(-1), '/sf-stage SRI-1 plan')
  // no stage yet: nothing to resume
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: null }))
  r = superviseTick(d, { now: () => now + 5, readRateLimit: () => ({ at: limitAt, text: 'x' }) })
  assert.ok(!r.events.some((e) => e.kind === 'resumed'))
})

test('supervisor repairs: dead agents, ended or stalled conductors, failed stages, errors', () => {
  let now = 5_000_000
  const d = seeded(() => now)
  setSettings(d, { autoStart: false })
  const rec = startTicket(d, 'SRI-1')
  const tick = () => superviseTick(d, { now: () => now, readRateLimit: noRate })
  d.store.updateTicket('SRI-1', (t) => ({ ...t, conductorBeat: now }))
  d.world.terminals[rec.conductorTerminal!].screen = '[00:01] SRI-1: → /sf-stage SRI-1 plan'
  assert.deepEqual(tick().events, [], 'healthy')

  // conductor process ended, pane still open: re-run it there
  d.world.terminals[rec.conductorTerminal!].screen = 'conductor for SRI-1 exited: running\nuser@mac sri-1 %'
  let r = tick()
  assert.equal(r.events[0].kind, 'restarted-conductor')
  assert.match(d.world.sentTo(rec.conductorTerminal!).at(-1)!, /sf\.ts' conduct SRI-1$/)
  // conductor pane gone: split a new one
  d.world.terminals[rec.conductorTerminal!].alive = false
  d.world.terminals[rec.conductorTerminal!].screen = ''
  r = tick()
  assert.match(r.events[0].message, /had exited/)
  const newCond = d.store.getTicket('SRI-1')!.conductorTerminal!
  assert.notEqual(newCond, rec.conductorTerminal)
  // conductor stalled (no beat for too long) even though the pane looks busy
  d.world.terminals[newCond].screen = 'still waiting'
  d.store.updateTicket('SRI-1', (t) => ({ ...t, conductorBeat: now - d.cfg.supervisor.conductorStaleMs - 1 }))
  assert.match(tick().events[0].message, /stalled/)
  // no conductor recorded at all
  d.store.updateTicket('SRI-1', (t) => ({ ...t, conductorTerminal: undefined, conductorBeat: now }))
  assert.equal(tick().events[0].kind, 'restarted-conductor')

  // failed stage: retried with the failure note, then given up on
  d.world.terminals[d.store.getTicket('SRI-1')!.conductorTerminal!].screen = 'running'
  d.store.updateTicket('SRI-1', (t) => ({ ...t, conductorBeat: now, stage: 'implement', status: 'failed', stages: { implement: { status: 'failed', note: 'tests red' } } }))
  r = tick()
  assert.equal(r.events[0].kind, 'retry')
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /^\/sf-stage SRI-1 implement \(retry 1\/2; it failed with: tests red/)
  let t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.status, t.stages.implement!.status, t.retries!.implement], ['running', 'running', 1])
  assert.equal(r.status.agents[0].retries, 1)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'failed', stages: { implement: { status: 'failed' } } }))
  r = tick()
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /retry 2\/2; it failed with: no note/)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'failed', stages: { implement: { status: 'failed' } } }))
  d.cfg.supervisor.retryUntilFixed = false
  r = tick()
  assert.equal(r.events[0].kind, 'gave-up')
  assert.deepEqual(tick().events, [], 'gives up once')
  t = d.store.getTicket('SRI-1')!
  assert.equal(t.status, 'failed')

  // retryUntilFixed: after every agent has tried, wait the cooldown, then start a new cycle
  d.cfg.supervisor.retryUntilFixed = true
  d.store.updateTicket('SRI-1', (x) => ({ ...x, retries: { implement: 2 } }))
  r = tick()
  assert.match(r.events[0].message, /failed on every agent; trying again/)
  assert.deepEqual(tick().events, [], 'waits out the cooldown')
  d.store.updateTicket('SRI-1', (x) => ({ ...x, retryAfter: now - 1 }))
  r = tick()
  assert.match(r.events[0].message, /new retry cycle/)
  assert.equal(d.store.getTicket('SRI-1')!.retries!.implement, 0)
  r = tick()
  assert.equal(r.events[0].kind, 'retry', 'retries again after the cycle restarts')

  // agent pane gone: restarted (conversation continues)
  d.world.terminals[rec.agentTerminal!].alive = false
  r = tick()
  assert.equal(r.events[0].kind, 'restarted-agent')
  assert.notEqual(d.store.getTicket('SRI-1')!.agentTerminal, rec.agentTerminal)

  // a repair that throws is reported, not fatal
  d.world.terminals[d.store.getTicket('SRI-1')!.agentTerminal!].alive = false
  d.world.issues['SRI-1'].project = null
  d.store.updateTicket('SRI-1', (x) => ({ ...x, projectId: '' }))
  r = tick()
  assert.equal(r.events[0].kind, 'error')
  assert.equal(r.status.events.length > 5, true)
})

test('supervisor: start failures and unlistable projects are reported, loop and pane', () => {
  const d = seeded()
  d.store.putProject({ id: 'p2', name: 'Broken', slug: 'b', phase: 'planned', createdAt: 9, run: { state: 'running', runs: 1, log: [] } })
  d.world.fail = (c) => (c.args.includes('list-issues') && c.args.includes('p2') ? fail('linear down') : null)
  assert.deepEqual(readyQueue(d).map((q) => q.id), ['SRI-1', 'SRI-3'])
  // only running projects are read: a finished run is not, one with open work is
  d.store.putProject({ id: 'local-done', name: 'Old', slug: 'o', phase: 'planned', createdAt: 1e12, run: { state: 'done', runs: 1, log: [] } })
  d.store.upsertTicket('SRI-40', () => ({ identifier: 'SRI-40', projectId: 'local-done', title: 'x', stages: {}, status: 'done' }))
  d.world.addIssue('SRI-41', 'Local open')
  d.store.putProject({ id: 'local-open', name: 'Open', slug: 'p', phase: 'planned', createdAt: 1e12 + 1, run: { state: 'running', runs: 1, log: [] } })
  d.store.upsertTicket('SRI-41', () => ({ identifier: 'SRI-41', projectId: 'local-open', title: 'Local open', stages: {}, status: 'ready', retries: { plan: 1 } }))
  const calls = d.world.calls.length
  assert.deepEqual(readyQueue(d).map((q) => q.id), ['SRI-1', 'SRI-3', 'SRI-41'])
  assert.ok(!d.world.calls.slice(calls).some((c) => c.args.includes('SRI-40')))
  assert.equal(projectView(d, 'local-open').tickets[0].retries, 1)
  // queue carried over while no start is possible keeps known projects
  setSettings(d, { autoStart: false })
  d.store.putDoc('supervisor', { beat: 0, queue: ['SRI-41', 'SRI-77'], events: [] })
  assert.deepEqual(superviseTick(d, { now: () => 2, readRateLimit: noRate }).status.queue, ['SRI-41', 'SRI-77'])
  d.store.putDoc('supervisor-settings', {})
  d.store.putDoc('supervisor', { beat: 0, queue: [], events: [] })
  d.world.fail = (c) => (c.args[0] === 'worktree' && c.args[1] === 'create' ? fail('disk full') : null)
  const r = superviseTick(d, { now: () => 1, readRateLimit: noRate })
  assert.equal(r.events[0].kind, 'error')
  d.world.fail = null
  const logs: string[] = []
  let slept = 0
  supervise(d, { log: (l) => logs.push(l), sleep: () => slept++, maxTicks: 2, now: () => 10_000_000, readRateLimit: noRate })
  assert.equal(slept, 2)
  assert.ok(logs.some((l) => l.startsWith('started')))
  assert.ok(logs.some((l) => /^agents 1\/3 · queue 2$/.test(l)), logs.join(" / "))
  d.world.account = { rateLimits: { claude: { weekly: { usedPercent: 99 } } } }
  supervise(d, { log: (l) => logs.push(l), sleep: () => {}, maxTicks: 1, now: () => 10_000_001, readRateLimit: noRate })
  assert.ok(logs.at(-1)!.includes('PAUSED: weekly usage 99%'))
  const h = startSupervisorPane(d)
  assert.match(d.world.terminals[h].command, /^while true; do .*sf\.ts' supervise; .*sleep 5; done$/)
  assert.equal(d.world.terminals[h].title, 'Factory supervisor')
  assert.equal(projectView(d, 'p1').tickets.find((t) => t.id === 'SRI-1')!.model, 'claude-opus-5-5')
})

// ---------- reviews ----------

test('review: PR refs, adversary choice, codex binary, prompt', () => {
  assert.deepEqual(prRef('https://github.com/o/r/pull/12'), { repo: 'o/r', number: 12 })
  assert.throws(() => prRef(null), /no pull request recorded \(none\)/)
  assert.throws(() => prRef('https://x/y'), /no pull request/)
  const cfg = defaultConfig('/h')
  assert.deepEqual(chooseAdversary(cfg, 'claude-sonnet-5-5', true), { agent: 'codex', model: null })
  assert.deepEqual(chooseAdversary(cfg, 'claude-opus-5-5', false), { agent: 'claude', model: 'claude-fable-5-2' })
  assert.deepEqual(chooseAdversary(cfg, null, false), { agent: 'claude', model: 'claude-opus-5-5' })
  assert.deepEqual(chooseAdversary({ ...cfg, review: { ...cfg.review, adversary: 'codex' } }, 'x', false), { agent: 'codex', model: null })
  assert.deepEqual(chooseAdversary({ ...cfg, review: { ...cfg.review, adversary: 'claude' } }, 'claude-opus-5-5', true).agent, 'claude')
  assert.throws(() => chooseAdversary({ ...cfg, review: { ...cfg.review, adversaryModels: ['m'] } }, 'm', false), /no model different/)
  const root = tmp()
  assert.equal(codexBin(join(root, 'missing')), 'codex')
  assert.equal(codexBin(root), 'codex')
  for (const v of ['0.9.0', '0.174.0', '0.20.1']) mkdirSync(join(root, v))
  assert.equal(codexBin(root), join(root, '0.174.0', 'bin', 'codex'))
  assert.ok(codexBin().endsWith('codex'))
  const p = adversaryPrompt({ identifier: 'X-1', title: 'T', description: null }, 'x'.repeat(150_001))
  assert.match(p, /adversarial code reviewer[\s\S]*\(no description\)[\s\S]*diff truncated/)
  assert.ok(!adversaryPrompt({ identifier: 'X-1', title: 'T', description: 'D' }, 'small').includes('truncated'))
})

function withPr() {
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, prUrl: 'https://github.com/octo/demo/pull/7', stages: { implement: { status: 'done', model: 'claude-sonnet-5-5' } } }))
  return { d, rec }
}

test('review: adversarial run with another Claude model, and with Codex', () => {
  const { d, rec } = withPr()
  const cwd = rec.worktreePath!
  mkdirSync(cwd, { recursive: true })
  const prompts: string[] = []
  route(d, (c) => {
    if (c.cmd === 'git' && c.args[0] === 'diff') return ok('diff --git a/x b/x\n+bug')
    if (c.cmd === 'claude') return prompts.push(c.opts!.input!), ok('- [high] x:1 — bug — fix\nVERDICT: CHANGES')
    if (c.cmd === 'gh' && c.args[0] === 'pr' && c.args[1] === 'comment') return prompts.push(c.opts!.input!), ok()
    return null
  })
  const r = runAdversary(d, 'SRI-1')
  assert.deepEqual(r.adversary, { agent: 'claude', model: 'claude-opus-5-5' })
  assert.equal(r.verdict, 'CHANGES')
  assert.match(readFileSync(r.file, 'utf8'), /VERDICT: CHANGES/)
  assert.match(prompts[0], /Build the scaffold[\s\S]*\+bug/)
  assert.match(prompts[1], /^### Adversarial review by claude-opus-5-5: CHANGES/)
  const claudeCall = d.world.calls.find((c) => c.cmd === 'claude')!
  assert.deepEqual(claudeCall.args.slice(0, 5), ['-p', '--model', 'claude-opus-5-5', '--permission-mode', 'plan'])

  // codex signed in: it reviews instead, writing its last message to the file
  d.world.account = { codex: { systemDefault: { hasAuth: true } } }
  route(d, (c) => {
    if (c.cmd === 'git' && c.args[0] === 'diff') return ok('d')
    if (c.cmd.endsWith('codex')) return writeFileSync(c.args[c.args.indexOf('-o') + 1], 'looks right\nVERDICT: PASS'), ok()
    if (c.cmd === 'gh') return prompts.push(c.opts!.input!), ok()
    return null
  })
  const r2 = runAdversary(d, 'SRI-1')
  assert.deepEqual([r2.adversary.agent, r2.verdict], ['codex', 'PASS'])
  assert.match(prompts.at(-1)!, /^### Adversarial review by Codex \(OpenAI\): PASS/)
  // codex produced no output file
  route(d, (c) => (c.cmd === 'git' && c.args[0] === 'diff' ? ok('d') : c.cmd.endsWith('codex') || c.cmd === 'gh' ? ok() : null))
  writeFileSync(r2.file, '')
  assert.equal(runAdversary(d, 'SRI-1').findings, '')
  assert.throws(() => runAdversary(d, 'SRI-404'), /unknown ticket/)
})

test('review: threads, resolve, copilot gate', () => {
  const { d } = withPr()
  const pr = { repo: 'octo/demo', number: 7 }
  const gql = (nodes: unknown[]) => ok(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } }))
  route(d, (c) =>
    c.cmd === 'gh' && c.args[1] === 'graphql'
      ? gql([
          { id: 'T1', isResolved: false, isOutdated: false, path: 'a.ts', line: 3, comments: { nodes: [{ author: { login: 'copilot-pull-request-reviewer' }, body: 'Null check?\nmore', url: 'u1' }] } },
          { id: 'T2', isResolved: true, isOutdated: false, path: 'b.ts', line: 1, comments: { nodes: [] } },
          { id: 'T3', isResolved: false, isOutdated: true, path: null, line: null, comments: { nodes: [{ author: null, body: 'old', url: 'u3' }] } },
          { id: 'T4', isResolved: false, isOutdated: false, path: null, line: null, comments: { nodes: [] } }
        ])
      : null
  )
  const threads = listThreads(d.run, pr)
  assert.deepEqual(threads.map((t) => [t.id, t.author, t.path, t.line, t.outdated]), [
    ['T1', 'copilot-pull-request-reviewer', 'a.ts', 3, false],
    ['T3', 'unknown', null, null, true],
    ['T4', 'unknown', null, null, false]
  ])
  const q = d.world.calls.at(-1)!.args
  assert.ok(q.includes('owner=octo') && q.includes('name=demo') && q.includes('number=7'))

  route(d, (c) => (c.cmd === 'gh' ? ok('{}') : null))
  resolveThread(d.run, 'T1', 'Added the null check')
  const muts = d.world.calls.slice(-2).map((c) => c.args.join(' '))
  assert.match(muts[0], /addPullRequestReviewThreadReply[\s\S]*id=T1[\s\S]*body=Added the null check/)
  assert.match(muts[1], /resolveReviewThread[\s\S]*id=T1/)
  const n = d.world.calls.length
  resolveThread(d.run, 'T9')
  assert.equal(d.world.calls.length, n + 1, 'no reply without text')

  // copilot
  let reviews: unknown[] = []
  let requestable = true
  let recorded: unknown = [{ login: 'Copilot' }]
  let viewFails = false
  route(d, (c) => {
    if (c.cmd !== 'gh') return null
    if (c.args[1] === 'edit') return requestable ? ok() : fail('not available')
    if (c.args[1] === 'view' && c.args.includes('reviewRequests')) return viewFails ? fail() : ok(JSON.stringify(recorded === undefined ? {} : { reviewRequests: recorded }))
    if (c.args[1] === 'view') return ok(JSON.stringify({ reviews }))
    return null
  })
  assert.equal(requestCopilot(d.run, pr), true)
  assert.ok(d.world.calls.at(-2)!.args.includes('@copilot'))
  // accepted but never recorded (Copilot review not enabled): unavailable at once, no 10-minute wait
  recorded = [{ login: 'octocat' }, { name: 'team' }, {}]
  assert.equal(requestCopilot(d.run, pr), false)
  let waited = 0
  assert.equal(copilotGate(d, 'SRI-1', () => waited++), 'unavailable')
  assert.equal(waited, 0)
  recorded = undefined
  assert.equal(requestCopilot(d.run, pr), false)
  recorded = [{ name: 'Copilot' }]
  assert.equal(requestCopilot(d.run, pr), true)
  viewFails = true
  assert.equal(requestCopilot(d.run, pr), false)
  viewFails = false
  recorded = [{ login: 'Copilot' }]
  assert.equal(copilotReviewed(d.run, pr), false)
  reviews = [{ author: null }, { author: { login: 'Copilot' } }]
  assert.equal(copilotReviewed(d.run, pr), true)
  assert.equal(copilotGate(d, 'SRI-1', () => {}), 'reviewed')
  reviews = []
  let sleeps = 0
  assert.equal(copilotGate(d, 'SRI-1', () => sleeps++), 'timeout')
  assert.equal(sleeps, d.cfg.review.copilotWaitMs / 15_000)
  assert.equal(copilotGate(d, 'SRI-1', () => (reviews = [{ author: { login: 'copilot' } }])), 'reviewed')
  reviews = []
  requestable = false
  assert.equal(copilotGate(d, 'SRI-1', () => {}), 'unavailable')
  route(d, (c) => (c.cmd === 'gh' ? fail() : null))
  assert.equal(copilotReviewed(d.run, pr), false)
  d.cfg.review.copilot = false
  assert.equal(copilotGate(d, 'SRI-1', () => {}), 'disabled')
})

// ---------- combo ----------

test('combo: prepare merges open features onto main, reports conflicts and tests', () => {
  const d = seeded()
  assert.throws(() => prepareCombo(d, 'nope', [], 's'), /not bootstrapped/)
  assert.throws(() => prepareCombo(d, 'p1', [], 's'), /no tickets with pull requests/)
  const mk = (id: string, pr: number | null) => d.store.upsertTicket(id, () => ({ identifier: id, projectId: 'p1', title: `T ${id}`, stages: {}, status: 'running', prUrl: pr ? `https://github.com/octo/demo/pull/${pr}` : null }))
  mk('SRI-1', 1)
  mk('SRI-2', 2)
  mk('SRI-3', 3)
  mk('SRI-9', null)
  d.store.upsertTicket('SRI-8', () => ({ identifier: 'SRI-8', projectId: 'p1', title: 'closed', stages: {}, status: 'closed', prUrl: 'https://github.com/octo/demo/pull/8' }))
  assert.deepEqual(comboTickets(d, 'p1', []), ['SRI-1', 'SRI-2', 'SRI-3'])
  assert.deepEqual(comboTickets(d, 'p1', ['SRI-3']), ['SRI-3'])
  const prs: Record<string, object> = { '1': { headRefName: 'sf/sri-1-a', state: 'OPEN' }, '2': { headRefName: 'sf/sri-2-b', state: 'OPEN' }, '3': { headRefName: 'sf/sri-3-c', state: 'MERGED' } }
  route(d, (c) => {
    if (c.cmd === 'gh' && c.args[1] === 'view') return ok(JSON.stringify(prs[c.args[2]]))
    if (c.cmd !== 'git') return null
    const a = c.args.join(' ')
    if (a.startsWith('diff --name-only origin/main...origin/sf/sri-1')) return ok('src/a.ts\ntest/a.test.ts\n')
    if (a.startsWith('diff --name-only origin/main...origin/sf/sri-2')) return ok('src/a.ts\n')
    if (a.startsWith('diff --stat')) return ok(' src/a.ts | 3 +\n 1 file changed, 3 insertions(+)\n')
    if (a === 'merge --no-ff --no-edit origin/sf/sri-2-b') return fail('CONFLICT')
    if (a === 'diff --name-only --diff-filter=U') return ok('src/a.ts\n')
    return null
  })
  const m = prepareCombo(d, 'p1', ['SRI-1', 'SRI-2', 'SRI-3', 'SRI-9'], '20261207')
  assert.equal(m.branch, 'sf/combo-20261207')
  assert.deepEqual(m.features.map((f) => [f.ticket, f.merged, f.conflicts]), [
    ['SRI-1', 'merged', []],
    ['SRI-2', 'conflict', ['src/a.ts']],
    ['SRI-3', 'already-on-main', []],
    ['SRI-9', 'skipped', []]
  ])
  assert.deepEqual(m.features[0].tests, ['test/a.test.ts'])
  assert.equal(m.features[0].stat, '1 file changed, 3 insertions(+)')
  assert.ok(d.world.calls.some((c) => c.args.join(' ') === 'merge --abort'))
  const saved = JSON.parse(readFileSync(join(m.worktreePath, '.sf', 'combo', '20261207.json'), 'utf8')) as ComboManifest
  assert.equal(saved.features.length, 4)
  assert.equal(d.world.worktrees[m.worktreePath].linear, undefined)
  const table = comboSummary(m)
  assert.match(table, /\| SRI-2 \| T SRI-2 \| conflict \(src\/a\.ts\) \| 1 file changed/)
  assert.match(table, /\| SRI-9 \| T SRI-9 \| skipped \| no pull request \| - \|/)
  const h = launchComboAgent(d, m)
  assert.match(d.world.terminals[h].command, /claude --model claude-sonnet-5-5 .*'\/sf-combo-test .*20261207\.json'/)

  // a closed PR is listed but not merged
  prs['1'] = { headRefName: 'x', state: 'CLOSED' }
  assert.equal(prepareCombo(d, 'p1', ['SRI-1'], 's2').features[0].merged, 'skipped')

  for (const [p, yes] of [['test/x.ts', true], ['src/__tests__/a.js', true], ['a.spec.tsx', true], ['pkg/a_test.go', true], ['tests/test_a.py', true], ['src/a.ts', false], ['latest.md', false]] as const) assert.equal(TEST_FILE.test(p), yes, p)
})

test('combo: report is posted to every ticket in the combination', () => {
  const d = seeded()
  const m: ComboManifest = {
    id: 'c1',
    projectId: 'p1',
    worktreePath: '/tmp/combo',
    branch: 'sf/combo-c1',
    base: 'origin/main',
    createdAt: 0,
    features: [
      { ticket: 'SRI-1', title: 'A', pr: 'p', branch: 'b', state: 'OPEN', merged: 'merged', conflicts: [], files: [], tests: [], stat: '' },
      { ticket: 'SRI-2', title: 'B', pr: 'p', branch: 'b', state: 'OPEN', merged: 'conflict', conflicts: ['x.ts'], files: [], tests: [], stat: '' }
    ]
  }
  assert.deepEqual(postComboReport(d, m, { passed: 5, failed: 0, summary: 'fine', details: 'tbl', perTicket: { 'SRI-1': 'A works with B' } }), ['SRI-1', 'SRI-2'])
  const c1 = d.world.issues['SRI-1'].comments.at(-1)!
  assert.match(c1, /^## Combo test: ✅ PASS[\s\S]*Tested together with SRI-2 on `sf\/combo-c1`[\s\S]*This feature: merged\.[\s\S]*A works with B/)
  assert.match(d.world.issues['SRI-2'].comments.at(-1)!, /conflict; conflicts in x\.ts/)
  postComboReport(d, { ...m, features: [m.features[0]] }, { passed: 1, failed: 2, summary: 's', details: '' })
  assert.match(d.world.issues['SRI-1'].comments.at(-1)!, /❌ FAIL[\s\S]*Tested together with no other features/)
})

// ---------- CLI + API ----------

test('cli: supervisor, reviews, combo verbs and the review gate', async () => {
  const d = seeded()
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: {} }
  const dogs: [string, number][] = []
  const hooks = { listen: () => {}, spawn: () => 0, sleep: () => {}, watchdog: (f: string, ms: number) => void dogs.push([f, ms]) }
  const run = (...a: string[]) => runCli(a, d, io, hooks)
  const last = () => out.at(-1)!

  await run('supervisor', 'status')
  assert.equal(last(), 'supervisor has not run yet (sf supervisor start)')
  await run('supervisor', 'set', '--max-agents', '4', '--auto-start', 'off')
  assert.equal(last(), 'max agents 4, auto-start off')
  await run('supervisor', 'set', '--auto-start', 'on')
  await run('supervisor', 'set')
  assert.equal(last(), 'max agents 4, auto-start on')
  await run('supervisor', 'start')
  assert.match(last(), /^supervisor started in Orca terminal term_/)
  assert.match(d.world.terminals[last().split(' ').pop()!].command, /^while true; do .* supervise; echo "supervisor exited; restarting in 5s \(Ctrl-C to stop\)"; sleep 5; done$/)
  await run('supervise', '--ticks', '1')
  assert.ok(out.some((l) => /^supervisor: max 4 agents, tick 30s$/.test(l)))
  assert.deepEqual(dogs, [[join(d.store.root, 'supervisor.json'), 15 * 60_000]], 'watchdog armed on the status file')
  assert.ok(out.some((l) => /\] started +started SRI-1/.test(l)))
  await run('supervisor', 'status')
  assert.match(out.find((l) => l.startsWith('beat '))!, /agents 1\/4 · queue SRI-3$/)
  assert.ok(out.some((l) => /usage: session 10% · weekly 5%/.test(l)))
  assert.ok(out.some((l) => /^ {2}SRI-1 +running +- +claude-opus-5-5$/.test(l)))
  d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor')!, paused: true, pauseReason: 'session usage 90%', usage: { sessionPct: null, weeklyPct: null }, queue: [], agents: [{ id: 'SRI-1', status: 'running', stageLabel: 'Plan', model: null, retries: 2 }] })
  const n = out.length
  await run('supervisor', 'status')
  assert.match(out[n], /queue empty · PAUSED: session usage 90%/)
  assert.equal(out[n + 1], 'usage: session ?% · weekly ?%')
  assert.match(out[n + 2], /SRI-1 +running +Plan +- · 2 retries/)
  d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor')!, usage: null })
  await run('supervisor', 'status', '--json')
  assert.match(last(), /"pauseReason": "session usage 90%"/)
  await assert.rejects(run('supervisor', 'frob'), /unknown: sf supervisor frob/)
  await assert.rejects(run('supervisor'), /unknown: sf supervisor/)

  // reviews
  d.store.updateTicket('SRI-1', (t) => ({ ...t, prUrl: 'https://github.com/octo/demo/pull/7' }))
  let threads: unknown[] = [{ id: 'T1', isResolved: false, isOutdated: true, path: 'a.ts', line: 4, comments: { nodes: [{ author: { login: 'copilot' }, body: 'Fix this\nplease', url: 'u' }] } }, { id: 'T2', isResolved: false, isOutdated: false, path: null, line: null, comments: { nodes: [{ author: { login: 'me' }, body: 'general', url: 'u' }] } }]
  route(d, (c) => {
    if (c.cmd === 'gh' && c.args[1] === 'graphql') return c.args.some((a) => a.includes('reviewThreads')) ? ok(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } } })) : ok('{}')
    if (c.cmd === 'gh' && c.args[1] === 'view') return ok(JSON.stringify({ reviews: [{ author: { login: 'copilot' } }] }))
    if (c.cmd === 'git' && c.args[0] === 'diff') return ok('d')
    if (c.cmd === 'claude') return ok('VERDICT: PASS')
    if (c.cmd === 'gh') return ok()
    return null
  })
  await run('pr-threads', 'SRI-1')
  assert.ok(out.some((l) => l === 'T1  copilot  a.ts:4 (outdated)\n    Fix this'))
  assert.ok(out.some((l) => l === 'T2  me  \n    general'))
  await run('pr-threads', 'SRI-1', '--json')
  assert.match(last(), /"id": "T1"/)
  await assert.rejects(run('stage', 'SRI-1', 'pr_comments', 'done'), /2 unresolved PR review thread\(s\)/)
  await assert.rejects(run('stage', 'SRI-1', 'merge', 'done'), /unresolved/)
  await run('pr-resolve', 'SRI-1', 'T1', '--reply', 'fixed in abc')
  assert.equal(last(), 'resolved T1')
  await run('pr-resolve', 'SRI-1', 'T2')
  threads = []
  await run('pr-threads', 'SRI-1')
  assert.equal(last(), 'no unresolved review threads')
  await run('stage', 'SRI-1', 'pr_comments', 'done')
  assert.match(last(), /SRI-1 pr_comments done/)
  await run('stage', 'SRI-1', 'pr_comments', 'fail')
  await run('pr-copilot', 'SRI-1')
  assert.equal(last(), 'copilot review: reviewed')
  mkdirSync(d.store.getTicket('SRI-1')!.worktreePath!, { recursive: true })
  await run('adversary', 'SRI-1')
  assert.match(last(), /^claude-fable-5-2: PASS — findings in .*SRI-1\.md \(also on the PR\)$/)
  d.world.account = { codex: { accounts: [{}] } }
  route(d, (c) => (c.cmd === 'git' && c.args[0] === 'diff' ? ok('d') : c.cmd.endsWith('codex') || c.cmd === 'gh' ? ok() : null))
  await run('adversary', 'SRI-1')
  assert.match(last(), /^Codex: CHANGES/)

  // combo
  d.store.upsertTicket('SRI-3', () => ({ identifier: 'SRI-3', projectId: 'p1', title: 'Docs', stages: {}, status: 'running', prUrl: 'https://github.com/octo/demo/pull/3' }))
  route(d, (c) => (c.cmd === 'gh' && c.args[1] === 'view' ? ok(JSON.stringify({ headRefName: 'sf/x', state: 'OPEN' })) : null))
  await run('combo', 'p1', '--no-agent')
  assert.match(last(), /^manifest: .*\.sf\/combo\/\d{17}\.json$/)
  const manifest = last().replace('manifest: ', '')
  assert.match(out.at(-2)!, /^combo \d{17} on sf\/combo-\d{17} in .*\/combo-\d{17}\n\| Ticket/)
  await run('combo', 'p1', 'SRI-3')
  assert.match(last(), /^test agent started in Orca terminal term_/)
  const rep = join(tmp(), 'r.json')
  writeFileSync(rep, JSON.stringify({ passed: 3, failed: 0, summary: 'ok' }))
  assert.equal(await run('combo-report', manifest, rep), 0)
  assert.equal(last(), 'posted combo results to SRI-1, SRI-3')
  writeFileSync(rep, JSON.stringify({ passed: 1, failed: 1, summary: 'bad', details: 'x' }))
  assert.equal(await run('combo-report', manifest, rep), 2)
  writeFileSync(rep, JSON.stringify({ passed: '1' }))
  await assert.rejects(run('combo-report', manifest, rep), /report needs/)
  // pr-copilot with the default sleep is never reached in tests: reviewed immediately
  route(d, (c) => (c.cmd === 'gh' ? ok(JSON.stringify({ reviews: [{ author: { login: 'copilot' } }] })) : null))
  await runCli(['pr-copilot', 'SRI-1'], d, io, { listen: () => {}, spawn: () => 0 })
  assert.equal(last(), 'copilot review: reviewed')
})

test('api: supervisor status, start and live config', () => {
  const d = seeded()
  const c = new ViewCache(0)
  let r = api(d, c, 'GET', '/api/supervisor', {})
  assert.deepEqual(r.body, { running: false, status: null, settings: { maxAgents: 3, autoStart: true }, cycle: { current: 'claude', strategy: 'cycle', order: ['claude', 'cursor', 'codex'], switchAtPct: 95 }, limits: { sessionPausePct: 95, weeklyPausePct: 95 } })
  superviseTick(d, { now: () => d.store.now(), readRateLimit: noRate })
  r = api(d, c, 'GET', '/api/supervisor', {})
  assert.equal((r.body as { running: boolean }).running, true)
  d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor')!, beat: -1e12 })
  assert.equal((api(d, c, 'GET', '/api/supervisor', {}).body as { running: boolean }).running, false)
  assert.match(String((api(d, c, 'POST', '/api/supervisor/start', {}).body as { terminal: string }).terminal), /^term_/)
  assert.deepEqual(api(d, c, 'POST', '/api/supervisor/config', { maxAgents: '6', autoStart: false }).body, { maxAgents: 6, autoStart: false })
  assert.deepEqual(api(d, c, 'POST', '/api/supervisor/config', { autoStart: 'yes' }).body, { maxAgents: 6, autoStart: false })
  assert.throws(() => api(d, c, 'POST', '/api/supervisor/config', { maxAgents: 99 }), /1..32/)
  assert.equal(api(d, c, 'DELETE', '/api/supervisor', {}).status, 404)
  assert.equal(api(d, c, 'POST', '/api/supervisor/frob', {}).status, 404)
})

test('single conductor per ticket; legacy tickets; small fallbacks', () => {
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  assert.equal(pidAlive(process.pid), true)
  assert.equal(pidAlive(2 ** 30), false)
  d.store.updateTicket('SRI-1', (t) => ({ ...t, conductorPid: 4242 }))
  const logs: string[] = []
  assert.equal(conduct(d, 'SRI-1', { log: (l) => logs.push(l), pid: 1, pidAlive: () => true, maxTicks: 1 }), 'running')
  assert.equal(logs[0], 'SRI-1: another conductor (pid 4242) is already running; exiting')
  conduct(d, 'SRI-1', { log: () => {}, pid: 1, pidAlive: () => false, maxTicks: 0 })
  assert.equal(d.store.getTicket('SRI-1')!.conductorPid, 1, 'a dead conductor is replaced')
  conduct(d, 'SRI-1', { log: () => {}, maxTicks: 0 })
  assert.equal(d.store.getTicket('SRI-1')!.conductorPid, process.pid)

  // a ticket recorded before launch specs / worktree paths existed
  d.store.upsertTicket('SRI-3', () => ({ identifier: 'SRI-3', projectId: 'p1', title: 'Docs', stages: {}, status: 'running', agentTerminal: rec.agentTerminal, conductorTerminal: rec.conductorTerminal, worktreeSelector: rec.worktreeSelector, conductorBeat: 1, prUrl: 'https://github.com/octo/demo/pull/3' }))
  const r = superviseTick(d, { now: () => 2, readRateLimit: () => { throw new Error('should not read without a worktree') } })
  assert.deepEqual(r.status.agents.find((a) => a.id === 'SRI-3')!.model, null)
  supervise(d, { log: () => {}, maxTicks: 0 })
  const row = JSON.stringify({ type: 'user', message: {} })
  const limit = JSON.stringify({ type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', message: {} })
  assert.ok(rateLimitFromTranscript([limit, row].join('\n')))
  d.world.wtRoot = tmp()
  mkdirSync(join(d.world.wtRoot), { recursive: true })
  d.store.updateTicket('SRI-3', (t) => ({ ...t, worktreePath: d.world.wtRoot }))
  route(d, (c) => (c.cmd === 'git' && c.args[0] === 'diff' ? ok('d') : c.cmd === 'claude' ? ok('VERDICT: PASS') : c.cmd === 'gh' ? ok() : null))
  assert.equal(runAdversary(d, 'SRI-3').adversary.model, 'claude-opus-5-5', 'unknown author model: first reviewer model')
  route(d, (c) => (c.cmd === 'gh' && c.args[1] === 'view' ? ok(JSON.stringify({ headRefName: 'x', state: 'MERGED' })) : null))
  assert.equal(prepareCombo(d, 'p1', ['SRI-77'], 'g').features[0].title, 'SRI-77')
})

test('rate-limit reset is anchored to when the limit was hit, not to now', () => {
  const d = seeded()
  const hitAt = new Date(2026, 11, 6, 20, 1).getTime()
  const reset = new Date(2026, 11, 6, 22, 10).getTime()
  const hit = { at: hitAt, text: "You've hit your 5-hour limit · resets 10:10pm (America/New_York)" }
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', conductorBeat: reset + 60_000 }))
  d.world.terminals[rec.conductorTerminal!].screen = 'running'
  let r = superviseTick(d, { now: () => hitAt + 60_000, readRateLimit: () => hit })
  assert.equal(r.status.pauseUntil, reset)
  r = superviseTick(d, { now: () => reset + 60_000, readRateLimit: () => hit })
  assert.ok(r.events.some((e) => e.kind === 'resumed'), 'resumes after the reset instead of waiting for tomorrow')
  assert.equal(r.status.paused, false)
  // a hit without a timestamp falls back to the current time
  r = superviseTick(d, { now: () => hitAt, readRateLimit: () => ({ ...hit, at: 0 }) })
  assert.equal(r.status.pauseUntil, reset)
})

test('a conductor whose process is alive is not restarted; stale cooldowns are not carried over', () => {
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  d.world.terminals[rec.conductorTerminal!].screen = 'user@mac sri-1 %'
  d.store.updateTicket('SRI-1', (t) => ({ ...t, conductorBeat: 1000, conductorPid: 4242 }))
  let r = superviseTick(d, { now: () => 2000, readRateLimit: () => null, pidAlive: () => true })
  assert.ok(!r.events.some((e) => e.kind === 'restarted-conductor'))
  r = superviseTick(d, { now: () => 2000, readRateLimit: () => null, pidAlive: () => false })
  assert.ok(r.events.some((e) => e.kind === 'restarted-conductor'))
  // stalled for too long: restarted even if a pid is recorded
  d.store.updateTicket('SRI-1', (t) => ({ ...t, conductorBeat: 0, conductorPid: 4242 }))
  r = superviseTick(d, { now: () => d.cfg.supervisor.conductorStaleMs + 10, readRateLimit: () => null, pidAlive: () => true })
  assert.match(r.events.find((e) => e.kind === 'restarted-conductor')!.message, /stalled/)
  // a cooldown persisted by an earlier tick (e.g. a miscomputed one) is dropped once no agent is limited
  d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor')!, paused: true, pauseReason: 'rate limit hit; cooling down', pauseUntil: 9e15 })
  r = superviseTick(d, { now: () => 5000, readRateLimit: () => null, pidAlive: () => true })
  assert.equal(r.status.paused, false)
  assert.ok(r.events.some((e) => e.kind === 'unpaused'))
})

test('Codex usage limit mid-ticket: read from its session log, the ticket waits for the reset, then carries on', () => {
  const roll = (...rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n')
  const ev = (payload: object, timestamp = '2026-12-10T14:20:09Z') => ({ type: 'event_msg', timestamp, payload })
  const full = ev({ type: 'token_count', rate_limits: { primary: { used_percent: 99, resets_at: 2000 }, secondary: { used_percent: 23, resets_at: 9000 } } })
  const failed = ev({ type: 'task_complete', error: { message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' } })
  const other = ev({ type: 'token_count', rate_limits: { primary: null, secondary: null } })
  assert.deepEqual(codexLimitFromRollout(roll(full, other, failed) + '\njunk\n'), { at: Date.parse('2026-12-10T14:20:09Z'), text: 'You’ve hit your usage limit.', until: 2_000_000 })
  assert.deepEqual(codexLimitFromRollout(roll({ type: 'event_msg', payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } } })), { at: 0, text: 'usage limit', until: null })
  assert.equal(codexLimitFromRollout(roll(failed, ev({ type: 'task_started' }))), null, 'a newer turn')
  assert.equal(codexLimitFromRollout(roll(failed, ev({ type: 'task_complete' }))), null, 'a later turn succeeded')
  assert.equal(codexLimitFromRollout(roll({ type: 'session_meta', payload: {} })), null)

  const home = mkdtempSync(join(tmpdir(), 'codex-'))
  assert.equal(codexLimitForCwd('/w', home), null)
  mkdirSync(join(home, 'sessions', '2026'), { recursive: true })
  writeFileSync(join(home, 'sessions', '2026', 'a.jsonl'), roll({ type: 'session_meta', payload: { cwd: '/w' } }, failed))
  writeFileSync(join(home, 'sessions', '2026', 'b.jsonl'), roll({ type: 'session_meta', payload: { cwd: '/w', source: 'exec' } }))
  assert.equal(codexLimitForCwd('/w', home)?.text, 'You’ve hit your usage limit.')
  assert.equal(codexLimitForCwd('/elsewhere', home), null)
  assert.equal(codexLimitForCwd('/w', home, Date.now() + 30 * 86_400_000), null, 'old sessions are ignored')
  assert.equal(codexLimitFromRollout(roll({ type: 'event_msg' }, failed, { type: 'other' }))?.until, null)
  assert.equal(codexLimitFromRollout(roll({ type: 'event_msg', payload: { type: 'token_count', rate_limits: null } }, { type: 'event_msg', payload: { type: 'agent_message' } }, failed, { type: 'event_msg', payload: { type: 'agent_message' } }))?.until, null)

  const d = seeded()
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', status: 'running', conductorBeat: 1000, launch: { ...t.launch!, provider: 'codex' }, stages: { implement: { status: 'running' } } }))
  const hit = { at: 500, text: 'You’ve hit your usage limit.', until: 5000 }
  const tick = (now: number) => superviseTick(d, { now: () => now, readRateLimit: noRate, readCodexLimit: () => hit, providers: () => ({ installed: { claude: true, codex: true }, signedIn: { codex: true }, usage: { claude: { pct: 1, resetsAt: null }, codex: { pct: 1, resetsAt: null }, cursor: { pct: null, resetsAt: null } }, limitedUntil: {} }) })
  const first = tick(1000)
  assert.ok(first.events.some((e) => e.kind === 'rate-limited'))
  assert.equal(first.status.providerLimits.codex, 5000)
  assert.ok(tick(6000).events.some((e) => e.kind === 'resumed'))
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /stage "implement" of ticket SRI-1/)
})

test('conductor: a turn ended by a usage limit is not treated as a question', () => {
  let clock = 1_000
  const d = seeded(() => clock)
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', status: 'running', stages: { implement: { status: 'running' } } }))
  d.world.agents.push({ state: 'done', worktreeId: `repo-1::${rec.worktreePath}`, terminalHandle: rec.agentTerminal!, sessionId: 's' })
  d.store.putDoc('supervisor', { providerLimits: { claude: 10_000_000 } })
  const tick = () => conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  tick()
  clock = 100_000
  assert.deepEqual(tick().actions, [])
  d.store.putDoc('supervisor', {})
  assert.deepEqual(tick().actions, [{ kind: 'status', status: 'needs_input' }])
})

test('a blocker a replan cancelled does not block starting a ticket', () => {
  const d = seeded()
  const w = d.world
  w.addIssue('SRI-9', 'Old scaffold', { project: { id: 'p1' }, state: { name: 'Canceled', type: 'canceled' } })
  w.addIssue('SRI-10', 'Page', { project: { id: 'p1' }, blockedBy: ['SRI-9'] })
  startTicket(d, 'SRI-10')
  assert.equal(d.store.getTicket('SRI-10')?.status, 'running')
})

test('the supervisor re-asserts each ticket board status every few minutes', () => {
  let now = 1_000_000
  const d = seeded(() => now)
  startTicket(d, 'SRI-3')
  const rec = d.store.getTicket('SRI-3')!
  const wt = d.world.worktrees[rec.worktreePath as string]
  wt.status = 'completed' // drifted: shown green while the ticket is still running
  superviseTick(d, { now: () => now, readRateLimit: noRate })
  assert.equal(wt.status, 'in-progress', 'first tick re-syncs')
  wt.status = 'completed'
  now += 60_000
  superviseTick(d, { now: () => now, readRateLimit: noRate })
  assert.equal(wt.status, 'completed', 'not again within the resync window')
  now += 5 * 60_000
  delete d.world.worktrees[rec.worktreePath as string] // a sync that fails is reported, not fatal
  const r = superviseTick(d, { now: () => now, readRateLimit: noRate })
  assert.ok(r.events.some((e) => e.kind === 'error' && e.ticket === 'SRI-3'))
})

test('a tick reuses terminal reads for a few seconds and forgets them after typing', () => {
  const calls: string[] = []
  let listFails = false
  const fake = {
    terminalStates: () => {
      calls.push('list')
      if (listFails) throw new Error('orca busy')
      return new Map([['t1', true], ['t2', false]])
    },
    terminalAlive: (h: string) => (calls.push(`alive ${h}`), true),
    screen: (h: string) => (calls.push(`screen ${h}`), `screen of ${h}`),
    send: (h: string, t: string, enter?: boolean) => void calls.push(`send ${h} ${t} ${enter}`),
    createTerminal: (sel: string) => (calls.push(`create ${sel}`), 't9')
  } as unknown as Orca
  let now = 0
  const m = memoTerminals(fake, () => now, 1000, 5000)
  assert.equal(m.terminalAlive('t1'), true)
  assert.equal(m.terminalAlive('t2'), false)
  assert.equal(m.screen('t1'), 'screen of t1')
  m.terminalAlive('t1')
  m.screen('t1')
  assert.deepEqual(calls, ['list', 'screen t1'], 'one list answers every alive check; reads are memoised')
  assert.equal(m.terminalAlive('t3'), false)
  assert.equal(calls.at(-1), 'screen t1', 'a handle the list lacks is gone, without asking')
  m.send('t1', 'hi', false)
  m.screen('t1')
  m.terminalAlive('t1')
  assert.deepEqual(calls.slice(2), ['send t1 hi false', 'screen t1', 'list'], 'typing forgets the terminal and the list')
  assert.equal(m.createTerminal('path:/x', 'x', 'cmd'), 't9')
  m.terminalAlive('t9')
  assert.deepEqual(calls.slice(5), ['create path:/x', 'list', 'alive t9'], 'a terminal created after the list is asked directly')
  now = 1000
  m.screen('t1')
  assert.equal(calls.at(-1), 'screen t1', 'screens expire after their window')
  now = 7000
  listFails = true
  assert.equal(m.terminalAlive('t5'), true)
  assert.deepEqual(calls.slice(-2), ['list', 'alive t5'], 'a failed list falls back to asking each terminal')
  assert.equal(typeof memoTerminals(fake).screen, 'function', 'defaults to the real clock')
})

test('orca lists every terminal state in one call', () => {
  const d = makeDeps()
  const h = d.orca.createTerminal('path:/x', 'x', 'cmd')
  assert.equal(d.orca.terminalStates().get(h), true)
})

test('a long tick marks progress after each ticket so the watchdog sees it working', () => {
  let now = 1_000_000
  const d = seeded(() => now)
  superviseTick(d, { now: () => now, readRateLimit: noRate }) // first tick: no earlier status to mark
  startTicket(d, 'SRI-3')
  const marks: number[] = []
  const put = d.store.putDoc.bind(d.store)
  d.store.putDoc = ((k: Parameters<typeof put>[0], v: unknown) => {
    if (k === 'supervisor') marks.push((v as { progressAt?: number }).progressAt ?? -1)
    return put(k, v as never)
  }) as typeof d.store.putDoc
  let t = now
  superviseTick(d, { now: () => (t += 1000), readRateLimit: noRate })
  assert.ok(marks.length >= 2, 'marked mid-tick and at the end')
  marks.length = 0
  d.linear.relations = () => [] // a ready-queue read
  const before = marks.length
  superviseTick(d, { now: () => (t += 1000), readRateLimit: noRate })
  assert.ok(marks.length > before)
  assert.ok(marks.every((m, i) => m > 0 && (i === 0 || m >= marks[i - 1])), 'progress only moves forward')
})
