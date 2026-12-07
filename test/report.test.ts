import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { bootstrapProject, markPlanned } from '../src/factory.ts'
import { projectReport, runWindow } from '../src/report.ts'
import { makeDeps, tmp } from './fake.ts'

test('run window: start to finish, to the next start, or to now', () => {
  const log = [
    { at: 10, kind: 'started', message: 'run 1 started' },
    { at: 20, kind: 'finished', message: 'run 1 finished' },
    { at: 30, kind: 'started', message: 'run 2 started' },
    { at: 50, kind: 'started', message: 'run 3 started' }
  ]
  assert.deepEqual(runWindow(log, 1, 99), { from: 10, to: 20 })
  assert.deepEqual(runWindow(log, 2, 99), { from: 30, to: 50 })
  assert.deepEqual(runWindow(log, 3, 99), { from: 50, to: 99 })
  assert.equal(runWindow(log, 4, 99), null)
})

test('project report: run log, per-ticket stages with agents and durations, supervisor events', async () => {
  let now = Date.UTC(2026, 11, 7, 9, 0)
  const d = makeDeps({ now: () => now })
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  const at = (m: number) => Date.UTC(2026, 11, 7, 9, m)
  d.store.updateProject('p1', (p) => ({
    ...p,
    run: {
      state: 'done',
      runs: 2,
      log: [
        { at: at(0), kind: 'started', message: 'run 1 started' },
        { at: at(1), kind: 'finished', message: 'run 1 finished' },
        { at: at(9), kind: 'replan', message: 'planner opened: add x' },
        { at: at(10), kind: 'started', message: 'run 2 started' },
        { at: at(11), kind: 'paused', message: 'paused' },
        { at: at(12), kind: 'resumed', message: 'resumed' },
        { at: at(40), kind: 'finished', message: 'run 2 finished: all 2 tickets done' }
      ]
    }
  }))
  d.store.upsertTicket('SRI-2', () => ({
    identifier: 'SRI-2',
    projectId: 'p1',
    title: 'Docs | pipes',
    stages: {},
    status: 'done',
    prUrl: 'https://github.com/octo/demo/pull/9',
    history: [
      { at: at(13), stage: 'plan', event: 'start', model: 'claude-opus-5-5', provider: 'claude', run: 1 },
      { at: at(16), stage: 'plan', event: 'done', note: 'planned | ok\nline2', run: 1 },
      { at: at(17), stage: 'implement', event: 'switch', provider: 'codex', note: 'claude → codex', run: 1 },
      { at: at(17), stage: 'implement', event: 'start', run: 1 },
      { at: at(17), stage: 'implement', event: 'done', run: 1 },
      { at: at(18), stage: null, event: 'answer', note: '1. Yes', run: 1 },
      { at: at(19), stage: 'qa', event: 'start', model: 'claude-sonnet-5-5', run: 1 }
    ]
  }))
  d.store.upsertTicket('SRI-1', () => ({ identifier: 'SRI-1', projectId: 'p1', title: 'Old', stages: {}, status: 'done', history: [{ at: at(0), stage: 'plan', event: 'start', run: 1 }] }))
  d.store.upsertTicket('SRI-4', () => ({ identifier: 'SRI-4', projectId: 'p1', title: 'Never ran', stages: {}, status: 'ready' }))
  d.store.upsertTicket('SRI-3', () => ({ identifier: 'SRI-3', projectId: 'p1', title: 'Second', stages: {}, status: 'done', history: [{ at: at(20), stage: 'qa', event: 'fail', run: 1 }] }))
  d.store.putDoc('supervisor', { events: [{ at: at(14), kind: 'started', ticket: 'SRI-2', message: 'started SRI-2 (1/2)' }, { at: at(15), kind: 'paused', message: 'usage' }, { at: at(5), kind: 'started', ticket: 'SRI-1', message: 'old' }, { at: at(14), kind: 'started', ticket: 'SRI-9', message: 'other project' }] })
  now = at(41)
  const md = projectReport(d, 'p1')
  assert.match(md, /^## Demo — run 2 report\n\n2026-12-07 09:10:00 → 2026-12-07 09:40:00 UTC \(30m\) · state: done · 2 ticket\(s\) · repo https:\/\/github.com\/octo\/demo/)
  assert.match(md, /- 09:09:00 \*\*replan\*\* planner opened: add x\n- 09:10:00 \*\*started\*\* run 2 started\n- 09:11:00 \*\*paused\*\*/)
  assert.ok(!md.includes('run 1 started'))
  assert.match(md, /### SRI-2 · Docs \| pipes — done\n\nPR: https:\/\/github.com\/octo\/demo\/pull\/9\nAgents: claude\/opus-5-5, claude/)
  assert.match(md, /\| 09:16:00 \| Plan \| done \|  \| planned \\\| ok line2 \(3m\) \|/)
  assert.match(md, /\| 09:17:00 \| Implement \| switch \| codex \| claude → codex \|/)
  assert.match(md, /\| 09:17:00 \| Implement \| done \|  \|  \(<1m\) \|/)
  assert.match(md, /\| 09:18:00 \| - \| answer \|  \| 1\. Yes \|/)
  assert.match(md, /\| 09:19:00 \| Manual QA \| start \| claude sonnet-5-5 \|  \|/)
  assert.ok(!md.includes('Never ran'))
  assert.ok(md.indexOf('### SRI-2') < md.indexOf('### SRI-3'), 'tickets in the order they started')
  assert.match(md, /### SRI-3 · Second — done\n\n\n\| time/)
  assert.ok(!md.includes('### SRI-1 '))
  assert.match(md, /### Supervisor events\n\n- 09:15:00 \*\*paused\*\* usage\n- 09:14:00 \*\*started\*\* started SRI-2 \(1\/2\)\n/)
  assert.ok(!md.includes('other project'))
  // run 1 by number; extra markdown appended; no repo; no events
  d.store.putDoc('supervisor', {})
  d.store.updateProject('p1', (p) => ({ ...p, repo: undefined }))
  const r1 = projectReport(d, 'p1', 1, ['## Screens', '![x](y.png)'])
  assert.match(r1, /run 1 report\n\n.*\(1m\) · state: done · 1 ticket\(s\)\n/)
  assert.match(r1, /- none\n\n## Screens\n!\[x\]\(y\.png\)\n$/)
  assert.throws(() => projectReport(d, 'p1', 7), /has no run 7/)
  assert.throws(() => projectReport(d, 'nope'), /unknown project/)
  // a running project reports its live state; supervisor doc without events
  d.store.updateProject('p1', (p) => ({ ...p, run: { ...p.run!, state: 'running', log: p.run!.log.slice(0, 6) } }))
  d.store.putDoc('supervisor', { beat: 1 })
  assert.match(projectReport(d, 'p1'), /→ 2026-12-07 09:41:00 UTC \(31m\) · state: running/)

  // CLI: print, post to Linear, append a file
  d.world.addIssue('SRI-50', 'Test run')
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: () => {}, env: {} }
  const run = (...a: string[]) => runCli(a, d, io, { listen: () => {}, spawn: () => 0 })
  await run('project', 'report', 'p1', '--run', '2')
  assert.match(out.at(-1)!, /^## Demo — run 2 report/)
  const extra = join(tmp(), 'extra.md')
  writeFileSync(extra, '## Screens\n')
  await run('project', 'report', 'p1', '--post', 'SRI-50', '--append', extra)
  assert.equal(out.at(-1), 'posted run report to SRI-50')
  assert.match(d.world.issues['SRI-50'].comments.at(-1)!, /^## Demo — run 2 report[\s\S]*## Screens\n$/)
})
