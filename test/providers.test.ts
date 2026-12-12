import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { agentLoop } from '../src/agent.ts'
import { runCli } from '../src/cli.ts'
import { conductTick, describe as describeAction, enterStage } from '../src/conductor.ts'
import { defaultConfig, validateConfig } from '../src/config.ts'
import { actionCenterLink, bootstrapProject, markPlanned, projectView, startTicket, startWebPane, syncSidebar } from '../src/factory.ts'
import {
  chooseProvider,
  fallbackAvailable,
  providerArgs,
  providerCommand,
  providerEnv,
  providerModel,
  providerPrompt,
  providerState,
  unavailableReason,
  usageFromRateLimits,
  type ProviderState
} from '../src/providers.ts'
import { sidebarName } from '../src/status.ts'
import { superviseTick, throttle, type SupervisorStatus } from '../src/supervisor.ts'
import { makeDeps, tmp } from './fake.ts'

const cfg = defaultConfig('/h')
const state = (o: Partial<ProviderState> = {}): ProviderState => ({
  installed: { claude: true, codex: true, cursor: false },
  usage: { claude: { pct: 10, resetsAt: null }, codex: { pct: null, resetsAt: null }, cursor: { pct: 0, resetsAt: null } },
  limitedUntil: {},
  ...o
})

