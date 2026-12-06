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
    requests: { 'sf.snapshot': () => snapshot, 'sf.act': reply('act'), 'sf.start': reply('start'), 'sf.close': reply('close') }
  })
  return { h, sent }
}

test('focused ticket: red callout, compaction reminder, stages, prompt and compact actions', async () => {
  const { h, sent } = host()
  const view = await mount(panel, { host: h })
  const summary = view.summary().join('\n')
  assert.match(summary, /Software Factory/)
  assert.match(summary, /Agent is waiting for you/)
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
