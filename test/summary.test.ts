import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import type { RunResult } from '../src/exec.ts'
import { bootstrapProject, markPlanned, projectView } from '../src/factory.ts'
import { advance, startProject } from '../src/projectrun.ts'
import { ensureSummaryTicket, postToSummary, recordRun, RECORDINGS_BRANCH, summaryTitle, uploadAssets } from '../src/summary.ts'
import { makeDeps, tmp, type Call } from './fake.ts'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const fail = (): RunResult => ({ code: 1, stdout: '', stderr: 'Not Found' })

function seeded(projectId = 'p1') {
  const d = makeDeps()
  d.world.projects.push({ id: projectId, name: 'Demo', url: 'u', description: 'd', state: 'started' })
  bootstrapProject(d, { id: projectId, name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  return d
}

test('summary ticket: created once, in the Linear project (not for local- projects), never worked', () => {
  const d = seeded()
  assert.equal(summaryTitle({ name: 'Demo' }), 'Demo: project summary & test recordings')
  const id = ensureSummaryTicket(d, 'p1')
  assert.equal(ensureSummaryTicket(d, 'p1'), id)
  const issue = d.world.issues[id]
  assert.equal(issue.title, 'Demo: project summary & test recordings')
  assert.deepEqual(issue.project, { id: 'p1' })
  assert.match(issue.description, /Not a work item[\s\S]*sf-recordings` branch of https:\/\/github.com\/octo\/demo/)
  assert.equal(d.store.getProject('p1')!.summaryTicket, id)
  assert.equal(postToSummary(d, 'p1', 'hello'), id)
  assert.deepEqual(issue.comments, ['hello'])
  assert.throws(() => ensureSummaryTicket(d, 'nope'), /unknown project/)

  // excluded from the dependency tree even though Linear lists it in the project
  d.world.addIssue('SRI-1', 'Real work', { project: { id: 'p1' } })
  markPlanned(d, 'p1')
  assert.deepEqual(projectView(d, 'p1').tickets.map((t) => t.id), ['SRI-1'])

  const local = seeded('local-x')
  const lid = ensureSummaryTicket(local, 'local-x')
  assert.equal(local.world.issues[lid].project, null)
  local.store.updateProject('local-x', (p) => ({ ...p, repo: undefined }))
  local.store.updateProject('local-x', (p) => ({ ...p, summaryTicket: undefined }))
  assert.doesNotMatch(local.world.issues[ensureSummaryTicket(local, 'local-x')].description, /github/)
})

test('assets go to the sf-recordings branch (created off main once) and are linked from the summary', () => {
  const d = seeded()
  const calls: Call[] = []
  let branchExists = false
  d.world.fail = (c) => {
    if (c.cmd !== 'gh') return null
    calls.push(c)
    const path = c.args.find((a) => a.startsWith('repos/')) ?? ''
    if (path.endsWith(`git/ref/heads/${RECORDINGS_BRANCH}`)) return branchExists ? ok('{}') : fail()
    if (path.endsWith('git/ref/heads/main')) return ok('abc123\n')
    if (path.endsWith('git/refs')) return (branchExists = true), ok('{}')
    if (path.includes('/contents/')) return ok('{}')
    return null
  }
  const dir = tmp()
  const png = join(dir, 'shot.png')
  writeFileSync(png, Buffer.from([1, 2, 3]))
  const log = join(dir, 'qa.log')
  writeFileSync(log, 'all good')
  const assets = uploadAssets(d, 'p1', 'run-2-2026-12-07', [png, log])
  assert.deepEqual(assets, [
    { name: 'shot.png', url: 'https://github.com/octo/demo/blob/sf-recordings/recordings/run-2-2026-12-07/shot.png' },
    { name: 'qa.log', url: 'https://github.com/octo/demo/blob/sf-recordings/recordings/run-2-2026-12-07/qa.log' }
  ])
  const create = calls.find((c) => c.args.includes('repos/octo/demo/git/refs'))!
  assert.ok(create.args.includes('ref=refs/heads/sf-recordings') && create.args.includes('sha=abc123'))
  const put = calls.find((c) => c.args.includes('repos/octo/demo/contents/recordings/run-2-2026-12-07/shot.png'))!
  assert.deepEqual(JSON.parse(put.opts!.input!), { message: 'Recording run-2-2026-12-07: shot.png', branch: 'sf-recordings', content: Buffer.from([1, 2, 3]).toString('base64') })
  // second upload: the branch exists, not re-created
  const n = calls.filter((c) => c.args.includes('repos/octo/demo/git/refs')).length
  uploadAssets(d, 'p1', 'x', [log])
  assert.equal(calls.filter((c) => c.args.includes('repos/octo/demo/git/refs')).length, n)

  // recordRun: report + links on the summary ticket
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  const r = recordRun(d, 'p1', [png])
  assert.equal(r.assets.length, 1)
  const comment = d.world.issues[r.ticket].comments.at(-1)!
  assert.match(comment, /^## Demo — run 1 report[\s\S]*### Test recordings\n\n- \[shot\.png\]\(https:\/\/github.com\/octo\/demo\/blob\/sf-recordings\/recordings\/run-1-\d{4}-\d{2}-\d{2}\/shot\.png\)/)
  assert.doesNotMatch(d.world.issues[recordRun(d, 'p1', [], 1).ticket].comments.at(-1)!, /Test recordings/)
  assert.throws(() => recordRun(d, 'nope', []), /unknown project/)
  d.store.updateProject('p1', (p) => ({ ...p, repo: undefined }))
  assert.throws(() => uploadAssets(d, 'p1', 'x', [png]), /no GitHub repo for recordings/)
  d.store.updateProject('p1', (p) => ({ ...p, run: undefined }))
  assert.throws(() => recordRun(d, 'p1', []), /has no run 0/)
})

test('a finished run posts its report to the summary ticket; a failing report does not stop the run', () => {
  const d = seeded()
  d.world.addIssue('SRI-1', 'Only', { project: { id: 'p1' }, state: { name: 'Done', type: 'completed' } })
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  advance(d, projectView(d, 'p1'))
  const id = d.store.getProject('p1')!.summaryTicket!
  assert.match(d.world.issues[id].comments.at(-1)!, /^## Demo — run 1 report[\s\S]*run 1 finished: all 1 tickets done/)
  assert.equal(d.store.getProject('p1')!.run!.state, 'done')
  // Linear down: the run still finishes
  startProject(d, 'p1')
  d.world.fail = (c) => (c.cmd === 'orca' && c.args[1] === 'comment' ? { code: 1, stdout: '{"ok":false,"error":{"code":"x","message":"down"}}', stderr: '' } : null)
  advance(d, projectView(d, 'p1'))
  assert.equal(d.store.getProject('p1')!.run!.state, 'done')
})

test('cli: plan apply records the plan on the summary ticket; summary and record verbs', async () => {
  const d = seeded()
  const out: string[] = []
  const io = { out: (s: string) => out.push(s), err: () => {}, env: {} }
  const run = (...a: string[]) => runCli(a, d, io, { listen: () => {}, spawn: () => 0 })
  const plan = join(tmp(), 'plan.json')
  writeFileSync(plan, JSON.stringify({ projectId: 'p1', summary: 'Ship it', tickets: [
    { key: 'a', title: 'A', description: 'd', acceptance: ['x'], dependsOn: [] },
    { key: 'b', title: 'B', description: 'd', acceptance: ['x'], dependsOn: ['a'] }
  ] }))
  await run('plan', 'apply', plan)
  const sid = d.store.getProject('p1')!.summaryTicket!
  assert.match(d.world.issues[sid].comments[0], /^## Plan applied\n\nShip it\n\nTickets: SRI-101 \(a\), SRI-102 \(b\)\n\n### Stages\n\n- Stage 1: SRI-101\n- Stage 2: SRI-102$/)
  writeFileSync(plan, JSON.stringify({ projectId: 'p1', summary: 'Drop B', tickets: [], cancel: ['SRI-102'] }))
  await run('plan', 'apply', plan)
  assert.match(d.world.issues[sid].comments[1], /Tickets: SRI-101 \(a\), SRI-102 \(b\) · canceled: SRI-102/)
  await run('project', 'summary', 'p1')
  assert.equal(out.at(-1), sid)
  startProject(d, 'p1')
  await run('project', 'record', 'p1')
  assert.equal(out.at(-1), `recorded on ${sid}`)
  d.world.fail = (c) => (c.cmd === 'gh' ? ok('{}') : null)
  const f = join(tmp(), 'a.png')
  writeFileSync(f, 'x')
  await run('project', 'record', 'p1', f, '--run', '1')
  assert.match(out.at(-1)!, new RegExp(`^recorded on ${sid}\\n  https://github.com/octo/demo/blob/sf-recordings/recordings/run-1-.*/a\\.png$`))
})