test('providers: usage, availability, order, models, argv, prompts', () => {
  assert.deepEqual(usageFromRateLimits({ claude: { session: { usedPercent: 30, resetsAt: 5 }, weekly: { usedPercent: 82, resetsAt: 9 } }, cursor: { monthly: { usedPercent: 4 } }, codex: { session: null } }), {
    claude: { pct: 82, resetsAt: 9 },
    codex: { pct: null, resetsAt: null },
    cursor: { pct: 4, resetsAt: null }
  })
  assert.deepEqual(usageFromRateLimits(null).claude, { pct: null, resetsAt: null })

  const s = state()
  assert.equal(unavailableReason(cfg, 'claude', s, 0), null)
  assert.equal(unavailableReason(cfg, 'cursor', s, 0), 'not installed')
  assert.equal(unavailableReason(cfg, 'codex', state({ signedIn: { codex: false } }), 0), 'not signed in')
  assert.equal(chooseProvider(cfg, state({ signedIn: { codex: false }, usage: { ...s.usage, claude: { pct: 96, resetsAt: null } } }), 'claude', 0), 'claude', 'never fail over to a signed-out CLI')
  assert.equal(unavailableReason(cfg, 'claude', state({ usage: { ...s.usage, claude: { pct: 96, resetsAt: null } } }), 0), 'usage 96% ≥ 95%')
  assert.equal(unavailableReason(cfg, 'claude', state({ usage: { ...s.usage, claude: { pct: 94, resetsAt: null } } }), 0), null)
  assert.equal(unavailableReason(cfg, 'claude', state({ limitedUntil: { claude: 100 } }), 50), 'rate limited')
  assert.equal(unavailableReason(cfg, 'claude', state({ limitedUntil: { claude: 100 } }), 150), null, 'limit lifted')

  // claude first; near its limit → codex; codex limited too → stay on current (supervisor pauses)
  assert.equal(chooseProvider(cfg, s, 'claude', 0), 'claude')
  const hot = state({ usage: { ...s.usage, claude: { pct: 96, resetsAt: null } } })
  assert.equal(chooseProvider(cfg, hot, 'claude', 0), 'codex')
  assert.equal(chooseProvider(cfg, { ...hot, limitedUntil: { codex: 99 } }, 'claude', 0), 'claude')
  assert.equal(chooseProvider(cfg, state(), 'codex', 0), 'codex', 'no jump back when Claude resets')
  const all = state({ installed: { claude: true, codex: true, cursor: true } })
  const full = { pct: 96, resetsAt: null }
  assert.equal(chooseProvider(cfg, { ...all, usage: { ...all.usage, claude: full } }, 'claude', 0), 'cursor')
  assert.equal(chooseProvider(cfg, { ...all, usage: { ...all.usage, cursor: full } }, 'cursor', 0), 'codex')
  assert.equal(chooseProvider(cfg, { ...all, usage: { ...all.usage, codex: full } }, 'codex', 0), 'claude', 'wraps round')
  assert.equal(chooseProvider({ ...cfg, providers: { ...cfg.providers, order: ['claude'] } }, all, 'codex', 0), 'claude', 'provider dropped from the order')
  assert.equal(fallbackAvailable(cfg, hot, 'claude', 0), true)
  assert.equal(fallbackAvailable(cfg, state({ installed: { claude: true } }), 'claude', 0), false)

  const c2 = { ...cfg, providers: { ...cfg.providers, codex: { command: 'auto', model: 'gpt-5.1-codex' } } }
  assert.equal(providerModel(cfg, 'claude', 'implement', { estimate: 8 }), 'claude-opus-5-5')
  assert.equal(providerModel(cfg, 'codex', 'implement', {}), null)
  assert.equal(providerModel(c2, 'codex', 'plan', {}), 'gpt-5.1-codex')

  assert.deepEqual(providerArgs(cfg, 'claude', 'm', false), ['--model', 'm', '--permission-mode', 'auto'])
  assert.deepEqual(providerArgs(cfg, 'codex', null, false), ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'])
  assert.deepEqual(providerArgs(cfg, 'codex', 'g', true), ['resume', '--last', '--model', 'g', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'])
  assert.deepEqual(providerArgs(cfg, 'cursor', 'c', true), ['--model', 'c', '--resume'])
  const bypass = { ...cfg, providers: { ...cfg.providers, codex: { ...cfg.providers.codex, approvals: 'bypass' as const } } }
  assert.deepEqual(providerArgs(bypass, 'codex', null, true), ['resume', '--last', '--dangerously-bypass-approvals-and-sandbox'])
  const badApprovals = defaultConfig('/h')
  badApprovals.providers.codex.approvals = 'yolo' as never
  assert.throws(() => validateConfig(badApprovals), /providers.codex.approvals/)
  assert.deepEqual(providerArgs(cfg, 'cursor', null, false), [])

  assert.equal(providerPrompt('claude', 'SRI-1', 'qa', '/f', false), '/sf-stage SRI-1 qa')
  assert.match(providerPrompt('claude', 'SRI-1', 'qa', '/f', true), /^You are taking over Software Factory ticket SRI-1 mid-pipeline[\s\S]*\/sf-stage SRI-1 qa Report it with `sf stage SRI-1 qa done`/)
  const cx = providerPrompt('codex', 'SRI-1', 'code_review', '/f', false)
  assert.match(cx, /^Read and follow \/f\/skills\/sf-stage\/SKILL\.md to run stage "code_review" of ticket SRI-1; .*do that review yourself\./)
  assert.ok(!cx.includes('taking over'))

  // CLI resolution: names via `which`, paths must exist, codex "auto" = Orca's managed CLI
  const d = makeDeps()
  assert.equal(providerCommand(d.cfg, 'claude', d.run), 'claude')
  assert.equal(providerCommand(d.cfg, 'cursor', d.run), null)
  assert.equal(providerCommand(d.cfg, 'codex', d.run), null)
  const bin = join(tmp(), 'codex')
  writeFileSync(bin, '')
  assert.equal(providerCommand({ ...d.cfg, providers: { ...d.cfg.providers, codex: { command: 'auto', model: '' } } }, 'codex', d.run, () => bin), bin)
  d.world.installed.add('cursor-agent')
  assert.equal(providerCommand(d.cfg, 'cursor', d.run), 'cursor-agent')

  // live state: installed CLIs, Orca usage, supervisor-recorded limits
  d.world.account = { rateLimits: { claude: { session: { usedPercent: 50 } } } }
  d.store.putDoc('supervisor', { providerLimits: { claude: 77 } })
  const ps = providerState(d)
  assert.deepEqual(ps.installed, { claude: true, codex: false, cursor: true })
  assert.equal(ps.usage.claude.pct, 50)
  assert.deepEqual(ps.limitedUntil, { claude: 77 })
  d.store.putDoc('supervisor', {})
  assert.deepEqual(providerState(d).limitedUntil, {})
  // codex sign-in comes from its own CLI (`codex login status`)
  d.world.installed.add('codex')
  const cx2 = { ...d, cfg: { ...d.cfg, providers: { ...d.cfg.providers, codex: { command: 'codex', model: '' } } } }
  assert.deepEqual(providerState(cx2).signedIn, { codex: false })
  d.world.loggedIn.add('codex')
  assert.deepEqual(providerState(cx2).signedIn, { codex: true })
  // Codex runs with Orca's managed CODEX_HOME; Claude needs nothing extra
  d.world.account = { codex: { accounts: [{ id: 'acc' }] } }
  const saved = { c: process.env.CODEX_HOME, o: process.env.ORCA_CODEX_HOME }
  delete process.env.CODEX_HOME
  delete process.env.ORCA_CODEX_HOME
  try {
    assert.match(providerEnv(d, 'codex').CODEX_HOME, /codex-accounts\/acc\/home$/)
    assert.deepEqual(providerEnv(d, 'claude'), {})
    d.world.account = {}
    assert.deepEqual(providerEnv(d, 'codex'), {})
    d.world.account = { codex: { accounts: [{ id: 'acc' }] } }
    providerState(cx2)
    assert.match(String(d.world.calls.filter((c) => c.args.join(' ') === 'login status').at(-1)!.opts?.env?.CODEX_HOME), /codex-accounts\/acc\/home$/, 'sign-in checked as agents run')
  } finally {
    if (saved.c !== undefined) process.env.CODEX_HOME = saved.c
    if (saved.o !== undefined) process.env.ORCA_CODEX_HOME = saved.o
  }

  const bad = defaultConfig('/h')
  bad.providers.order = ['gemini' as never]
  assert.throws(() => validateConfig(bad), /providers.order/)
  bad.providers.order = []
  assert.throws(() => validateConfig(bad), /providers.order/)
})

function seeded() {
  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  return d
}

test('conductor: a ticket keeps its agent; the next ticket gets another near the limit', () => {
  const d = seeded()
  d.world.addIssue('SRI-2', 'Next', { project: { id: 'p1' } })
  let ps = state()
  const tickOf = (id: string) => () => conductTick(d, id, true, { readTokens: () => null, readBackground: () => [], sleep: () => {}, providers: () => ps })
  const agentFor = (id: string) => {
    const r = startTicket(d, id)
    d.world.agents.push({ state: 'done', worktreeId: `repo-1::${d.world.wtRoot}/${id.toLowerCase()}`, terminalHandle: r.agentTerminal!, sessionId: id })
    return r
  }
  const rec = agentFor('SRI-1')
  const tick = tickOf('SRI-1')
  tick() // plan starts on claude
  assert.equal(d.store.getTicket('SRI-1')!.stages.plan!.provider, 'claude')
  // Claude near its limit when plan finishes: this ticket stays on Claude
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stageDoneThisTurn: true, stages: { ...t.stages, plan: { status: 'done' } } }))
  ps = state({ usage: { ...ps.usage, claude: { pct: 97, resetsAt: null } } })
  tick()
  assert.equal(d.store.getTicket('SRI-1')!.stages.implement!.provider, 'claude')
  // the next ticket starts on Codex, with no hand-off (nothing to take over)
  const second = agentFor('SRI-2')
  const r = tickOf('SRI-2')()
  assert.deepEqual(r.actions[0], { kind: 'relaunch', model: '', resume: false, provider: 'codex' })
  assert.equal(describeAction(r.actions[0]), '↻ relaunch on codex default model (fresh context)')
  assert.equal(describeAction(r.actions[1]), '▶ stage Plan on codex default model')
  assert.deepEqual(d.store.getTicket('SRI-2')!.history!.filter((h) => h.event === 'switch').map((h) => h.note), ['claude → codex'])
  assert.match(d.world.sentTo(second.agentTerminal!).at(-1)!, /^Read and follow .*sf-stage\/SKILL\.md to run stage "plan"/)
  // Claude has reset, but the next ticket carries on round the cycle from Codex
  ps = state()
  d.world.addIssue('SRI-3', 'Third', { project: { id: 'p1' } })
  agentFor('SRI-3')
  tickOf('SRI-3')()
  assert.equal(d.store.getTicket('SRI-3')!.stages.plan!.provider, 'codex')
  // its own provider rate limited: the next stage waits rather than changing agent
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stageDoneThisTurn: true, stages: { ...t.stages, implement: { ...t.stages.implement, status: 'done' } } }))
  d.store.putDoc('supervisor', { providerLimits: { claude: d.store.now() + 60_000 } })
  assert.equal(tick().heldBy, 'agent rate limited')
  // records written before providers existed count as Claude
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: { model: t.launch!.model, resume: true, seq: t.launch!.seq } }))
  assert.equal(tick().heldBy, 'agent rate limited')
  assert.equal(d.store.getTicket('SRI-1')!.stage, 'implement')
  d.store.putDoc('supervisor', {})
  tick()
  let t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.stage, t.launch!.provider], ['commit_push', 'claude'])
  assert.equal(syncSidebarName(d), '🟡 SRI-1 Scaffold · Commit & push')
  assert.equal(projectView(d, 'p1').tickets[0].provider, 'claude')
  assert.ok(!d.world.sentTo(rec.agentTerminal!).some((m) => m.startsWith('You are taking over')))
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stageDoneThisTurn: true, stages: { ...x.stages, commit_push: { status: 'done' } } }))
  tick()
  // the default provider state is used when none is injected
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stage: null }))
  assert.equal(conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} }).rec.launch!.provider, 'claude')
  // records written before providers existed are treated as Claude
  d.store.updateTicket('SRI-1', (x) => ({ ...x, launch: { model: 'claude-sonnet-5-5', resume: true, seq: 7 }, stageDoneThisTurn: true, stages: { ...x.stages, [x.stage!]: { status: 'done' } } }))
  assert.equal(projectView(d, 'p1').tickets[0].provider, 'claude')
  assert.equal(tick().rec.launch!.provider ?? 'claude', 'claude')
  assert.equal(new (d.orca.constructor as typeof import('../src/orca.ts').Orca)(d.cfg, () => ({ code: 1, stdout: '', stderr: 'x' })).rateLimits(), null)
  // enterStage with no provider decision keeps the current one
  assert.equal((enterStage({ ...t, launch: { provider: 'codex', model: '', resume: true, seq: 3 } }, 'push', null, d.cfg)[0] as { provider: string }).provider, 'codex')
})

