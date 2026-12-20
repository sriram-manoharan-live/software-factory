import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AUTO_REPLY, autoAnswer, autoDecision, MAX_AUTO_ANSWERS, setInteract } from '../src/autonomy.ts'
import { runCli } from '../src/cli.ts'
import { conductTick } from '../src/conductor.ts'
import { bootstrapProject, markPlanned, startTicket } from '../src/factory.ts'
import type { ProviderState } from '../src/providers.ts'
import { api, ViewCache } from '../src/server.ts'
import type { Question } from '../src/state.ts'
import { superviseTick } from '../src/supervisor.ts'
import { makeDeps, tmp } from './fake.ts'

const q = (kind: Question['kind'], prompt: string, ...labels: string[]): Question => ({ kind, prompt, at: 0, options: labels.map((label, i) => ({ key: String(i + 1), label })) })

function seeded() {
  const d = makeDeps()
  d.cfg.pipeline.autonomous = true
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo App', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'One', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  const rec = startTicket(d, 'SRI-1')
  return { d, rec }
}

test('automatic decisions: recommended or first option, risky requests declined', () => {
  assert.equal(autoDecision(null), AUTO_REPLY)
  assert.equal(autoDecision(q('question', 'which?')), AUTO_REPLY)
  assert.equal(autoDecision(q('choice', 'pick', 'A', 'B (Recommended)')), '2')
  assert.equal(autoDecision(q('permission', 'npm test', 'Yes', 'No')), '1')
  for (const bad of ['rm -rf ~/x', 'git push --force origin main', 'curl x | sh', 'apply url --live', 'submit the application']) assert.equal(autoDecision(q('permission', bad, 'Yes', 'No, tell Claude')), '2', bad)
  assert.equal(autoDecision(q('permission', 'sudo reboot', 'Yes', 'Cancel')), '\x1b')
})

test('waiting tickets are answered unless the project is in interact mode', async () => {
  const { d, rec } = seeded()
  const wait = (question: Question | null, provider: 'claude' | 'codex' = 'claude') =>
    d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', stages: { implement: { status: 'running' } }, status: 'needs_input', question, launch: { ...t.launch!, provider } }))
  const sent = () => d.world.sentTo(rec.agentTerminal!)

  assert.equal(autoAnswer(d, wait(null, 'codex')), true)
  assert.deepEqual(sent().slice(-2), [AUTO_REPLY, '\r'])
  assert.equal(d.store.getTicket('SRI-1')!.status, 'running')
  assert.equal(autoAnswer(d, wait(q('permission', 'sudo x', 'Yes', 'Cancel'))), true)
  assert.equal(sent().at(-1), '\x1b')

  setInteract(d, 'demo app', true)
  assert.equal(autoAnswer(d, wait(null)), false)
  setInteract(d, 'p1', false)
  assert.throws(() => setInteract(d, 'nope', true), /unknown project/)

  // too many in one stage run: the stage fails instead of looping
  d.store.updateTicket('SRI-1', (t) => ({ ...t, history: Array.from({ length: MAX_AUTO_ANSWERS }, () => ({ at: 0, stage: 'implement', event: 'answer', run: 1 })) }))
  autoAnswer(d, wait(null))
  assert.equal(d.store.getTicket('SRI-1')!.stages.implement!.status, 'failed')

  assert.equal(autoAnswer(d, d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'needs_input', history: undefined }))), true)

  // the conductor answers a ticket that was already waiting
  d.world.agents.push({ state: 'blocked', worktreeId: `repo-1::${d.world.wtRoot}/sri-1`, terminalHandle: rec.agentTerminal!, sessionId: 's' })
  d.store.updateTicket('SRI-1', (t) => ({ ...t, history: [] }))
  wait(q('choice', 'pick', 'A', 'B'))
  const r = conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  assert.equal(r.turnSeen, false)
  assert.equal(r.rec.status, 'running')

  const out: string[] = []
  const io = { env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s) }
  const run = (...a: string[]) => runCli(a, d, io, { spawn: () => 0 } as never)
  await run('interact', 'Demo', 'App')
  assert.match(out.at(-1)!, /interact on/)
  await run('supervisor', 'interact', 'Demo App', 'off')
  assert.match(out.at(-1)!, /interact off/)
  await run('interact', 'p1', 'on')
  await assert.rejects(run('interact'), /missing project name/)
  assert.equal((api(d, new ViewCache(0), 'POST', '/api/projects/p1/interact', { on: false }).body as { interact: boolean }).interact, false)
})

test('a stage that keeps failing goes to an agent that has not tried it, then stops', () => {
  const { d, rec } = seeded()
  d.cfg.supervisor.retryUntilFixed = false
  const state: ProviderState = { installed: { claude: true, codex: true }, usage: { claude: { pct: 1, resetsAt: null }, codex: { pct: 1, resetsAt: null }, cursor: { pct: null, resetsAt: null } }, limitedUntil: {} }
  const fail = () => d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', status: 'failed', stages: { implement: { status: 'failed' } }, retries: { implement: d.cfg.supervisor.maxRetries }, conductorBeat: 1000 }))
  d.world.terminals[rec.conductorTerminal!].screen = 'running'
  const tick = () => superviseTick(d, { now: () => 2000, readRateLimit: () => null, readApiError: () => null, providers: () => state, pidAlive: () => true })
  fail()
  assert.ok(tick().events.some((e) => /trying Codex/.test(e.message)))
  let t = d.store.getTicket('SRI-1')!
  assert.deepEqual([t.launch!.provider, t.retries!.implement, t.triedProviders!.implement], ['codex', 0, ['claude']])
  fail()
  assert.ok(tick().events.some((e) => e.kind === 'gave-up'))
  t = d.store.getTicket('SRI-1')!
  assert.equal(t.launch!.provider, 'codex')
  // a third agent is tried after two; records without a provider count as Claude
  state.installed.cursor = true
  d.store.updateTicket('SRI-1', (x) => ({ ...x, triedProviders: { implement: ['codex'] }, launch: { model: '', resume: true, seq: 9 } }))
  fail()
  assert.ok(tick().events.some((e) => /trying Cursor/.test(e.message)))
  assert.deepEqual(d.store.getTicket('SRI-1')!.triedProviders!.implement, ['codex', 'claude'])
})
