import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import type { RunResult } from '../src/exec.ts'
import { bootstrapProject, markPlanned, projectView } from '../src/factory.ts'
import { launchProjectQa, parseQaReport, postProjectQa, qaMarkdown, type ProjectQaReport } from '../src/projectqa.ts'
import { advance, startProject } from '../src/projectrun.ts'
import { api, ViewCache } from '../src/server.ts'
import { makeDeps, tmp } from './fake.ts'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })

function seeded() {
  const d = makeDeps()
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  // uploads to the recordings branch succeed
  d.world.fail = (c) => (c.cmd === 'gh' && c.args.some((a) => a.startsWith('repos/')) ? ok('abc\n') : null)
  return d
}

const report = (over: Partial<ProjectQaReport> = {}): ProjectQaReport => ({
  passed: 2,
  failed: 0,
  summary: 'Both flows work.',
  scenarios: [
    { name: 'Fill | review', result: 'pass', expected: 'stops at\nreview', actual: 'stopped', evidence: ['/tmp/a/review.png', 'missing.png'] },
    { name: 'Code from inbox', result: 'pass', evidence: ['flow.webm'] }
  ],
  ...over
})

test('final QA: launched in the project repo once, as a helper terminal; not twice while it runs', () => {
  const d = seeded()
  const term = launchProjectQa(d, 'p1')
  const t = d.world.terminals[term]
  assert.equal(t.title, 'Final QA: Demo')
  assert.match(t.command, /--model \S+ --permission-mode \S+ '\/sf-project-qa p1'$/)
  const p = d.store.getProject('p1')!
  assert.ok(p.helperTerminals!.includes(term))
  assert.equal(p.run!.qa!.state, 'running')
  assert.equal(p.run!.log.at(-1)!.kind, 'qa')
  assert.throws(() => launchProjectQa(d, 'p1'), /already running/)
  // its pane is gone: it can start again
  d.world.terminals[term].alive = false
  assert.notEqual(launchProjectQa(d, 'p1'), term)
  assert.throws(() => launchProjectQa(d, 'nope'), /unknown project/)
  d.store.updateProject('p1', (x) => ({ ...x, localPath: undefined }))
  assert.throws(() => launchProjectQa(d, 'p1'), /no local repo/)
})

test('final QA: report shape is checked', () => {
  assert.throws(() => parseQaReport(null), /JSON object/)
  assert.throws(() => parseQaReport({ passed: 1.5, failed: 0 }), /integer/)
  assert.throws(() => parseQaReport({ passed: 1, failed: 0, summary: ' ' }), /summary/)
  assert.throws(() => parseQaReport({ passed: 1, failed: 0, summary: 's', scenarios: [] }), /scenarios/)
  assert.throws(() => parseQaReport({ passed: 1, failed: 0, summary: 's', scenarios: [{ name: 'x', result: 'maybe' }] }), /result/)
  assert.throws(() => parseQaReport({ passed: 1, failed: 0, summary: 's', scenarios: [null] }), /name/)
  assert.deepEqual(parseQaReport(report()), report())
})