function syncSidebarName(d: ReturnType<typeof makeDeps>): string {
  syncSidebar(d, d.store.getTicket('SRI-1')!)
  return d.world.worktrees[`${d.world.wtRoot}/sri-1`].displayName
}

test('conductor delivers a prompt queued for a relaunched agent once it is ready', () => {
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', stages: { implement: { status: 'running' } }, pendingPrompt: 'take over SRI-1' }))
  const agent: (typeof d.world.agents)[number] = { state: 'working', worktreeId: `repo-1::${d.world.wtRoot}/sri-1`, terminalHandle: rec.agentTerminal!, sessionId: 's' }
  d.world.agents.push(agent)
  const tick = () => conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {}, providers: () => state() })
  tick()
  assert.equal(d.store.getTicket('SRI-1')!.pendingPrompt, 'take over SRI-1', 'not while the agent is working')
  agent.state = 'done'
  const r = tick()
  assert.deepEqual([r.actions, r.turnSeen], [[], false])
  assert.equal(d.world.sentTo(rec.agentTerminal!).at(-1), 'take over SRI-1')
  assert.equal(d.store.getTicket('SRI-1')!.pendingPrompt, null)
})

test('supervisor: a rate-limited ticket waits on its own agent; pauses only with no fallback', () => {
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', stages: { implement: { status: 'running' } }, conductorBeat: 1000 }))
  d.world.terminals[rec.conductorTerminal!].screen = 'running'
  const hit = { at: 1000, text: 'You have hit your limit' }
  let r = superviseTick(d, { now: () => 2000, readRateLimit: () => hit, providers: () => state(), pidAlive: () => true })
  assert.equal(r.events[0].kind, 'rate-limited')
  let t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.launch!.provider, t.launch!.seq, t.pendingPrompt ?? null], ['claude', 1, null])
  assert.equal(r.status.paused, false, 'no pause while Codex can take new tickets')
  assert.equal(r.status.providerLimits.claude, 1000 + d.cfg.supervisor.rateLimitCooldownMs)
  assert.deepEqual(r.status.providers.map((p) => [p.id, p.installed, p.unavailable]), [
    ['claude', true, 'rate limited'],
    ['cursor', false, 'not installed'],
    ['codex', true, null]
  ])
  // reported once, and the limit is remembered across ticks
  r = superviseTick(d, { now: () => 3000, readRateLimit: () => hit, providers: () => state(), pidAlive: () => true })
  assert.ok(!r.events.some((e) => e.kind === 'rate-limited'))
  assert.equal(r.status.providerLimits.claude, 1000 + d.cfg.supervisor.rateLimitCooldownMs)
  // no fallback at all: cooldown and pause
  d.store.updateTicket('SRI-1', (x) => ({ ...x, rateLimitedUntil: null }))
  r = superviseTick(d, { now: () => 5000, readRateLimit: () => hit, providers: () => state({ installed: { claude: true } }), pidAlive: () => true })
  assert.ok(r.events.some((e) => e.kind === 'rate-limited'))
  assert.equal(r.status.paused, true)
  t = d.store.getTicket('SRI-1')!
  assert.equal(t.launch!.provider, 'claude')
  // throttle: usage pause is skipped while a fallback exists
  assert.equal(throttle({ sessionPct: 99, weeklyPct: null, sessionResetsAt: null, weeklyResetsAt: null }, null, 0, d.cfg, true), null)
  assert.ok(throttle({ sessionPct: 99, weeklyPct: null, sessionResetsAt: null, weeklyResetsAt: null }, null, 0, d.cfg, false))
  // an old status without provider limits is tolerated
  d.store.putDoc('supervisor', { ...d.store.getDoc<SupervisorStatus>('supervisor')!, providerLimits: undefined })
  assert.deepEqual(superviseTick(d, { now: () => 6000, readRateLimit: () => null, providers: () => state(), pidAlive: () => true }).status.providerLimits, {})
})

