import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { initialLaunch } from '../src/agent.ts'
import { runCli } from '../src/cli.ts'
import { bootstrapProject, markPlanned, startTicket } from '../src/factory.ts'
import { handoff, handoffPath, writeHandoffNote } from '../src/handoff.ts'
import type { ProviderState } from '../src/providers.ts'
import { api, ViewCache } from '../src/server.ts'
import { makeDeps, tmp } from './fake.ts'

const state: ProviderState = {
  installed: { claude: true, codex: true, cursor: false },
  usage: { claude: { pct: 99, resetsAt: null }, codex: { pct: 99, resetsAt: null }, cursor: { pct: null, resetsAt: null } },
  limitedUntil: {}
}

test('a ticket can be handed to another agent and back, mid-stage or between stages', async () => {
  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  assert.throws(() => handoff(d, 'SRI-1', 'codex'), /has not been started/)
  const rec = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', status: 'failed', stages: { implement: { status: 'failed' } } }))
  assert.throws(() => handoff(d, 'SRI-1', 'gemini', { state }), /unknown agent/)
  assert.throws(() => handoff(d, 'SRI-1', 'claude', { state }), /already on/)
  assert.throws(() => handoff(d, 'SRI-1', 'cursor', { state }), /not installed/)

  // usage limits do not block a person's handoff; Ctrl-C is repeated until the new agent launches
  let t = handoff(d, 'SRI-1', 'codex', { state, sleep: () => {} })
  assert.deepEqual([t.launch!.provider, t.launch!.resume, t.status, t.stages.implement!.status], ['codex', false, 'running', 'running'])
  assert.equal(d.world.sentTo(rec.agentTerminal!).filter((x) => x === '\x03').length, 5)
  assert.match(t.pendingPrompt!, /taking over .*handoff note .*SRI-1\.md/)
  assert.equal(t.history!.at(-1)!.note, 'claude handed off by a person → codex')
  assert.match(readFileSync(handoffPath(d, 'SRI-1'), 'utf8'), /Last agent: Claude Code[\s\S]*Commits on this branch/)

  // the new agent launched: no further Ctrl-C
  const before = d.world.sentTo(rec.agentTerminal!).length
  handoff(d, 'SRI-1', 'claude', { state, sleep: () => d.store.updateTicket('SRI-1', (x) => ({ ...x, agentSeq: x.launch!.seq })) })
  assert.equal(d.world.sentTo(rec.agentTerminal!).length, before + 2)

  // between stages: no prompt to take over, the conductor starts the next stage itself
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stages: { implement: { status: 'done' } } }))
  t = handoff(d, 'SRI-1', 'codex', { state, retries: 0 })
  assert.equal(t.pendingPrompt, null)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stage: null }))
  assert.equal(handoff(d, 'SRI-1', 'claude', { state, retries: 0 }).launch!.model, '')

  // pane gone: a new one launches the new agent in a fresh session
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stage: 'implement', stages: { implement: { status: 'running' } } }))
  d.world.terminals[rec.agentTerminal!].alive = false
  t = handoff(d, 'SRI-1', 'codex', { state })
  assert.notEqual(t.agentTerminal, rec.agentTerminal)
  assert.deepEqual([t.launch!.provider, t.launch!.resume], ['codex', false])
  assert.ok(t.pendingPrompt)
  assert.equal(initialLaunch({ stage: 'implement', launch: t.launch, estimate: null, labels: [] }, d).resume, false)

  // CLI and API
  const out: string[] = []
  const io = { env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s) }
  const run = (argv: string[]) => runCli(argv, d, io, { spawn: () => 0 } as never)
  d.world.installed.add('codex')
  assert.equal(await run(['handoff', 'SRI-1']), 0)
  assert.equal(out.at(-1), handoffPath(d, 'SRI-1'))
  await assert.rejects(run(['handoff', 'SRI-9']), /unknown ticket/)
  assert.equal(await run(['handoff', 'SRI-1', 'claude']), 0)
  assert.match(out.at(-1)!, /SRI-1 → claude \(implement\)/)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, stage: null }))
  d.world.terminals[d.store.getTicket('SRI-1')!.agentTerminal!].alive = false
  assert.equal(await run(['handoff', 'SRI-1', 'claude']), 0)
  assert.match(out.at(-1)!, /not started/)
  assert.throws(() => api(d, new ViewCache(0), 'POST', '/api/tickets/SRI-1/handoff', {}), /unknown agent/)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'done' }))
  assert.throws(() => handoff(d, 'SRI-1', 'codex'), /finished/)
  d.store.updateTicket('SRI-1', (x) => ({ ...x, status: 'running', launch: { model: '', resume: true, seq: 20 } }))
  handoff(d, 'SRI-1', 'codex', { state, retries: 0 })
  assert.match(d.store.getTicket('SRI-1')!.history!.at(-1)!.note!, /^claude handed off/)
  const gitSays = { ...d, run: () => ({ code: 0, stdout: 'abc123 work\n', stderr: '' }) }
  assert.match(readFileSync(writeHandoffNote(gitSays, d.store.getTicket('SRI-1')!), 'utf8'), /abc123 work/)
  // a record with no workspace or history still gets a note
  const bare = { ...d.store.getTicket('SRI-1')!, worktreePath: undefined, history: undefined, launch: undefined }
  assert.match(readFileSync(writeHandoffNote(d, bare), 'utf8'), /not created yet[\s\S]*\(none\)/)
})