test('final QA: markdown lists scenarios, evidence links, videos, screenshots, other files and details', () => {
  const d = seeded()
  const p = d.store.getProject('p1')!
  const assets = [
    { name: 'review.png', url: 'https://g/review.png' },
    { name: 'flow.webm', url: 'https://g/flow.webm' },
    { name: 'steps.log', url: 'https://g/steps.log' }
  ]
  const md = qaMarkdown({ ...p, run: { state: 'done', runs: 3, log: [] } }, report({ details: ' setup notes ' }), assets)
  assert.match(md, /^## Final QA \(run 3\): ✅ PASS\n\n\*\*2 passed, 0 failed\*\* across 2 scenarios\./)
  assert.ok(md.includes('| 1 | Fill \\| review | ✅ pass | stops at review | stopped | [review.png](https://g/review.png), missing.png |'))
  assert.ok(md.includes('| 2 | Code from inbox | ✅ pass |  |  | [flow.webm](https://g/flow.webm) |'))
  assert.ok(md.includes('### Videos\n\n- [flow.webm](https://g/flow.webm)'))
  assert.ok(md.includes('### Screenshots\n\n- [review.png](https://g/review.png)'))
  assert.ok(md.includes('### Other files\n\n- [steps.log](https://g/steps.log)'))
  assert.ok(md.endsWith('<details><summary>Details</summary>\n\nsetup notes\n\n</details>'))
  const bare = qaMarkdown(p, report({ failed: 1, scenarios: [{ name: 'x', result: 'fail' }] }), [])
  assert.match(bare, /^## Final QA: ❌ FAIL/)
  assert.ok(!bare.includes('###') && !bare.includes('<details>'))
})

test('final QA: results posted to the summary ticket with uploads and video attachments', () => {
  const d = seeded()
  launchProjectQa(d, 'p1')
  const dir = tmp()
  const files = ['review.png', 'flow.webm'].map((n) => {
    writeFileSync(join(dir, n), 'x')
    return join(dir, n)
  })
  const qa = postProjectQa(d, 'p1', report(), files)
  assert.equal(qa.state, 'passed')
  assert.equal(qa.assets!.length, 2)
  assert.ok(qa.terminal && qa.finishedAt !== undefined)
  const issue = d.world.issues[qa.ticket!]
  assert.match(issue.comments.at(-1)!, /^## Final QA: ✅ PASS/)
  assert.deepEqual(issue.attachments, [qa.assets![1].url])
  assert.equal(d.store.getProject('p1')!.run!.log.at(-1)!.message, 'final QA passed: 2 passed, 0 failed')

  // no files, a failure, no earlier launch; a failing attach does not stop the post
  const fresh = seeded()
  const failing = fresh.world.fail
  fresh.world.fail = (c) => (c.args[1] === 'attach' ? { code: 1, stdout: '', stderr: 'nope' } : failing!(c))
  const q2 = postProjectQa(fresh, 'p1', report({ passed: 1, failed: 1 }), [])
  assert.equal(q2.state, 'failed')
  assert.equal(q2.terminal, undefined)
  assert.deepEqual(q2.assets, [])
  const vid = join(tmp(), 'v.mp4')
  writeFileSync(vid, 'x')
  assert.equal(postProjectQa(fresh, 'p1', report(), [vid]).assets!.length, 1)
  assert.throws(() => postProjectQa(fresh, 'nope', report(), []), /unknown project/)
})

test('final QA: starts when a run finishes (when enabled); a launch failure is logged', () => {
  const d = seeded()
  d.world.addIssue('SRI-1', 'Only', { project: { id: 'p1' } })
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  d.world.issues['SRI-1'].state = { name: 'Done', type: 'completed' }
  d.store.updateProject('p1', (x) => ({ ...x, localPath: undefined }))
  advance(d, projectView(d, 'p1'))
  assert.match(d.store.getProject('p1')!.run!.log.at(-1)!.message, /^final QA could not start: .*no local repo/)
  const off = seeded()
  off.cfg.pipeline.finalQa = false
  off.world.addIssue('SRI-1', 'Only', { project: { id: 'p1' } })
  markPlanned(off, 'p1')
  startProject(off, 'p1')
  off.world.issues['SRI-1'].state = { name: 'Done', type: 'completed' }
  advance(off, projectView(off, 'p1'))
  assert.equal(off.store.getProject('p1')!.run!.qa, undefined)
})

test('final QA: stops after finalQaMaxRounds rounds', () => {
  const d = seeded()
  d.cfg.pipeline.finalQaMaxRounds = 1
  d.world.addIssue('SRI-1', 'Only', { project: { id: 'p1' } })
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  d.world.issues['SRI-1'].state = { name: 'Done', type: 'completed' }
  advance(d, projectView(d, 'p1'))
  assert.equal(d.store.getProject('p1')!.run!.qa!.state, 'running')
  startProject(d, 'p1')
  advance(d, projectView(d, 'p1'))
  assert.match(d.store.getProject('p1')!.run!.log.at(-1)!.message, /^final QA stopped after 1 rounds/)
})

test('final QA: cli and Action Center route', async () => {
  const d = seeded()
  const out: string[] = []
  const run = (...a: string[]) => runCli(a, d, { out: (s) => out.push(s), err: (s) => out.push(s), env: {} }, { listen: () => {}, spawn: () => 0 })
  assert.equal(await run('project', 'qa', 'p1'), 0)
  assert.match(out.at(-1)!, /^final QA agent opened in Orca terminal /)
  const dir = tmp()
  const file = join(dir, 'qa.json')
  const shot = join(dir, 'shot.png')
  writeFileSync(shot, 'x')
  writeFileSync(file, JSON.stringify(report()))
  assert.equal(await run('project', 'qa-report', 'p1', file, shot), 0)
  assert.match(out.at(-1)!, /^final QA passed: 2 passed, 0 failed; posted to SRI-\d+\n  https:\/\/github.com\/.*shot.png$/)
  writeFileSync(file, JSON.stringify(report({ failed: 1 })))
  assert.equal(await run('project', 'qa-report', 'p1', file), 2)
  assert.match(out.at(-1)!, /^final QA failed: 2 passed, 1 failed; posted to SRI-\d+$/)
  d.store.updateProject('p1', (x) => ({ ...x, run: { ...x.run!, qa: undefined } }))
  const r = api(d, new ViewCache(0), 'POST', '/api/projects/p1/qa', {})
  assert.equal(r.status, 200)
  assert.match((r.body as { terminal: string }).terminal, /^term/)
})
