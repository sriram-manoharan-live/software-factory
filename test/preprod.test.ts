import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bootstrapProject, markPlanned } from '../src/factory.ts'
import { healingPlanned } from '../src/heal.ts'
import { afterRun, launchPreprod, preprodDone, setLean } from '../src/preprod.ts'
import { advance, pauseProject, resumeProject, runOf, startProject } from '../src/projectrun.ts'
import { runCli } from '../src/cli.ts'
import { api, ViewCache } from '../src/server.ts'
import { makeDeps } from './fake.ts'

function seeded() {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  setLean(d, 'p1', true)
  return d
}

test('pre-prod: demand pauses a running project and resumes it when done', () => {
  const d = seeded()
  startProject(d, 'p1')
  const term = launchPreprod(d, 'p1', true)
  assert.match(d.world.terminals[term].command, /'\/sf-preprod p1'$/)
  assert.equal(runOf(d.store.getProject('p1')!).state, 'paused')
  assert.throws(() => launchPreprod(d, 'p1', true), /already running/)
  preprodDone(d, 'p1', 'all clean')
  assert.equal(d.store.getProject('p1')!.preprod!.state, 'done')
  assert.equal(runOf(d.store.getProject('p1')!).state, 'running')
  assert.throws(() => preprodDone(d, 'p1'), /no running pre-prod/)
})

test('pre-prod: after a lean run it goes pre-prod, then healing, then final QA', () => {
  const d = seeded()
  afterRun(d, 'p1')
  assert.equal(d.store.getProject('p1')!.preprod!.state, 'running')
  afterRun(d, 'p1') // already running: no second agent
  assert.equal(Object.values(d.world.terminals).filter((t) => /sf-preprod/.test(t.command)).length, 1)
  preprodDone(d, 'p1') // not demand: runs follow-up tickets in a new run
  assert.equal(runOf(d.store.getProject('p1')!).state, 'running')
  pauseProject(d, 'p1')
  afterRun(d, 'p1')
  assert.equal(d.store.getProject('p1')!.heal!.state, 'planning')
  healingPlanned(d, 'p1', ['SRI-9'])
  resumeProject(d, 'p1')
  d.store.updateProject('p1', (p) => ({ ...p, run: { ...p.run!, state: 'done' } }))
  afterRun(d, 'p1')
  assert.equal(d.store.getProject('p1')!.heal!.state, 'fixing')
  d.store.updateProject('p1', (p) => ({ ...p, run: { ...p.run!, state: 'done' } }))
  afterRun(d, 'p1')
  assert.equal(d.store.getProject('p1')!.run!.qa!.state, 'running')
})

test('pre-prod: a finished lean run opens pre-prod; failures and the QA round cap are logged', () => {
  const d = seeded()
  const view = { project: { id: 'p1' }, tickets: [], level: null, levels: [] } as unknown as Parameters<typeof advance>[1]
  startProject(d, 'p1')
  assert.deepEqual(advance(d, view), [])
  assert.equal(d.store.getProject('p1')!.preprod!.state, 'running')

  const broken = seeded()
  broken.store.updateProject('p1', (p) => ({ ...p, localPath: undefined }))
  startProject(broken, 'p1')
  advance(broken, view)
  assert.match(broken.store.getProject('p1')!.run!.log.at(-1)!.message, /post-run step could not start: .*no local repo/)

  const capped = seeded()
  startProject(capped, 'p1')
  capped.store.updateProject('p1', (p) => ({ ...p, preprod: { state: 'done', startedAt: 1 }, run: { ...p.run!, log: Array.from({ length: 5 }, () => ({ at: 1, kind: 'qa' as const, message: 'final QA started' })) } }))
  advance(capped, view)
  assert.match(capped.store.getProject('p1')!.run!.log.at(-1)!.message, /final QA stopped after 5 rounds/)
})

test('pre-prod: afterRun waits while healing is planned and skips QA when disabled', () => {
  const d = seeded()
  d.store.updateProject('p1', (p) => ({ ...p, preprod: { state: 'done', startedAt: 1 }, heal: { state: 'planning', at: 1 } }))
  afterRun(d, 'p1')
  assert.equal(d.store.getProject('p1')!.run?.qa, undefined)
  d.store.updateProject('p1', (p) => ({ ...p, heal: { state: 'clean', at: 1 } }))
  d.cfg.pipeline.finalQa = false
  afterRun(d, 'p1')
  assert.equal(d.store.getProject('p1')!.run?.qa, undefined)
})

test('pre-prod: cli and Action Center routes', async () => {
  const d = seeded()
  const out: string[] = []
  const run = (...a: string[]) => runCli(a, d, { out: (s) => out.push(s), err: (s) => out.push(s), env: {} }, { listen: () => {}, spawn: () => 0 })
  assert.equal(await run('preprod', 'lean', 'p1', 'off'), 0)
  assert.equal(out.at(-1), 'lean pipeline off')
  await run('preprod', 'lean', 'p1', 'on')
  assert.equal(out.at(-1), 'lean pipeline on')
  await run('preprod', 'start', 'p1')
  assert.match(out.at(-1)!, /^pre-prod ready agent opened/)
  await run('preprod', 'done', 'p1', '--note', 'ok')
  assert.equal(out.at(-1), 'pre-prod ready phase recorded as done')
  await assert.rejects(run('preprod', 'bogus', 'p1'), /usage: sf preprod/)
  // lean: heal done continues the post-run chain
  d.store.updateProject('p1', (p) => ({ ...p, run: { ...p.run!, state: 'done' } }))
  await run('heal', 'done', 'p1', 'SRI-9')
  assert.equal(d.store.getProject('p1')!.heal!.state, 'fixing')

  const d2 = seeded()
  const r = api(d2, new ViewCache(0), 'POST', '/api/projects/p1/prod-ready', {})
  assert.equal(r.status, 200)
})

test('pre-prod: a project that is not lean goes straight to final QA', () => {
  const d = seeded()
  setLean(d, 'p1', false)
  afterRun(d, 'p1')
  assert.equal(d.store.getProject('p1')!.run!.qa!.state, 'running')
  assert.equal(d.store.getProject('p1')!.preprod, undefined)
})

test('pre-prod: a pre-prod agent whose terminal died can be started again', () => {
  const d = seeded()
  const first = launchPreprod(d, 'p1')
  d.world.terminals[first].alive = false
  assert.notEqual(launchPreprod(d, 'p1'), first)
})

test('pre-prod: an unknown project is rejected', () => {
  const d = seeded()
  assert.throws(() => launchPreprod(d, 'nope'), /unknown project/)
})
