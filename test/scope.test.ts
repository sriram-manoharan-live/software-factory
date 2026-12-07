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