test('supervisor: a ticket on a signed-out provider moves back; an ended agent loop restarts', async () => {
  const { agentLoopEnded } = await import('../src/supervisor.ts')
  assert.equal(agentLoopEnded('SRI-1: agent exited after 9 launches\nme@mac sri-1 %\nme@mac sri-1 %'), true)
  assert.equal(agentLoopEnded('SRI-1: agent exited after 1 launch\nSRI-1: launching Claude Code'), false, 'relaunched since')
  assert.equal(agentLoopEnded('working'), false)

  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', stages: { implement: { status: 'running' } }, conductorBeat: 1000, launch: { provider: 'codex', model: '', resume: false, seq: 4 } }))
  d.world.terminals[rec.conductorTerminal!].screen = 'running'
  const signedOut = () => state({ signedIn: { codex: false } })
  let r = superviseTick(d, { now: () => 2000, readRateLimit: () => null, readApiError: () => null, providers: signedOut, pidAlive: () => true })
  const sw = r.events.find((e) => e.kind === 'switched-provider')!
  assert.match(sw.message, /Codex is not signed in; continuing on Claude Code/)
  let t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.launch!.provider, t.launch!.seq], ['claude', 5])
  assert.match(t.pendingPrompt!, /taking over/)
  assert.equal(t.history!.at(-1)!.note, 'codex not signed in → claude')
  assert.deepEqual(d.world.sentTo(rec.agentTerminal!).slice(-2), ['\x03', '\x03'])
  // no stage yet: switches without a hand-off prompt; nowhere to go: stays
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stage: null, launch: { ...x.launch!, provider: 'codex' } }))
  superviseTick(d, { now: () => 2500, readRateLimit: () => null, readApiError: () => null, providers: signedOut, pidAlive: () => true })
  t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.launch!.provider, t.launch!.model, t.pendingPrompt], ['claude', '', null])
  d.store.updateTicket('SRI-1', (x) => ({ ...x, launch: { ...x.launch!, provider: 'codex' } }))
  r = superviseTick(d, { now: () => 2600, readRateLimit: () => null, readApiError: () => null, providers: () => state({ installed: { codex: true }, signedIn: { codex: false } }), pidAlive: () => true })
  assert.ok(!r.events.some((e) => e.kind === 'switched-provider'))
  // an uninstalled provider moves to Codex (no configured model) while Claude is rate limited
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stage: 'implement', launch: { ...x.launch!, provider: 'cursor' } }))
  superviseTick(d, { now: () => 2700, readRateLimit: () => null, readApiError: () => null, providers: () => state({ limitedUntil: { claude: 9999 } }), pidAlive: () => true })
  t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.launch!.provider, t.launch!.model], ['codex', ''])
  // the agent loop gave up: its pane is closed and the ticket started again
  d.store.updateTicket('SRI-1', (x) => ({ ...x, launch: { ...x.launch!, provider: 'claude' } }))
  d.world.terminals[rec.agentTerminal!].screen = 'SRI-1: agent exited after 9 launches\nme@mac sri-1 %'
  r = superviseTick(d, { now: () => 3000, readRateLimit: () => null, readApiError: () => null, providers: () => state(), pidAlive: () => true })
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'needs_input' }))
  r = superviseTick(d, { now: () => 3000, readRateLimit: () => null, readApiError: () => null, providers: () => state(), pidAlive: () => true })
  assert.ok(r.events.some((e) => e.kind === 'restarted-agent' && /agent loop had ended/.test(e.message)))
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, / agent SRI-1$/, 'sf agent runs again in the same pane')
  const after = d.store.getTicket('SRI-1')!
  assert.deepEqual([after.status, after.launch!.resume, after.agentTerminal], ['running', true, rec.agentTerminal])
})

