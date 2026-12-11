import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { conductTick } from '../src/conductor.ts'
import { defaultConfig } from '../src/config.ts'
import { archiveTicket, bootstrapProject, markPlanned, projectView, startTicket } from '../src/factory.ts'
import { validatePlan } from '../src/plan.ts'
import { spillProvider, type ProviderState } from '../src/providers.ts'
import { makeDeps, tmp } from './fake.ts'

const state: ProviderState = {
  installed: { claude: true, codex: true, cursor: false },
  usage: { claude: { pct: 1, resetsAt: null }, codex: { pct: 1, resetsAt: null }, cursor: { pct: null, resetsAt: null } },
  limitedUntil: {}
}

test('new tickets overflow to the next usable agent while one is full', () => {
  const cfg = defaultConfig('/h')
  assert.equal(spillProvider(cfg, state, 'claude', { claude: 3 }, 0), 'claude')
  assert.equal(spillProvider(cfg, state, 'claude', { claude: 4 }, 0), 'codex')
  assert.equal(spillProvider(cfg, state, 'claude', { claude: 4, codex: 4 }, 0), 'claude')

  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  for (const [id, title] of [['SRI-1', 'One'], ['SRI-2', 'Two']]) d.world.addIssue(id, title, { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  d.cfg.providers.maxPerProvider = 1
  const tick = (id: string) => conductTick(d, id, true, { readTokens: () => null, readBackground: () => [], sleep: () => {}, providers: () => state })
  for (const id of ['SRI-1', 'SRI-2']) {
    const r = startTicket(d, id)
    d.world.agents.push({ state: 'done', worktreeId: `repo-1::${d.world.wtRoot}/${id.toLowerCase()}`, terminalHandle: r.agentTerminal!, sessionId: id })
    tick(id)
  }
  assert.deepEqual(['SRI-1', 'SRI-2'].map((id) => d.store.getTicket(id)!.launch!.provider), ['claude', 'codex'])
  assert.equal(d.store.getDoc<{ provider: string }>('rotation')!.provider, 'claude', 'overflow does not advance the cycle')
})

test('a replan archives unfinished tickets, never done ones, and rewires the tree', async () => {
  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'Old', { project: { id: 'p1' } })
  d.world.addIssue('SRI-2', 'Waits', { project: { id: 'p1' } })
  d.world.addIssue('SRI-3', 'Finished', { project: { id: 'p1' } })
  d.linear.addBlockedBy('SRI-2', 'SRI-1')
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  const out: string[] = []
  const io = { env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s) }
  const run = (...a: string[]) => runCli(a, d, io, { spawn: () => 0 } as never)
  const old = startTicket(d, 'SRI-1')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', prUrl: 'https://x/pr/1' }))
  const file = join(tmp(), 'replan.json')
  const plan = { projectId: 'p1', summary: 's', tickets: [{ key: 'new-one', title: 'New', description: 'd', acceptance: ['a'], dependsOn: [] }], cancel: ['SRI-1'], replaces: { 'SRI-1': 'new-one' } }
  assert.throws(() => validatePlan({ ...plan, cancel: [], replaces: { 'SRI-9': 'nope' } }), /must also be listed[\s\S]*unknown ticket nope/)

  d.world.issues['SRI-3'].state = { name: 'Done', type: 'completed' }
  writeFileSync(file, JSON.stringify({ ...plan, cancel: ['SRI-3'], replaces: undefined }))
  await assert.rejects(run('plan', 'apply', file), /cannot cancel finished/)

  writeFileSync(file, JSON.stringify(plan))
  assert.equal(await run('plan', 'apply', file), 0)
  const rec = d.store.getTicket('SRI-1')!
  assert.deepEqual([rec.status, rec.agentTerminal, rec.worktreePath], ['closed', undefined, old.worktreePath])
  assert.equal(d.world.terminals[old.agentTerminal!].alive, false)
  const tickets = projectView(d, 'p1').tickets
  const added = tickets.find((t) => t.title === 'New')!
  assert.deepEqual(tickets.find((t) => t.id === 'SRI-2')!.blockedBy.sort(), ['SRI-1', added.id].sort())
  assert.equal(tickets.find((t) => t.id === 'SRI-2')!.status, 'blocked')
  assert.equal(await run('plan', 'apply', file), 0, 're-applying changes nothing')

  // archiving: unknown or already archived is a no-op, done is refused, a vanished pane is fine
  archiveTicket(d, 'SRI-9')
  archiveTicket(d, 'SRI-1')
  d.store.upsertTicket('SRI-3', () => ({ identifier: 'SRI-3', projectId: 'p1', title: 'F', stages: {}, status: 'done' }))
  assert.throws(() => archiveTicket(d, 'SRI-3'), /never redoes/)
  d.world.addIssue('SRI-4', 'Stray')
  d.store.upsertTicket('SRI-4', () => ({ identifier: 'SRI-4', projectId: 'p1', title: 'G', stages: {}, status: 'running', agentTerminal: 'gone', worktreeSelector: 'path:/nope' }))
  const failing = { ...d, orca: Object.assign(Object.create(d.orca), { closeTerminal: () => { throw new Error('gone') }, setWorkspace: () => { throw new Error('gone') } }) }
  archiveTicket(failing, 'SRI-4')
  assert.equal(d.store.getTicket('SRI-4')!.status, 'closed')

  // hand-made tickets join a tree
  d.world.addIssue('SRI-20', 'By hand')
  assert.equal(await run('project', 'add', 'p1', 'SRI-20'), 0)
  assert.ok(projectView(d, 'p1').tickets.some((t) => t.id === 'SRI-20'))
  d.store.putProject({ ...d.store.getProject('p1')!, id: 'local-x' })
  assert.equal(await run('project', 'add', 'local-x', 'SRI-20'), 0)
  assert.equal(d.store.listTickets('local-x').length, 1)
  await assert.rejects(run('project', 'add', 'nope', 'SRI-20'), /unknown project/)
  await assert.rejects(run('project', 'add', 'p1'), /missing ticket/)
})
