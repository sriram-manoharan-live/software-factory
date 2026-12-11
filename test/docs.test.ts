import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { projectDocs } from '../src/docs.ts'
import { bootstrapProject, markPlanned, projectView } from '../src/factory.ts'
import { advance, startProject } from '../src/projectrun.ts'
import { api, ViewCache } from '../src/server.ts'
import { makeDeps, tmp } from './fake.ts'

test('project docs come from the base branch, else the local file; empty ones are left out', () => {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  const root = tmp('sf-docs-')
  mkdirSync(join(root, '.sf'))
  writeFileSync(join(root, '.sf/scope.md'), '# local scope')
  writeFileSync(join(root, 'CLAUDE.md'), '  \n')
  d.store.updateProject('p1', (p) => ({ ...p, localPath: root }))
  const offline = { ...d, run: () => ({ code: 1, stdout: '', stderr: '' }) }
  assert.deepEqual(projectDocs(offline, 'p1'), [{ path: '.sf/scope.md', title: 'Scope', text: '# local scope' }])
  const remote = { ...d, run: (_: string, args: string[]) => ({ code: args.at(-1) === 'origin/main:README.md' ? 0 : 1, stdout: '# merged readme', stderr: '' }) }
  assert.deepEqual(projectDocs(remote, 'p1').map((x) => x.title), ['Scope', 'README'])
  assert.equal((api(remote, new ViewCache(0), 'GET', '/api/projects/p1/docs', {}).body as { docs: unknown[] }).docs.length, 2)
  assert.deepEqual(projectDocs(d, 'missing'), [])
})

test('building a project view saves the dependency tree for the plugin', () => {
  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'Scaffold', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  advance(d, projectView(d, 'p1'))
  advance(d, projectView(d, 'p1'))
  assert.deepEqual(d.store.getProject('p1')!.tree, { levels: [['SRI-1']], blockedBy: { 'SRI-1': [] }, titles: { 'SRI-1': 'Scaffold' } })
  d.store.putDoc('rotation', { provider: 'codex' })
  assert.equal((api(d, new ViewCache(0), 'GET', '/api/supervisor', {}).body as { cycle: { current: string } }).cycle.current, 'codex')
})
