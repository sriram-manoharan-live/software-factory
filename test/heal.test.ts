import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { bootstrapProject, markPlanned } from '../src/factory.ts'
import { appendLog, healingPlanned, interactionLog, logFile, logFiles, planHealing, purgeLogs, recordInteraction, redact, workOnHealing } from '../src/heal.ts'
import { api, ViewCache } from '../src/server.ts'
import { makeDeps } from './fake.ts'

function seeded() {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  return d
}

test('self-healing: run events are logged to a file; plan opens a helper agent once', () => {
  const d = seeded()
  assert.deepEqual(logFiles(d, 'p1'), [])
  appendLog(d, 'p1', 'stage-fail', 'SRI-1 qa: boom\nline two')
  assert.match(readFileSync(logFile(d, 'p1'), 'utf8'), /stage-fail +SRI-1 qa: boom ⏎ line two\n$/)
  const term = planHealing(d, 'p1')
  assert.match(d.world.terminals[term].command, /'\/sf-heal p1'$/)
  assert.equal(d.store.getProject('p1')!.heal!.state, 'planning')
  assert.throws(() => planHealing(d, 'p1'), /already being planned/)
  assert.throws(() => planHealing(d, 'nope'), /unknown project/)
  d.store.updateProject('p1', (p) => ({ ...p, localPath: undefined, heal: undefined }))
  assert.throws(() => planHealing(d, 'p1'), /no local repo/)
})

test('self-healing: fixing needs tickets, starts a run and purges the logs', () => {
  const d = seeded()
  appendLog(d, 'p1', 'x', 'y')
  assert.throws(() => workOnHealing(d, 'p1'), /plan healing first/)
  assert.equal(healingPlanned(d, 'p1', []).state, 'clean')
  assert.equal(healingPlanned(d, 'p1', ['SRI-9'], 'fix it').state, 'planned')
  const r = workOnHealing(d, 'p1')
  assert.equal(r.purged, 1)
  assert.equal(d.store.getProject('p1')!.heal!.state, 'fixing')
  assert.equal(d.store.getProject('p1')!.run!.state, 'running')
  // the run's own start and the fix note were logged after the purge
  assert.match(readFileSync(logFile(d, 'p1'), 'utf8'), /fixing SRI-9/)
  assert.throws(() => workOnHealing(d, 'p1'), /already running/)
  assert.equal(purgeLogs(d, 'p1'), 1)
  assert.equal(existsSync(logFile(d, 'p1')), false)
  assert.equal(purgeLogs(d, 'p1'), 0)
  assert.throws(() => purgeLogs(d, 'nope'), /unknown project/)
})

test('self-healing: logging never breaks a run', () => {
  const d = seeded()
  d.cfg.home = '/dev/null/nope'
  appendLog(d, 'p1', 'x', 'y')
})

test('self-healing: cli and Action Center routes', async () => {
  const d = seeded()
  const out: string[] = []
  const run = (...a: string[]) => runCli(a, d, { out: (s) => out.push(s), err: (s) => out.push(s), env: {} }, { listen: () => {}, spawn: () => 0 })
  assert.equal(await run('heal', 'logs', 'p1'), 0)
  assert.equal(out.at(-1), 'no logs yet')
  appendLog(d, 'p1', 'x', 'y')
  await run('heal', 'logs', 'p1')
  assert.match(out.at(-1)!, /run\.log$/)
  assert.equal(await run('heal', 'plan', 'p1'), 0)
  assert.match(out.at(-1)!, /^healing planner opened/)
  assert.equal(await run('heal', 'done', 'p1'), 0)
  assert.equal(out.at(-1), 'nothing to fix')
  assert.equal(await run('heal', 'done', 'p1', 'SRI-9', '--note', 'bug'), 0)
  assert.equal(out.at(-1), 'healing planned: SRI-9')
  assert.equal(await run('heal', 'fix', 'p1'), 0)
  assert.match(out.at(-1)!, /^fixing healing tickets \(run 1\); purged 1/)
  assert.equal(await run('heal', 'purge', 'p1'), 0)
  assert.equal(out.at(-1), 'purged 1 log file(s)')
  await assert.rejects(run('heal', 'bogus', 'p1'), /usage: sf heal/)

  const d2 = seeded()
  const cache = new ViewCache(0)
  const planned = api(d2, cache, 'POST', '/api/projects/p1/heal-plan', {})
  assert.match((planned.body as { terminal: string }).terminal, /./)
  healingPlanned(d2, 'p1', ['SRI-9'])
  const fixed = api(d2, cache, 'POST', '/api/projects/p1/heal-fix', {})
  assert.equal(fixed.status, 200)
})