test('agent loop launches Codex with its CLI; links; web pane; sidebar names', async () => {
  const d = seeded()
  startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: { provider: 'codex', model: '', resume: true, seq: 9 } }))
  const runs: string[] = []
  const logs: string[] = []
  agentLoop(d, 'SRI-1', (cmd, args) => (runs.push([cmd, ...args].join(' ')), 0), (l) => logs.push(l))
  assert.deepEqual(runs, ['/nonexistent/codex resume --last --sandbox workspace-write --ask-for-approval on-request'])
  assert.match(logs[0], /launching Codex on its default model \(continuing conversation\)/)
  d.world.installed.delete('claude')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: { model: 'm', resume: false, seq: 10 } }))
  agentLoop(d, 'SRI-1', (cmd) => (runs.push(cmd), 0), () => {})
  assert.equal(runs.at(-1), 'claude', 'falls back to the configured command name')

  assert.equal(actionCenterLink(d), 'http://127.0.0.1:4777/')
  assert.equal(actionCenterLink(d, 'p 1'), 'http://127.0.0.1:4777/#p%201')
  assert.equal(actionCenterLink(d, 'p1', { stage: 2 }), 'http://127.0.0.1:4777/#p1/stage/2')
  assert.equal(actionCenterLink(d, 'p1', { ticket: 'SRI-1', stage: 2 }), 'http://127.0.0.1:4777/#p1/ticket/SRI-1')
  const h = startWebPane(d)
  assert.match(d.world.terminals[h].command, /sf\.ts' serve$/)

  assert.equal(sidebarName('SRI-1', 'T', 'running', 'QA', 'codex'), '🟡 SRI-1 T · QA · codex')
  assert.equal(sidebarName('SRI-1', 'T', 'running', 'QA', 'claude'), '🟡 SRI-1 T · QA')
  assert.equal(sidebarName('SRI-1', 'T', 'done', 'QA', 'codex'), '✅ SRI-1 T')

  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: () => {}, env: {} }
  const run = (...a: string[]) => runCli(a, d, io, { listen: () => {}, spawn: () => 0 })
  await run('link')
  assert.deepEqual(out.slice(-2), ['http://127.0.0.1:4777/', 'Demo: http://127.0.0.1:4777/#p1'])
  await run('link', 'p1', '--stage', '1')
  assert.equal(out.at(-1), 'http://127.0.0.1:4777/#p1/stage/1')
  await run('link', 'p1', '--ticket', 'SRI-1')
  assert.equal(out.at(-1), 'http://127.0.0.1:4777/#p1/ticket/SRI-1')
  await run('web', 'start')
  assert.match(out.at(-1)!, /^Action Center running in Orca terminal term_\d+\nhttp:\/\/127\.0\.0\.1:4777\/$/)
  await assert.rejects(run('web', 'frob'), /unknown: sf web frob/)
  await assert.rejects(run('web'), /unknown: sf web/)
  mkdirSync(tmp(), { recursive: true })
})

