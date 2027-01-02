import { assert, mockHost, mount, test } from 'orca/testing'
import { snapshot } from './fixtures.ts'
import * as panel from './panel.tsx'

const CAPS = ['storage:own', 'settings:own', 'workspace:read', 'agent:read', 'notifications:show']

function host(ctx: unknown = { workspaceId: 'w2', branch: 'sf/sri-2-build-the-api', displayName: 'SRI-2', terminals: [] }) {
  const sent: { kind: string; input: unknown }[] = []
  const reply = (kind: string) => (input: unknown) => {
    sent.push({ kind, input })
    return (input as { id: string }).id === 'SRI-9' ? { ok: false, message: 'boom' } : { ok: true, message: 'done' }
  }
  const h = mockHost({
    capabilities: CAPS,
    results: { 'workspace.readContext': ctx },
    requests: { 'sf.snapshot': () => snapshot, 'sf.act': reply('act'), 'sf.start': reply('start'), 'sf.close': reply('close'), 'sf.answer': reply('answer'), 'sf.project': reply('project'), 'sf.pin': reply('pin'), 'sf.strategy': reply('strategy') }
  })
  return { h, sent }
}

test('focused ticket: red callout, compaction reminder, stages, prompt and compact actions', async () => {
  const { h, sent } = host()
  const view = await mount(panel, { host: h })
  const summary = view.summary().join('\n')
  assert.match(summary, /Software Factory/)
  assert.match(summary, /Permission requested/)
  assert.match(summary, /Context at 70%/)
  assert.ok(view.find({ text: /🔴\ SRI\-2\ ·\ Build\ the\ API/ }))
  await view.press({ text: 'Continue stage' })
  assert.deepEqual(sent.at(-1), { kind: 'act', input: { id: 'SRI-2' } })
  await view.type({ label: 'Prompt' }, 'Use postgres')
  await view.press({ text: 'Send prompt' })
  assert.deepEqual(sent.at(-1), { kind: 'act', input: { id: 'SRI-2', prompt: 'Use postgres' } })
  assert.equal(view.valueOf({ label: 'Prompt' }), '')
  await view.press({ text: 'Compact' })
  assert.deepEqual(sent.at(-1), { kind: 'act', input: { id: 'SRI-2', prompt: '/compact' } })
  assert.match(view.summary().join('\n'), /Sent/)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('list selection shows other tickets: start a ready one, close a done one, open its PR', async () => {
  const { h, sent } = host(null)
  const view = await mount(panel, { host: h })
  await view.press({ text: /⚪\ SRI\-4\ Wire\ the\ UI/ })
  await view.press({ text: 'Start ticket' })
  assert.deepEqual(sent.at(-1), { kind: 'start', input: { id: 'SRI-4' } })
  await view.press({ text: /✅\ SRI\-1\ Scaffold\ the\ repo/ })
  await view.press({ text: 'Close workspace' })
  assert.deepEqual(sent.at(-1), { kind: 'close', input: { id: 'SRI-1' } })
  await view.press({ text: 'PR' })
  assert.ok(h.callsOf('shell.openExternal').length === 1)
  await view.press({ text: /✅\ SRI\-1\ Scaffold\ the\ repo/ })
  assert.equal(view.find({ text: 'Close workspace' }), null)
  await view.press({ label: 'Open Action Center' })
  assert.match(JSON.stringify(h.callsOf('shell.openExternal').at(-1)), /127\.0\.0\.1:4777/)
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('worker posts update the panel; failures show; empty factory shows guidance', async () => {
  const { h } = host({ workspaceId: 'w1', branch: 'main', displayName: 'Main', terminals: [] })
  const view = await mount(panel, { host: h })
  await view.post('sf.changed', { ...snapshot, tickets: snapshot.tickets.map((t) => (t.id === 'SRI-3' ? { ...t, id: 'SRI-9' } : t)) })
  await view.press({ text: /🟡\ SRI\-9\ Write\ the\ docs/ })
  await view.press({ text: 'Continue stage' })
  assert.match(view.summary().join('\n'), /Failed/)
  await view.press({ text: /🟡\ SRI\-9\ Write\ the\ docs/ })
  await view.emit('workspace.changed', { context: { workspaceId: 'w4', branch: 'sf/sri-4-wire', displayName: 'x', terminals: [] } })
  assert.ok(view.find({ text: 'Start ticket' }))
  await view.post('sf.changed', { ...snapshot, tickets: [], counts: { ...snapshot.counts, needs_input: 0 } })
  assert.match(view.summary().join('\n'), /No tickets yet/)
  await view.unmount()
})

test('unreadable workspace context: list only, no focused card', async () => {
  const h = mockHost({ capabilities: CAPS.filter((c) => c !== 'workspace:read'), requests: { 'sf.snapshot': () => snapshot } })
  const view = await mount(panel, { host: h })
  assert.equal(view.find({ text: 'Continue stage' }), null)
  assert.match(view.summary().join('\n'), /Tickets/)
  await view.unmount()
})

test('status chips filter the ticket list and toggle back', async () => {
  const { h } = host(null)
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: /1 needs input/ }))
  await view.press({ text: /1 needs input/ })
  assert.match(view.summary().join('\n'), /Needs input tickets/)
  assert.equal(view.find({ text: /SRI-3 Write the docs/ }), null)
  assert.ok(view.find({ text: /SRI-2 Build the API/ }))
  await view.press({ text: /1 needs input/ })
  assert.ok(view.find({ text: /SRI-3 Write the docs/ }))
  await view.press({ text: /2 done/ })
  assert.ok(view.find({ text: /SRI-1 Scaffold/ }))
  await view.press({ text: 'All' })
  assert.ok(view.find({ text: /SRI-4 Wire the UI/ }))
  await view.post('sf.changed', { ...snapshot, tickets: snapshot.tickets.filter((t) => t.status !== 'blocked') })
  await view.press({ text: /1 ready/ })
  await view.post('sf.changed', { ...snapshot, tickets: [], counts: { ...snapshot.counts, ready: 0 } })
  assert.match(view.summary().join('\n'), /No ready tickets/)
  await view.unmount()
})

test('decision panel: option buttons and typed answers go to sf answer; history shows', async () => {
  const { h, sent } = host()
  const view = await mount(panel, { host: h })
  assert.match(view.summary().join('\n'), /Permission requested/)
  await view.press({ text: '1. Yes' })
  assert.deepEqual(sent.at(-1), { kind: 'answer', input: { id: 'SRI-2', answer: '1' } })
  await view.type({ label: 'Answer' }, 'use sqlite', { submit: true })
  assert.deepEqual(sent.at(-1), { kind: 'answer', input: { id: 'SRI-2', answer: 'use sqlite' } })
  await view.type({ label: 'Answer' }, 'again')
  await view.press({ text: 'Send answer' })
  assert.deepEqual(sent.at(-1), { kind: 'answer', input: { id: 'SRI-2', answer: 'again' } })
  const n = sent.length
  await view.type({ label: 'Answer' }, '   ', { submit: true })
  assert.equal(sent.length, n)
  assert.ok(view.find({ text: /History \(5\)/ }))
  await view.unmount()
})

test('projects: start, pause, resume and replan', async () => {
  const { h, sent } = host(null)
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: /running · stage 2 · run 2/ }))
  await view.press({ text: 'Pause' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p1', action: 'pause' } })
  await view.press({ text: 'Resume' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p2', action: 'resume' } })
  await view.press({ text: 'Start project' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p3', action: 'start' } })
  await view.press({ text: 'Replan' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p1', action: 'replan' } })
  assert.equal(view.find({ text: 'Unplanned' }), null)
  // A finished project offers Replan (main action) and Redo project instead of Start project.
  await view.post('sf.changed', { ...snapshot, projects: snapshot.projects.filter((p) => p.id === 'p3').map((p) => ({ ...p, state: 'done' as const, runs: 1 })) })
  assert.ok(view.find({ text: /done · run 1/ }))
  assert.equal(view.find({ text: 'Start project' }), null)
  await view.press({ text: 'Redo project' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p3', action: 'start' } })
  await view.press({ text: 'Replan' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p3', action: 'replan' } })
  // Final QA: offered on a finished project, then shown with its result and run again by hand.
  await view.press({ text: 'Test entire project' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p3', action: 'qa' } })
  const done3 = snapshot.projects.filter((p) => p.id === 'p3').map((p) => ({ ...p, state: 'done' as const, runs: 1 }))
  await view.post('sf.changed', { ...snapshot, projects: done3.map((p) => ({ ...p, qa: { state: 'failed' as const, label: 'Final QA failed: 5 passed, 1 failed', summary: 'Upload broke' } })) })
  assert.ok(view.find({ text: 'Final QA failed: 5 passed, 1 failed · Upload broke' }))
  await view.press({ text: 'Test entire project again' })
  assert.deepEqual(sent.at(-1), { kind: 'project', input: { id: 'p3', action: 'qa' } })
  await view.post('sf.changed', { ...snapshot, projects: done3.map((p) => ({ ...p, qa: { state: 'running' as const, label: 'Final QA running', summary: null } })) })
  assert.ok(view.find({ text: 'Final QA running' }))
  await view.post('sf.changed', { ...snapshot, projects: [] })
  assert.equal(view.find({ text: /Projects/ }), null)
  await view.unmount()
})

test('a waiting ticket without a captured question shows the generic callout', async () => {
  const { h } = host()
  const view = await mount(panel, { host: h })
  await view.post('sf.changed', { ...snapshot, tickets: snapshot.tickets.map((t) => (t.id === 'SRI-2' ? { ...t, question: null, history: [] } : t)) })
  assert.match(view.summary().join('\n'), /Agent is waiting for you/)
  assert.equal(view.find({ text: /History/ }), null)
  await view.unmount()
})

test('agent shown on the card and list; Action Center links open the project, lane and ticket', async () => {
  const { h } = host()
  const view = await mount(panel, { host: h })
  assert.ok(view.find({ text: 'Agent: Codex' }))
  assert.ok(view.find({ text: /SRI-2 Build the API/ }))
  await view.press({ text: 'Open in Action Center' })
  assert.match(JSON.stringify(h.callsOf('shell.openExternal').at(-1)), /#p1\/ticket\/SRI-2/)
  await view.press({ text: 'Stage 2 lane' })
  assert.match(JSON.stringify(h.callsOf('shell.openExternal').at(-1)), /#p1\/stage\/2/)
  const before = h.callsOf('shell.openExternal').length
  await view.press({ text: 'Project panel' })
  assert.equal(h.callsOf('shell.openExternal').length, before + 1)
  await view.press({ text: /SRI-4 Wire the UI/ })
  assert.ok(view.find({ text: 'No agent yet' }))
  await view.unmount()
})

test('a ticket done outside the pipeline says so instead of 0/13', async () => {
  const { h } = host(null)
  const view = await mount(panel, { host: h })
  const outside = { ...snapshot.tickets.find((t) => t.id === 'SRI-4')!, status: 'done' as const, piped: false, progress: 'done outside the pipeline', label: 'Done' }
  await view.post('sf.changed', { ...snapshot, tickets: [outside] })
  assert.ok(view.find({ text: /SRI-4 Wire the UI/ }))
  assert.equal(view.find({ text: /0\/13/ }), null)
  await view.press({ text: /SRI-4 Wire the UI/ })
  assert.ok(view.find({ text: 'Completed outside the pipeline (no stages ran for this ticket).' }))
  await view.post('sf.changed', { ...snapshot, tickets: [{ ...outside, status: 'ready', label: 'Ready', progress: 'not started' }] })
  assert.ok(view.find({ text: 'The pipeline has not started for this ticket.' }))
  await view.unmount()
})

test('home controls: spread agents, pick a ticket agent, project progress and issues link', async () => {
  const withAgents = {
    ...snapshot,
    cycle: { current: 'claude', strategy: 'cycle', agents: [{ id: 'claude', label: 'Claude', pct: 1, unavailable: null }, { id: 'cursor', label: 'Cursor', pct: null, unavailable: 'not installed' }] },
    projects: snapshot.projects.map((p) => (p.id === 'p1' ? { ...p, trackerUrl: 'https://linear.app/x/project/p1' } : p))
  }
  const sent: Record<string, unknown[]> = { pin: [], strategy: [] }
  const record = (k: string) => (input: unknown) => { sent[k].push(input); return { ok: true, message: k } }
  const h = mockHost({ capabilities: CAPS, requests: { 'sf.snapshot': () => withAgents, 'sf.pin': record('pin'), 'sf.strategy': record('strategy') } })
  const view = await mount(panel, { host: h })
  await view.press({ text: 'Spread across agents: off' })
  assert.deepEqual(sent.strategy.at(-1), { strategy: 'spread' })
  await view.post('sf.changed', { ...withAgents, cycle: { ...withAgents.cycle, strategy: 'spread' } })
  await view.press({ text: 'Spread across agents: on' })
  assert.deepEqual(sent.strategy.at(-1), { strategy: 'cycle' })
  assert.ok(view.find({ label: /of \d+ done/ }) ?? view.find({ text: /of \d+ done/ }))
  await view.press({ text: 'Issues' })
  await view.press({ text: 'Home & settings' })
  await view.post('sf.changed', { ...withAgents, tickets: snapshot.tickets.filter((x) => x.id === 'SRI-4') })
  await view.press({ text: /SRI-4 Wire the UI/ })
  await view.press({ text: 'Start on Claude' })
  assert.deepEqual(sent.pin.at(-1), { id: 'SRI-4', agent: 'claude' })
  await view.press({ text: 'Start on any agent' })
  assert.deepEqual(sent.pin.at(-1), { id: 'SRI-4', agent: 'auto' })
  assert.equal(view.find({ text: 'Start on Cursor' }), null)
})
