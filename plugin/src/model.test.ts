import { assert, test } from 'orca/testing'
import { snapshot, tickets, projects } from './fixtures.ts'
import { actionCenterLink, agentLabel, buildSnapshot, contextPct, expandHome, memo, stageLabel, statusBar, ticketForWorkspace, toRow, transitions } from './model.ts'

test('snapshot rows: order, closed hidden, stage progress, compaction due', () => {
  assert.deepEqual(snapshot.tickets.map((t) => t.id), ['SRI-2', 'SRI-3', 'SRI-4', 'SRI-1'])
  assert.equal(snapshot.counts.closed, 1)
  const api = snapshot.tickets[0]
  assert.equal(api.icon, '🔴')
  assert.equal(api.tone, 'danger')
  assert.equal(api.contextPct, 70)
  assert.equal(api.compactDue, true)
  assert.equal(api.stageLabel, 'Implement')
  assert.equal(api.stages[1].model, 'claude-sonnet-5-5')
  assert.equal(snapshot.tickets[1].done, 6)
  assert.equal(snapshot.tickets[1].compactDue, false)
  assert.equal(snapshot.tickets[3].prUrl, 'https://github.com/octo/demo-app/pull/1')
  assert.equal(toRow({ ...tickets[0], projectId: 'gone' }, {}, 60).project, 'gone')
  assert.equal(toRow({ ...tickets[0], contextTokens: 190_000 }, {}, 60).compactDue, false, 'done tickets never nag')
  assert.equal(contextPct(undefined), null)
  assert.equal(contextPct(900_000), 100)
  assert.equal(stageLabel('nope'), null)
  assert.equal(stageLabel(null), null)
})

test('focused workspace maps to its ticket by branch or name', () => {
  const rows = snapshot.tickets
  assert.equal(ticketForWorkspace(rows, { branch: 'refs/heads/sf/sri-3-write-the-docs' })?.id, 'SRI-3')
  assert.equal(ticketForWorkspace(rows, { branch: 'sf/sri-2-x' })?.id, 'SRI-2')
  assert.equal(ticketForWorkspace(rows, { branch: 'main', displayName: '🟡 SRI-4 Wire the UI' })?.id, 'SRI-4')
  assert.equal(ticketForWorkspace(rows, { displayName: 'sri-1' })?.id, 'SRI-1')
  assert.equal(ticketForWorkspace(rows, { branch: 'main', displayName: 'Main' }), null)
  assert.equal(ticketForWorkspace(rows, {}), null)
  assert.equal(ticketForWorkspace(rows, null), null)
})

test('status bar: idle, busy, needs input, compaction warning, all done', () => {
  assert.deepEqual(statusBar(buildSnapshot([], [], { actionCenterUrl: '', compactWarnPct: 60 })), { text: 'Factory idle', tone: 'neutral', tooltip: 'No Software Factory tickets yet' })
  const bar = statusBar(snapshot)
  assert.equal(bar.text, 'Factory 1▶ 1🔴 2✅')
  assert.equal(bar.tone, 'danger')
  assert.match(bar.tooltip, /Needs input: SRI-2\nCompact soon: SRI-2/)
  const failing = statusBar(buildSnapshot([{ ...tickets[1], status: 'failed', contextTokens: 0 }], projects, { actionCenterUrl: '', compactWarnPct: 60 }))
  assert.equal(failing.text, 'Factory 0▶ 1❌ 0✅')
  const compacting = statusBar(buildSnapshot([{ ...tickets[2], contextTokens: 150_000 }], projects, { actionCenterUrl: '', compactWarnPct: 60 }))
  assert.equal(compacting.tone, 'warning')
  assert.equal(statusBar(buildSnapshot([tickets[2]], projects, { actionCenterUrl: '', compactWarnPct: 60 })).tone, 'accent')
  assert.equal(statusBar(buildSnapshot([tickets[0]], projects, { actionCenterUrl: '', compactWarnPct: 60 })).tone, 'success')
  assert.equal(statusBar(buildSnapshot([tickets[4]], projects, { actionCenterUrl: '', compactWarnPct: 60 })).text, 'Factory 0▶ 1✅')
})