test('sleep resilience: process timeouts, transient API errors continue, Codex review falls back', async () => {
  const { realRunner } = await import('../src/exec.ts')
  const slow = realRunner('node', ['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 200 })
  assert.notEqual(slow.code, 0, 'a hung process is killed instead of stalling the loop')

  const { apiErrorFromTranscript, apiErrorForCwd, claudeProjectDir } = await import('../src/context.ts')
  const row = (o: object) => JSON.stringify(o)
  const sleepErr = row({ type: 'assistant', isApiErrorMessage: true, error: 'unknown', timestamp: '2026-12-07T01:00:46Z', message: { content: [{ text: 'API Error: Your computer went to sleep mid-response.' }] } })
  assert.deepEqual(apiErrorFromTranscript([row({ type: 'user' }), sleepErr, 'junk'].join('\n')), { at: Date.parse('2026-12-07T01:00:46Z'), text: 'API Error: Your computer went to sleep mid-response.' })
  assert.equal(apiErrorFromTranscript(row({ type: 'assistant', isApiErrorMessage: true, error: 'rate_limit' })), null, 'rate limits are handled separately')
  assert.equal(apiErrorFromTranscript(row({ type: 'assistant', isApiErrorMessage: true, apiErrorStatus: 429 })), null)
  assert.equal(apiErrorFromTranscript(row({ type: 'assistant', message: {} })), null)
  assert.deepEqual(apiErrorFromTranscript(row({ type: 'assistant', isApiErrorMessage: true })), { at: 0, text: 'API error' })
  assert.equal(apiErrorFromTranscript(''), null)
  assert.ok(apiErrorFromTranscript([sleepErr, row({ type: 'user' })].join('\n')), 'user rows after the error are skipped')
  const home = tmp()
  assert.equal(apiErrorForCwd('/w', home), null)
  mkdirSync(claudeProjectDir('/w', home), { recursive: true })
  writeFileSync(join(claudeProjectDir('/w', home), 's.jsonl'), sleepErr)
  assert.ok(apiErrorForCwd('/w', home))

  // supervisor continues the stage once per error, not while the agent works, not for other providers
  const d = seeded()
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'merge', status: 'needs_input', agentState: 'done', question: { kind: 'question', prompt: 'API Error', options: [], at: 1 }, conductorBeat: 1000 }))
  d.world.terminals[rec.conductorTerminal!].screen = 'running'
  const err = { at: 77, text: 'API Error: Your computer went to sleep mid-response.' }
  const tick = () => superviseTick(d, { now: () => 2000, readRateLimit: () => null, readApiError: () => err, providers: () => state(), pidAlive: () => true })
  let r = tick()
  assert.equal(r.events[0].kind, 'api-error-retry')
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /^\/sf-stage SRI-1 merge \(continue: the previous response was cut off by an API error/)
  const t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.status, t.question, t.apiErrorRetriedAt], ['running', null, 77])
  r = tick()
  assert.ok(!r.events.some((e) => e.kind === 'api-error-retry'), 'once per error')
  d.store.updateTicket('SRI-1', (x) => ({ ...x, apiErrorRetriedAt: null, agentState: 'working' }))
  assert.ok(!tick().events.some((e) => e.kind === 'api-error-retry'), 'not while working')
  d.store.updateTicket('SRI-1', (x) => ({ ...x, agentState: 'done', status: 'running' }))
  assert.ok(tick().events.some((e) => e.kind === 'api-error-retry'))
  assert.equal(d.store.getTicket('SRI-1')!.status, 'running')

  // Codex review: approvals off; on failure a different Claude model reviews
  d.store.updateTicket('SRI-1', (x) => ({ ...x, prUrl: 'https://github.com/octo/demo/pull/7', stages: { implement: { status: 'done', model: 'claude-opus-5-5' } } }))
  mkdirSync(d.store.getTicket('SRI-1')!.worktreePath!, { recursive: true })
  d.world.account = { codex: { accounts: [{}] } }
  const { runAdversary } = await import('../src/review.ts')
  let codexArgs: string[] = []
  d.world.fail = (c) => {
    if (c.cmd === 'git' && c.args[0] === 'diff') return { code: 0, stdout: 'd', stderr: '' }
    if (c.cmd.endsWith('codex')) return (codexArgs = c.args), { code: 1, stdout: '', stderr: 'thread configured for human approval' }
    if (c.cmd === 'claude') return { code: 0, stdout: 'VERDICT: PASS', stderr: '' }
    if (c.cmd === 'gh') return { code: 0, stdout: '', stderr: '' }
    return null
  }
  const res = runAdversary(d, 'SRI-1')
  assert.ok(codexArgs.includes('approval_policy="never"'))
  assert.deepEqual([res.adversary.agent, res.adversary.model, res.verdict], ['claude', 'claude-fable-5-2', 'PASS'])
})

