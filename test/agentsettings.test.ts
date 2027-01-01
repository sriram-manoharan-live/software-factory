import assert from 'node:assert/strict'
import { utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Linear } from '../src/linear.ts'
import { agentSettings, pinAgent, setAgentSettings, tuned } from '../src/agentsettings.ts'
import { validateConfig, defaultConfig } from '../src/config.ts'
import { runCli } from '../src/cli.ts'
import { conductTick } from '../src/conductor.ts'
import { bootstrapProject, startTicket } from '../src/factory.ts'
import { spreadProvider, type ProviderState } from '../src/providers.ts'
import { api, trackerUrl, ViewCache } from '../src/server.ts'
import { makeDeps, tmp } from './fake.ts'

const state = (extra: Partial<ProviderState> = {}): ProviderState => ({ installed: { claude: true, codex: true, cursor: true }, usage: { claude: { pct: 1, resetsAt: null }, codex: { pct: 1, resetsAt: null }, cursor: { pct: null, resetsAt: null } }, limitedUntil: {}, ...extra })

test('spread picks the least loaded usable agent, ties going round the cycle', () => {
  const cfg = { ...defaultConfig('/x') }
  cfg.providers = { ...cfg.providers, order: ['claude', 'codex'], maxPerProvider: 2 }
  assert.equal(spreadProvider(cfg, state(), 'codex', {}, 0), 'claude')
  assert.equal(spreadProvider(cfg, state(), 'claude', {}, 0), 'codex')
  assert.equal(spreadProvider(cfg, state(), 'codex', { claude: 1 }, 0), 'codex')
  assert.equal(spreadProvider(cfg, state(), 'claude', { codex: 2, claude: 1 }, 0), 'claude')
  assert.equal(spreadProvider(cfg, state(), 'claude', { codex: 2, claude: 2 }, 0), 'claude', 'all full')
  assert.throws(() => validateConfig({ ...cfg, providers: { ...cfg.providers, strategy: 'x' as never } }), /strategy/)
})

test('dashboard settings are validated, saved and laid over the config', () => {
  const d = makeDeps()
  assert.equal(agentSettings(d).strategy, 'cycle')
  const now = setAgentSettings(d, { order: ['codex', 'claude'], strategy: 'spread', maxPerProvider: '2', switchAtPct: 80, codexModel: 'gpt-x', cursorModel: '', models: { plan: 'claude-x', implement: '' } })
  assert.deepEqual([now.order, now.strategy, now.maxPerProvider, now.switchAtPct, now.codexModel, now.models.plan], [['codex', 'claude'], 'spread', 2, 80, 'gpt-x', 'claude-x'])
  assert.equal(now.models.implement, d.cfg.models.implement, 'blank means the configured model')
  const t = tuned(d)
  assert.deepEqual([t.cfg.providers.order, t.cfg.providers.codex.model, t.cfg.models.plan], [['codex', 'claude'], 'gpt-x', 'claude-x'])
  for (const [patch, error] of [
    [{ order: [] }, /at least one/], [{ order: ['claude', 'claude'] }, /at least one/], [{ order: ['x'] }, /at least one/], [{ order: 'claude' }, /at least one/],
    [{ strategy: 'x' }, /cycle or spread/], [{ maxPerProvider: 0 }, /per agent/], [{ switchAtPct: 101 }, /percentage/], [{ switchAtPct: 1.5 }, /percentage/],
    [{ codexModel: 'a b' }, /model name/], [{ cursorModel: 7 }, /model name/], [{ models: { nope: 'x' } }, /unknown stage/]
  ] as [Record<string, unknown>, RegExp][]) assert.throws(() => setAgentSettings(d, patch), error)
  assert.deepEqual(pinAgent(d, 'SRI-9', 'claude').pins, { 'SRI-9': 'claude' })
  assert.deepEqual(pinAgent(d, 'SRI-9', null).pins, {})
  assert.throws(() => pinAgent(d, 'SRI-9', 'x'), /unknown agent/)
})

