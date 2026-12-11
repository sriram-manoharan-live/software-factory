import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { projectDocs } from '../src/docs.ts'
import { bootstrapProject } from '../src/factory.ts'
import { progressPath, writeProgress } from '../src/progress.ts'
import { superviseTick } from '../src/supervisor.ts'
import { makeDeps, tmp } from './fake.ts'

test('marker files say where the project and each ticket stand', () => {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  assert.equal(writeProgress(d, 'p1'), null, 'no tree yet')
  assert.equal(writeProgress(d, 'missing'), null)
  assert.match(progressPath(d, 'missing'), /progress\/missing\/PROJECT\.md$/)
  const base = { projectId: 'p1', title: 'T', url: 'u', estimate: 1, labels: [], stages: {}, createdAt: 1, updatedAt: 1 }
  const put = (identifier: string, extra: object) => d.store.upsertTicket(identifier, () => ({ ...base, identifier, ...extra }) as never)
  put('SRI-1', { status: 'done', stage: 'merge', launch: { provider: 'codex', seq: 1 }, prUrl: 'https://pr/1', worktreePath: '/w', history: [{ at: 1, stage: 'merge', event: 'done', note: 'merged' }] })
  put('SRI-2', { status: 'needs_input', stage: 'implement', launch: { seq: 1 }, stages: { plan: { status: 'done' } }, history: [{ at: 1, stage: null, event: 'switch', note: 'moved' }] })
  put('SRI-5', { status: 'running', title: 'Starting' })
  d.store.updateProject('p1', (p) => ({ ...p, localPath: tmp('sf-p-'), run: { state: 'running', runs: 1, log: [] }, tree: { levels: [['SRI-1'], ['SRI-2', 'SRI-3', 'SRI-5'], ['SRI-4']], blockedBy: { 'SRI-1': [], 'SRI-2': ['SRI-1'], 'SRI-3': ['SRI-1'], 'SRI-4': ['SRI-2'] }, titles: { 'SRI-1': 'One' } } }))
  superviseTick(d, { now: () => 1, readRateLimit: () => null, readCodexLimit: () => null })
  const project = readFileSync(progressPath(d, 'p1'), 'utf8')
  assert.match(project, /1 of 5 done\*\* · 2 in progress · 1 ready · 1 waiting/)
  assert.match(project, /\[x\] SRI-1 One — done/)
  assert.match(project, /SRI-2 T — needs input at Implement/)
  assert.match(project, /SRI-3 {2}— ready to start/)
  assert.match(project, /SRI-4 {2}— waiting on SRI-2/)
  assert.match(project, /SRI-5 Starting — running at start-up/)
  assert.match(readFileSync(progressPath(d, 'p1', 'SRI-1'), 'utf8'), /Agent: Codex[\s\S]*Pull request: https:\/\/pr\/1[\s\S]*Last note: merge: merged/)
  assert.match(readFileSync(progressPath(d, 'p1', 'SRI-2'), 'utf8'), /\[x\] Plan[\s\S]*/)
  assert.match(readFileSync(progressPath(d, 'p1', 'SRI-4'), 'utf8'), /\(not started\)/)
  assert.equal(projectDocs({ ...d, run: () => ({ code: 1, stdout: '', stderr: '' }) }, 'p1')[0].title, 'Where it stands')

  // a project with no titles or run state saved still gets a marker
  d.store.updateProject('p1', (p) => ({ ...p, run: undefined, tree: { levels: [['SRI-9']], blockedBy: {} } }))
  assert.match(readFileSync(writeProgress(d, 'p1')!, 'utf8'), /Run: not started[\s\S]*SRI-9 {2}— ready to start/)
})

test('a marker that cannot be written is reported, and the tick carries on', () => {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  d.store.updateProject('p1', (p) => ({ ...p, run: { state: 'paused', runs: 1, log: [] }, tree: { levels: [['SRI-1']], blockedBy: {} } }))
  writeFileSync(join(d.store.root, 'progress'), 'in the way')
  const r = superviseTick(d, { now: () => 1, readRateLimit: () => null, readCodexLimit: () => null })
  assert.ok(r.events.some((e) => e.kind === 'error' && e.project === 'p1'))
})