test('transitions: needs input, failed, done, compaction, deduped by memo', () => {
  const first = transitions({}, snapshot)
  assert.deepEqual(first.map((n) => n.key), ['SRI-2:input:implement', 'SRI-2:compact:implement'])
  assert.equal(first[0].title, 'SRI-2 needs your input')
  assert.match(first[0].body, /\(Implement\)/)
  const m = memo(snapshot)
  assert.deepEqual(transitions(m, snapshot), [])
  const later = buildSnapshot([{ ...tickets[1], status: 'failed' }, { ...tickets[2], status: 'done', stage: 'merge' }, { ...tickets[3], status: 'running', stage: null }], projects, { actionCenterUrl: '', compactWarnPct: 60 })
  assert.deepEqual(transitions(m, later).map((n) => n.title), ['SRI-2 failed (Implement)', 'SRI-3 done ✅'])
  const nextStage = buildSnapshot([{ ...tickets[1], stage: 'commit_push' }], projects, { actionCenterUrl: '', compactWarnPct: 60 })
  assert.deepEqual(transitions(m, nextStage).map((n) => n.key), ['SRI-2:compact:commit_push'])
  const noStage = buildSnapshot([{ ...tickets[1], status: 'failed', stage: null }], projects, { actionCenterUrl: '', compactWarnPct: 60 })
  assert.equal(transitions({}, noStage)[0].title, 'SRI-2 failed')
})

test('expandHome', () => {
  assert.equal(expandHome('~', '/h'), '/h')
  assert.equal(expandHome('~/x', '/h'), '/h/x')
  assert.equal(expandHome('/abs', '/h'), '/abs')
})

test('projects and decisions in the snapshot', () => {
  assert.deepEqual(snapshot.projects.map((p) => [p.name, p.state, p.stage, p.planned, p.last]), [
    ['Demo App', 'running', 1, true, 'stage 2 of 3: SRI-3'],
    ['Paused App', 'paused', 0, true, null],
    ['Fresh App', 'idle', null, true, null],
    ['Unplanned', 'idle', null, false, null]
  ])
  const api = snapshot.tickets[0]
  assert.equal(api.question!.kind, 'permission')
  assert.equal(api.history[0].event, 'fail', 'newest first')
  assert.equal(api.run, 2)
  assert.equal(snapshot.tickets[1].run, 0)
  const first = transitions({}, snapshot)[0]
  assert.equal(first.body, 'npm test && git push (Implement)')
})

test('agent labels and Action Center deep links', () => {
  assert.equal(agentLabel(undefined), null)
  assert.equal(agentLabel({ provider: 'codex', model: '' }), 'Codex')
  assert.equal(agentLabel({ model: 'claude-opus-5-5' }), 'Claude · opus-5-5')
  assert.equal(agentLabel({ provider: 'grok', model: 'g1' }), 'grok · g1')
  const [api, docs] = snapshot.tickets
  assert.equal(api.agent, 'Codex')
  assert.equal(docs.agent, 'Claude · opus-5-5')
  assert.equal(api.link, 'http://127.0.0.1:4777/#p1/ticket/SRI-2')
  assert.equal(actionCenterLink('http://h:1///', 'a b'), 'http://h:1/#a%20b')
  assert.equal(snapshot.projects[0].link, 'http://127.0.0.1:4777/#p1')
  assert.equal(snapshot.projects[0].laneLink, 'http://127.0.0.1:4777/#p1/stage/2')
  assert.equal(snapshot.projects[2].laneLink, null)
  assert.equal(toRow(tickets[0], {}, 60).link, '/#p1/ticket/SRI-1')
  // final QA: none until it runs; then its state, counts and summary
  assert.equal(snapshot.projects[0].qa, null)
  const qaRows = (qa: NonNullable<NonNullable<(typeof projects)[0]['run']>['qa']>) =>
    buildSnapshot(tickets, [{ ...projects[0], run: { ...projects[0].run, state: 'done' as const, qa } }], { actionCenterUrl: 'http://h', compactWarnPct: 60 }).projects[0].qa
  assert.deepEqual(qaRows({ state: 'running' }), { state: 'running', label: 'Final QA running', summary: null })
  assert.deepEqual(qaRows({ state: 'passed', passed: 9, failed: 0, summary: 'All good' }), { state: 'passed', label: 'Final QA passed: 9 passed, 0 failed', summary: 'All good' })
  assert.equal(qaRows({ state: 'failed' })?.label, 'Final QA failed: 0 passed, 0 failed')
})

test('progress: x/13 only for tickets that went through the pipeline', () => {
  const byId = Object.fromEntries(snapshot.tickets.map((t) => [t.id, t]))
  assert.deepEqual([byId['SRI-2'].piped, byId['SRI-2'].progress], [true, '1/13'])
  assert.deepEqual([byId['SRI-4'].piped, byId['SRI-4'].progress], [false, 'not started'])
  const outside = toRow({ ...tickets[3], status: 'done' }, {}, 60)
  assert.deepEqual([outside.piped, outside.progress], [false, 'done outside the pipeline'])
  assert.equal(toRow({ ...tickets[3], status: 'closed' }, {}, 60).progress, 'done outside the pipeline')
})