test('interaction log: events are redacted JSON lines in the repo, read and purged with the factory logs', () => {
  const d = seeded()
  const file = recordInteraction(d, 'p1', { source: 'client', kind: 'js-error', route: '/projects?q=jane@example.com', action: 'click Save for jane@example.com', message: 'TypeError at save for jane@example.com, phone +1 555 0142 7319' })!
  assert.equal(file, interactionLog(d, 'p1'))
  assert.match(file, /\.sf\/logs\/interactions\.jsonl$/)
  const e = JSON.parse(readFileSync(file, 'utf8').trim())
  assert.equal(e.route, '/projects')
  assert.equal(e.action, 'click Save for [email]')
  assert.equal(e.message, 'TypeError at save for [email], phone +[number]')
  assert.match(e.at, /^\d{4}-/)
  recordInteraction(d, 'p1', { source: 'qa', kind: 'ui-step', message: 'no route or action' })
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2)
  assert.deepEqual(logFiles(d, 'p1'), [file])
  appendLog(d, 'p1', 'x', 'y')
  assert.equal(logFiles(d, 'p1').length, 2)
  assert.equal(purgeLogs(d, 'p1'), 2)
  assert.equal(existsSync(file), false)
  assert.equal(redact('x'.repeat(3000)).length, 2000)
})

test('interaction log: a project without a repo records nothing, and a write failure never throws', () => {
  const d = seeded()
  d.store.updateProject('p1', (p) => ({ ...p, localPath: undefined }))
  assert.equal(recordInteraction(d, 'p1', { source: 'qa', kind: 'k', message: 'm' }), null)
  assert.equal(interactionLog(d, 'p1'), null)
  assert.equal(purgeLogs(d, 'p1'), 0)
  d.store.updateProject('p1', (p) => ({ ...p, localPath: '/dev/null/nope' }))
  assert.equal(recordInteraction(d, 'p1', { source: 'qa', kind: 'k', message: 'm' }), '/dev/null/nope/.sf/logs/interactions.jsonl')
})

test('interaction log: sf heal record', async () => {
  const d = seeded()
  const out: string[] = []
  const run = (...a: string[]) => runCli(a, d, { out: (s) => out.push(s), err: (s) => out.push(s), env: {} }, { listen: () => {}, spawn: () => 0 })
  await assert.rejects(run('heal', 'record', 'p1'), /usage: sf heal record/)
  assert.equal(await run('heal', 'record', 'p1', '--message', 'Save button did nothing', '--route', '/projects', '--action', 'click Save'), 0)
  assert.match(out.at(-1)!, /^recorded in .*interactions\.jsonl$/)
  const e = JSON.parse(readFileSync(interactionLog(d, 'p1')!, 'utf8').trim())
  assert.deepEqual([e.source, e.kind, e.route, e.action], ['qa', 'ui-step', '/projects', 'click Save'])
  assert.equal(await run('heal', 'record', 'p1', '--message', 'm', '--source', 'test', '--kind', 'console-error'), 0)
  assert.equal(await run('heal', 'record', 'p1', '--message', 'm', '--source', 'client'), 0)
  assert.equal(await run('heal', 'record', 'p1', '--message', 'm', '--source', 'server'), 0)
  const kinds = readFileSync(interactionLog(d, 'p1')!, 'utf8').trim().split('\n').map((l) => JSON.parse(l).source)
  assert.deepEqual(kinds, ['qa', 'test', 'client', 'server'])
  d.store.updateProject('p1', (p) => ({ ...p, localPath: undefined }))
  await run('heal', 'record', 'p1', '--message', 'm')
  assert.equal(out.at(-1), 'project has no local repo; nothing recorded')
})