test('keep-awake: held only while agents are active, released after', async () => {
  const { KeepAwake, realBackground, supervise } = await import('../src/supervisor.ts')
  const started: string[] = []
  let stopped = 0
  const k = new KeepAwake((cmd, args) => (started.push([cmd, ...args].join(' ')), { stop: () => void stopped++ }), 4242)
  assert.equal(k.update(false), 'unchanged')
  assert.equal(k.update(true), 'held')
  assert.deepEqual(started, ['caffeinate -i -w 4242'])
  assert.equal(k.update(true), 'unchanged')
  assert.equal(k.update(false), 'released')
  assert.equal(stopped, 1)
  assert.ok(new KeepAwake().pid > 0)

  // the real starter runs and stops a process, and tolerates a missing command
  const h = realBackground('node', ['-e', 'setTimeout(() => {}, 10000)'])
  h.stop()
  realBackground('/no/such/caffeinate', []).stop()

  // wired into the supervisor loop: logs hold and release; off when disabled
  const d = seeded()
  const logs: string[] = []
  const fake = new KeepAwake(() => ({ stop: () => {} }))
  d.cfg.supervisor.keepAwake = true
  startTicket(d, 'SRI-1')
  supervise(d, { log: (l) => logs.push(l), sleep: () => {}, maxTicks: 1, keepAwake: fake, now: () => 1, readRateLimit: () => null, readApiError: () => null, providers: () => state(), pidAlive: () => true })
  assert.ok(logs.includes('keeping the Mac awake while the factory has work (caffeinate -i)'))
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'done' }))
  supervise(d, { log: (l) => logs.push(l), sleep: () => {}, maxTicks: 1, keepAwake: fake, now: () => 2, readRateLimit: () => null, readApiError: () => null, providers: () => state(), pidAlive: () => true })
  assert.ok(logs.includes('no agents active and no project running; idle sleep allowed again'))
  // a running project keeps it held between stages, with no agent active
  d.store.updateProject('p1', (p) => ({ ...p, run: { state: 'running' } as NonNullable<typeof p.run> }))
  const held = logs.length
  supervise(d, { log: (l) => logs.push(l), sleep: () => {}, maxTicks: 1, keepAwake: fake, now: () => 2, readRateLimit: () => null, readApiError: () => null, providers: () => state(), pidAlive: () => true })
  assert.ok(logs.slice(held).includes('keeping the Mac awake while the factory has work (caffeinate -i)'))
  d.store.updateProject('p1', (p) => ({ ...p, run: undefined }))
  d.cfg.supervisor.keepAwake = false
  const n = logs.length
  supervise(d, { log: (l) => logs.push(l), sleep: () => {}, maxTicks: 1, now: () => 3, readRateLimit: () => null, readApiError: () => null, providers: () => state(), pidAlive: () => true })
  assert.ok(!logs.slice(n).some((l) => l.includes('awake')))
})