function started() {
  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  for (const id of ['SRI-1', 'SRI-2', 'SRI-3']) d.world.addIssue(id, id, { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  return d
}

test('conductor: spread alternates agents for parallel tickets, and a picked agent wins', () => {
  const d = started()
  setAgentSettings(d, { order: ['claude', 'codex'], strategy: 'spread' })
  pinAgent(d, 'SRI-3', 'claude')
  const tick = (id: string) => {
    const rec = startTicket(d, id)
    d.world.agents.push({ state: 'done', worktreeId: `repo-1::${rec.worktreePath}`, terminalHandle: rec.agentTerminal!, sessionId: id })
    conductTick(d, id, false, { readTokens: () => null, readBackground: () => [], sleep: () => {}, waitMs: 1000, providers: () => state() })
    return d.store.getTicket(id)!.launch?.provider ?? 'claude'
  }
  assert.deepEqual([tick('SRI-1'), tick('SRI-2'), tick('SRI-3')], ['claude', 'codex', 'claude'])
  assert.throws(() => pinAgent(d, 'SRI-1', 'codex'), /already started/)
})

test('API and CLI: read and change agent settings; project Linear link', async () => {
  const d = started()
  const cache = new ViewCache(0)
  const get = api(d, cache, 'GET', '/api/agents', {}).body as { settings: { strategy: string }; agents: { id: string }[]; stages: unknown[] }
  assert.deepEqual(get.agents.map((a) => a.id), ['claude', 'codex', 'cursor'])
  assert.equal((api(d, cache, 'POST', '/api/agents', { strategy: 'spread' }).body as typeof get).settings.strategy, 'spread')
  assert.deepEqual((api(d, cache, 'POST', '/api/tickets/SRI-1/agent', { agent: 'codex' }).body as { pins: object }).pins, { 'SRI-1': 'codex' })
  assert.deepEqual((api(d, cache, 'POST', '/api/tickets/SRI-1/agent', { agent: '' }).body as { pins: object }).pins, {})

  assert.equal(trackerUrl({ url: 'https://l/p' }, []), 'https://l/p')
  assert.equal(trackerUrl({ summaryTicket: 'SRI-9' }, [{}, { url: 'https://l/w/issue/SRI-1/a' }]), 'https://l/w/issue/SRI-9')
  assert.equal(trackerUrl({ summaryTicket: 'SRI-9' }, []), null)
  assert.equal(trackerUrl({}, [{ url: 'https://l/w/issue/SRI-1' }]), null)

  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: {} }
  const hooks = { listen: () => {}, spawn: () => 0 }
  assert.equal(await runCli(['agents', '--strategy', 'cycle', '--order', 'codex,claude', '--per-agent', '3', '--switch-at', '90'], d, io, hooks), 0)
  assert.equal(await runCli(['agents', 'pin', 'SRI-2', 'claude'], d, io, hooks), 0)
  assert.match(out.join('\n'), /strategy: cycle · agents: codex → claude · 3 per agent · switch at 90%[\s\S]*SRI-2 → claude/)
  assert.equal(await runCli(['agents', 'pin', 'SRI-2', 'auto'], d, io, hooks), 0)
  assert.deepEqual(agentSettings(d).pins, {})
  await assert.rejects(runCli(['agents', 'pin'], d, io, hooks), /missing ticket/)
  assert.equal(await runCli(['agents', 'pin', 'SRI-2'], d, io, hooks), 0)
})

test('page reads use cached Linear data however old, and pick up what another process saved', () => {
  const file = join(tmp('sf-lin-'), 'cache.json')
  let clock = 1000
  let title = 'one'
  let calls = 0
  const run = () => {
    calls++
    return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { issue: { identifier: 'SRI-1', title, state: { name: 'Todo', type: 'unstarted' }, labels: [] }, issues: [], meta: {} } }) }
  }
  const make = () => new Linear(defaultConfig('/x'), run, undefined, () => clock, file)
  const web = make()
  web.staleOk = true
  assert.equal(web.getIssue('SRI-1').title, 'one', 'nothing cached yet: read it')
  clock += 3_600_000
  assert.equal(web.getIssue('SRI-1').title, 'one')
  assert.equal(calls, 1, 'an old entry does not make a page wait')
  title = 'two'
  assert.equal(make().getIssue('SRI-1').title, 'two')
  utimesSync(file, new Date(), new Date(Date.now() + 5000))
  assert.equal(web.getIssue('SRI-1').title, 'two', 'saved by the other process')
  writeFileSync(file, 'not json')
  utimesSync(file, new Date(), new Date(Date.now() + 10_000))
  assert.equal(web.getIssue('SRI-1').title, 'two')
  assert.deepEqual(web.listProjectIssues('p'), [])
  const before = calls
  assert.deepEqual(web.listProjectIssues('p'), [])
  assert.equal(calls, before)
  const memory = new Linear(defaultConfig('/x'), run)
  memory.staleOk = true
  assert.equal(memory.getIssue('SRI-1').title, 'two')
})

test('agent availability is asked at most once a minute, and again after a change', () => {
  let clock = 0
  const cache = new ViewCache(0, () => clock)
  let asked = 0
  const load = () => (asked++, state())
  cache.providers(load)
  cache.providers(load)
  assert.equal(asked, 1)
  clock = 60_000
  cache.providers(load)
  cache.clear()
  cache.providers(load)
  assert.equal(asked, 3)
})
