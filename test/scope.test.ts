import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { bootstrapProject } from '../src/factory.ts'
import { chunk, postScope, startPlanning, startScoping } from '../src/scope.ts'
import { makeDeps, tmp } from './fake.ts'

function seeded() {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  return d
}

test('chunk splits long markdown on line boundaries', () => {
  assert.deepEqual(chunk('a\nb\nc', 3), ['a\nb', 'c'])
  assert.deepEqual(chunk('short'), ['short'])
  assert.deepEqual(chunk(''), [])
  assert.deepEqual(chunk('x'.repeat(10), 4), ['xxxx'], 'an over-long line is cut')
})

test('scoping: agent launch, posting to the summary ticket (split when long), planner hand-off', () => {
  const d = seeded()
  const h = startScoping(d, 'p1')
  assert.match(d.world.terminals[h].command, /^claude --model claude-opus-5-5 --effort high --permission-mode auto '\/sf-project-scope p1'$/)
  assert.equal(d.store.getProject('p1')!.scope!.state, 'scoping')
  const f = join(tmp(), 'scope.md')
  writeFileSync(f, '# Demo — scope\n## Requirements\nR1 …\n## References\n[1] Spec — https://example.com\n')
  const r = postScope(d, 'p1', f)
  assert.equal(r.parts, 1)
  assert.match(d.world.issues[r.ticket].comments.at(-1)!, /^## Project scope\n\n# Demo — scope[\s\S]*\[1\] Spec — https:\/\/example.com$/)
  assert.deepEqual([d.store.getProject('p1')!.scope!.state, d.store.getProject('p1')!.scope!.chars], ['scoped', 80])
  writeFileSync(f, Array.from({ length: 3000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n'))
  const long = postScope(d, 'p1', f)
  assert.equal(long.parts, 4)
  assert.match(d.world.issues[long.ticket].comments.at(-4)!, /^## Project scope \(1\/4\)/)
  writeFileSync(f, '  \n')
  assert.throws(() => postScope(d, 'p1', f), /is empty/)
  const p = startPlanning(d, 'p1')
  assert.match(d.world.terminals[p].command, /--model claude-opus-5-5 --permission-mode auto '\/sf-plan-project p1'$/)
  assert.equal(d.world.terminals[p].title, 'Plan: Demo')
  assert.throws(() => startScoping(d, 'nope'), /unknown project/)
  d.store.updateProject('p1', (x) => ({ ...x, localPath: undefined }))
  assert.throws(() => startPlanning(d, 'p1'), /no local repo/)

  // with scoping turned off, bootstrap opens the planner directly
  const off = makeDeps({ cfg: { scoping: { enabled: false, model: 'm', effort: 'high' } } })
  off.world.projects.push({ id: 'p2', name: 'Two', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(off, { id: 'p2', name: 'Two', statusType: 'started' })
  assert.match(Object.values(off.world.terminals)[0].command, /'\/sf-plan-project p2'$/)
})

test('cli: sf project scope / scope-post / plan', async () => {
  const d = seeded()
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: () => {}, env: {} }
  const run = (...a: string[]) => runCli(a, d, io, { listen: () => {}, spawn: () => 0 })
  await run('project', 'scope', 'p1')
  assert.match(out.at(-1)!, /^scoping agent \(claude-opus-5-5, effort high\) opened in Orca terminal term_\d+$/)
  const f = join(tmp(), 's.md')
  writeFileSync(f, 'scope')
  await run('project', 'scope-post', 'p1', f)
  assert.match(out.at(-1)!, /^scope posted to SRI-\d+$/)
  writeFileSync(f, Array.from({ length: 2000 }, () => 'y'.repeat(50)).join('\n'))
  await run('project', 'scope-post', 'p1', f)
  assert.match(out.at(-1)!, /in 3 parts$/)
  await run('project', 'plan', 'p1')
  assert.match(out.at(-1)!, /^planner opened in Orca terminal term_\d+$/)
  await assert.rejects(run('project', 'scope-post', 'p1'), /missing scope.md/)
})

test('folder-trust prompt: Enter only on "Yes", otherwise move down; supervisor answers helper terminals', async () => {
  const { trustKey, acceptTrust } = await import('../src/conductor.ts')
  const { superviseTick } = await import('../src/supervisor.ts')
  const { replanProject } = await import('../src/projectrun.ts')
  const noDefault = [' ⚠ This folder pre-approves 12 tool permissions', ' ❯ No, exit', '   Yes, I trust this folder', ' Enter to confirm'].join('\n')
  const yesSelected = [' ⚠ This folder pre-approves 12 tool permissions', '   No, exit', ' ❯ Yes, I trust this folder'].join('\n')
  assert.equal(trustKey(noDefault), '\x1b[B', 'never confirm "No, exit"')
  assert.equal(trustKey(yesSelected), '\r')
  assert.equal(trustKey('❯ 1. Yes, I trust this folder\n  2. No, exit'), '\r')
  assert.equal(trustKey('Yes, I trust this folder (no cursor drawn)'), '\x1b[B')
  assert.equal(trustKey('normal screen'), null)
  // Codex's variant
  assert.equal(trustKey('  Trust this folder?\n› 1. Trust and continue\n  2. Back to Agent Command Center'), '\r')
  assert.equal(trustKey('  Trust this folder?\n  1. Trust and continue\n› 2. Back to Agent Command Center'), '\x1b[B')

  const d = seeded()
  const scope = startScoping(d, 'p1')
  const plan = startPlanning(d, 'p1')
  const p = d.store.getProject('p1')!
  p.localPath = p.localPath ?? '/x'
  const replan = replanProject(d, 'p1').terminal
  assert.deepEqual(d.store.getProject('p1')!.helperTerminals, [scope, plan, replan])
  // a dead helper is skipped; a live one on the prompt gets its key; no prompt → nothing
  d.world.terminals[scope].screen = noDefault
  d.world.terminals[plan].screen = yesSelected
  d.world.terminals[replan].alive = false
  const r = superviseTick(d, { now: () => 1, readRateLimit: () => null, readApiError: () => null, pidAlive: () => true })
  assert.deepEqual(d.world.sentTo(scope).at(-1), '\x1b[B')
  assert.deepEqual(d.world.sentTo(plan).at(-1), '\r')
  assert.deepEqual(r.events.filter((e) => e.kind === 'trusted-folder').map((e) => e.message.split(' in ')[1]), [scope, plan])
  d.world.terminals[scope].screen = 'working…'
  assert.equal(acceptTrust(d, scope), false)
  // the helper list keeps the last 10
  for (let i = 0; i < 12; i++) startPlanning(d, 'p1')
  assert.equal(d.store.getProject('p1')!.helperTerminals!.length, 10)
})

test('usage-reset prompt: helper and ticket agents get Enter after a rate-limit wait', async () => {
  const { unblockKey, acceptTrust } = await import('../src/conductor.ts')
  const { superviseTick } = await import('../src/supervisor.ts')
  const reset = ['∷ Usage limit has reset · Press enter to continue', '❯', '  ⚠ Your usage limit has reset', '    Press enter to continue'].join('\n')
  assert.equal(unblockKey(reset), '\r')
  assert.equal(unblockKey(' ❯ No, exit\n   Yes, I trust this folder'), '\x1b[B', 'trust prompt still wins')
  assert.equal(unblockKey('∷ Usage limit reached · set to continue automatically at 1:10pm'), null, 'still waiting: nothing to press')

  const d = seeded()
  const scope = startScoping(d, 'p1')
  d.world.terminals[scope].screen = reset
  assert.equal(acceptTrust(d, scope), true)
  assert.equal(d.world.sentTo(scope).at(-1), '\r')

  const agent = d.orca.createTerminal('path:/x', 'SRI-1', 'claude', true)
  const idle = d.orca.createTerminal('path:/x', 'SRI-2', 'claude', true)
  d.store.upsertTicket('SRI-1', () => ({ identifier: 'SRI-1', projectId: 'p1', title: 't', stages: {}, status: 'running', agentTerminal: agent }))
  d.store.upsertTicket('SRI-2', () => ({ identifier: 'SRI-2', projectId: 'p1', title: 't', stages: {}, status: 'running', agentTerminal: idle }))
  d.world.terminals[agent].screen = reset
  d.world.terminals[idle].screen = 'working…'
  d.world.terminals[scope].screen = 'working…'
  const r = superviseTick(d, { now: () => 1, readRateLimit: () => null, readApiError: () => null, pidAlive: () => true })
  assert.equal(d.world.sentTo(agent).at(-1), '\r')
  assert.ok(!d.world.sentTo(idle).includes('\r'))
  assert.deepEqual(r.events.filter((e) => e.kind === 'resumed').map((e) => e.ticket), ['SRI-1'])
})