test('supervisor: a ticket limited for long moves to an agent with room; a short wait keeps its agent', () => {
  const d = seeded()
  d.cfg.supervisor.rateLimitCooldownMs = 4 * 60 * 60_000 // no reset time in the text: wait this long
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', stages: { implement: { status: 'running' } }, conductorBeat: 1000, launch: { provider: 'claude', model: 'm', resume: false, seq: 1 } }))
  d.world.terminals[rec.conductorTerminal!].screen = 'running'
  const hit = { at: 1000, text: 'You have hit your limit' }
  const tick = (now: number, s = state()) => superviseTick(d, { now: () => now, readRateLimit: () => hit, readCodexLimit: () => null, readApiError: () => null, providers: () => s, pidAlive: () => true })
  // another active ticket with no launch record counts as Claude's
  d.world.addIssue('SRI-2', 'Other', { project: { id: 'p1' } })
  startTicket(d, 'SRI-2')
  d.store.updateTicket('SRI-2', (x) => ({ ...x, launch: undefined }))
  // Codex already full: stays and waits
  d.cfg.providers.maxPerProvider = 0
  let r = tick(2000)
  assert.ok(r.events.some((e) => e.kind === 'rate-limited'))
  assert.ok(!r.events.some((e) => e.kind === 'switched-provider'))
  // room on Codex: carries on there mid-stage
  d.cfg.providers.maxPerProvider = 4
  r = tick(2100)
  const sw = r.events.find((e) => e.kind === 'switched-provider')!
  assert.match(sw.message, /^SRI-1: Claude Code is limited for 240 min; continuing on Codex$/)
  const t = d.store.getTicket('SRI-1')!
  assert.equal(t.launch!.provider, 'codex')
  assert.match(t.history!.at(-1)!.note!, /^claude usage limit until .* → codex$/)
  // a short wait keeps the agent
  d.store.updateTicket('SRI-1', (x) => ({ ...x, rateLimitedUntil: null, launch: { ...x.launch!, provider: 'claude' } }))
  d.cfg.supervisor.rateLimitCooldownMs = 10 * 60_000
  r = tick(2200)
  assert.ok(!r.events.some((e) => e.kind === 'switched-provider'))
  assert.equal(d.store.getTicket('SRI-1')!.launch!.provider, 'claude')
})
