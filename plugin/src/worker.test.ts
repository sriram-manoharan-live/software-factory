import { buildSnapshot } from './model.ts'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { projects, tickets } from './fixtures.ts'
import { loadSnapshot, runSf, sfPath } from './worker.ts'
import * as main from './worker.ts'

function stateDir(): { dir: string; sf: string; log: string } {
  const root = mkdtempSync(join(tmpdir(), 'sf-plugin-'))
  const dir = join(root, 'state')
  mkdirSync(join(dir, 'tickets'), { recursive: true })
  mkdirSync(join(dir, 'projects'), { recursive: true })
  for (const t of tickets) writeFileSync(join(dir, 'tickets', `${t.identifier}.json`), JSON.stringify(t))
  for (const p of projects) writeFileSync(join(dir, 'projects', `${p.id}.json`), JSON.stringify(p))
  writeFileSync(join(dir, 'tickets', 'partial.json'), '{"identifier":')
  writeFileSync(join(dir, 'tickets', 'notes.txt'), 'ignored')
  const log = join(root, 'sf.log')
  const sf = join(root, 'sf')
  writeFileSync(sf, `#!/bin/sh\nif [ "$1" = fail ]; then echo "sf: boom" >&2; exit 1; fi\necho "$@" >> ${JSON.stringify(log)}\necho "ok $*"\n`)
  chmodSync(sf, 0o755)
  return { dir, sf, log }
}

const CAPS = ['storage:own', 'settings:own', 'workspace:read', 'agent:read', 'notifications:show']
const EVENTS = ['agent.status.changed', 'workspace.changed']

test('loadSnapshot reads state files, skipping partial writes; missing dirs are empty', () => {
  const { dir } = stateDir()
  const snap = loadSnapshot({ stateDir: dir, sfPath: '', actionCenterUrl: 'u', compactWarnPct: 60, notify: true })
  assert.equal(snap.tickets.length, 4)
  assert.equal(snap.tickets[0].project, 'Demo App')
  assert.equal(loadSnapshot({ stateDir: '~/nope-sf', sfPath: '', actionCenterUrl: 'u', compactWarnPct: 60, notify: true }, '/tmp').tickets.length, 0)
})

test('sfPath puts the orca CLI dir first, keeps PATH, drops duplicates', () => {
  const p = sfPath({ ORCA_CLI_BIN_DIR: '/orca/bin', PATH: '/a:/usr/bin' }).split(':')
  assert.equal(p[0], '/orca/bin')
  assert.ok(p.includes('/a') && p.includes('/Applications/Orca.app/Contents/Resources/bin'))
  assert.equal(p.filter((x) => x === '/usr/bin').length, 1)
  assert.ok(sfPath({}).split(':').includes('/bin'))
})

test('runSf resolves stdout and rejects with stderr', async () => {
  const { sf } = stateDir()
  const s = { stateDir: '', sfPath: sf, actionCenterUrl: '', compactWarnPct: 60, notify: true }
  assert.equal(await runSf(s, ['act', 'SRI-1']), 'ok act SRI-1')
  await assert.rejects(runSf(s, ['fail']), /sf: boom/)
  await assert.rejects(runSf({ ...s, sfPath: '/no/such/sf' }, []), /ENOENT/)
})

test('snapshot carries the dependency tree and the agent cycle', () => {
  const state = mkdtempSync(join(tmpdir(), 'sf-tree-'))
  mkdirSync(join(state, 'projects'))
  const settings = { stateDir: state, sfPath: 'sf', actionCenterUrl: 'http://x', compactWarnPct: 60, notify: false }
  writeFileSync(join(state, 'projects', 'p1.json'), JSON.stringify({ id: 'p1', name: 'Demo', tree: { levels: [['SRI-1'], ['SRI-2']], blockedBy: { 'SRI-2': ['SRI-1'] } } }))
  assert.equal(loadSnapshot(settings).cycle, null)
  assert.deepEqual(loadSnapshot(settings).projects[0].tree, [{ stage: 1, tickets: ['⏸ SRI-1'] }, { stage: 2, tickets: ['⏸ SRI-2 ← SRI-1'] }])
  writeFileSync(join(state, 'supervisor.json'), JSON.stringify({ providers: [{ id: 'claude', pct: 90, unavailable: null }, { id: 'other', pct: null, unavailable: 'x' }] }))
  assert.equal(loadSnapshot(settings).cycle!.current, 'claude')
  writeFileSync(join(state, 'rotation.json'), JSON.stringify({ provider: 'codex' }))
  assert.deepEqual(loadSnapshot(settings).cycle, { current: 'codex', strategy: 'cycle', agents: [{ id: 'claude', label: 'Claude', pct: 90, unavailable: null }, { id: 'other', label: 'other', pct: null, unavailable: 'x' }] })
})

test('worker: snapshot, notifications once, status bar, actions through sf', async () => {
  const { dir, sf, log } = stateDir()
  const host = mockHost({ capabilities: CAPS, settings: { stateDir: dir, sfPath: sf } })
  const worker = await mountWorker(main, { host, events: EVENTS, commands: ['sf.refresh', 'sf.openActionCenter'] })
  const snap = await worker.request('sf.snapshot')
  assert.deepEqual(snap.tickets.map((t) => t.id), ['SRI-2', 'SRI-3', 'SRI-4', 'SRI-1'])
  const notes = host.callsOf('notifications.show').map((c) => (c as { title: string }).title)
  assert.ok(notes.includes('SRI-2 needs your input'))
  assert.ok(notes.includes('SRI-2: context 70%'))
  const bar = host.callsOf('statusBar.update').at(-1) as { text: string; tone: string }
  assert.equal(bar.text, 'Factory 1▶ 1🔴 2✅')
  assert.equal(bar.tone, 'danger')
  assert.ok(worker.posts.some((p) => p.event === 'sf.changed'))

  // events refresh without re-notifying
  const before = host.callsOf('notifications.show').length
  await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'p', state: 'working', receivedAt: 1 })
  await worker.emit('workspace.changed', { context: null } as never)
  await worker.request('sf.snapshot')
  assert.equal(host.callsOf('notifications.show').length, before)

  // a ticket finishing notifies once
  writeFileSync(join(dir, 'tickets', 'SRI-3.json'), JSON.stringify({ ...tickets[2], status: 'done' }))
  await worker.request('sf.snapshot')
  assert.ok(host.callsOf('notifications.show').some((c) => (c as { title: string }).title === 'SRI-3 done ✅'))

  assert.deepEqual(await worker.request('sf.act', { id: 'SRI-2', prompt: 'use postgres' }), { ok: true, message: 'ok act SRI-2 use postgres' })
  assert.deepEqual(await worker.request('sf.act', { id: 'SRI-2' }), { ok: true, message: 'ok act SRI-2' })
  assert.deepEqual(await worker.request('sf.start', { id: 'SRI-4' }), { ok: true, message: 'ok start SRI-4 --force' })
  assert.deepEqual(await worker.request('sf.close', { id: 'SRI-1' }), { ok: true, message: 'ok close SRI-1' })
  assert.deepEqual(await worker.request('sf.answer', { id: 'SRI-2', answer: '1' }), { ok: true, message: 'ok answer SRI-2 1' })
  assert.deepEqual(await worker.request('sf.project', { id: 'p1', action: 'pause' }), { ok: true, message: 'ok project pause p1' })
  assert.deepEqual(await worker.request('sf.project', { id: 'p1', action: 'replan', goal: ' add docs ' }), { ok: true, message: 'ok project replan p1 --goal add docs' })
  assert.deepEqual(await worker.request('sf.project', { id: 'p1', action: 'replan', goal: '  ' }), { ok: true, message: 'ok project replan p1' })
  await assert.rejects(worker.request('sf.answer', { id: 'SRI-2', answer: ' ' }), /empty answer/)
  assert.deepEqual(await worker.request('sf.project', { id: 'p1', action: 'qa' }), { ok: true, message: 'ok project qa p1' })
  await assert.rejects(worker.request('sf.project', { id: 'p 1', action: 'start' }), /invalid project id/)
  await assert.rejects(worker.request('sf.project', { id: 'p1', action: 'nuke' as never }), /invalid action/)
  await assert.rejects(worker.request('sf.answer', { id: '-x', answer: '1' }), /invalid ticket id/)
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 9)
  assert.deepEqual(await worker.request('sf.strategy', { strategy: 'spread' }), { ok: true, message: 'ok agents --strategy spread' })
  assert.deepEqual(await worker.request('sf.pin', { id: 'SRI-2', agent: 'codex' }), { ok: true, message: 'ok agents pin SRI-2 codex' })
  await assert.rejects(worker.request('sf.strategy', { strategy: 'x' }), /invalid strategy/)
  await assert.rejects(worker.request('sf.pin', { id: 'SRI-2', agent: 'x' }), /invalid agent/)
  await assert.rejects(worker.request('sf.act', { id: 'rm -rf /' }), /invalid ticket id/)
  await assert.rejects(worker.request('sf.start', { id: '--force' }), /invalid ticket id/)
  await assert.rejects(worker.request('sf.close', { id: '' }), /invalid ticket id/)

  assert.equal(await worker.command('sf.refresh'), 'Factory 0▶ 1🔴 3✅')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker: failing sf reports the error; notifications can be turned off', async () => {
  const { dir } = stateDir()
  const host = mockHost({ capabilities: CAPS, settings: { stateDir: dir, sfPath: '/no/such/sf', notify: false } })
  const worker = await mountWorker(main, { host, events: EVENTS, commands: ['sf.refresh', 'sf.openActionCenter'] })
  await worker.request('sf.snapshot')
  assert.equal(host.callsOf('notifications.show').length, 0)
  const r = await worker.request('sf.act', { id: 'SRI-2' })
  assert.equal(r.ok, false)
  assert.match(r.message, /ENOENT/)
  await worker.deactivate()
  await worker.deactivate()
})

test('worker: a refused notification is logged, not fatal', async () => {
  const { dir } = stateDir()
  const host = mockHost({ capabilities: CAPS.filter((c) => c !== 'notifications:show'), settings: { stateDir: dir } })
  const worker = await mountWorker(main, { host, events: EVENTS, commands: ['sf.refresh', 'sf.openActionCenter'] })
  await worker.request('sf.snapshot')
  assert.ok(worker.logs.some((l) => l.startsWith('notify failed')))
  await worker.deactivate()
})

test('snapshot gives each project its progress and issues link, and the agent strategy', () => {
  const t = (identifier: string, status: 'done' | 'ready', url?: string) => ({ identifier, projectId: 'p', title: 'x', status, stages: {}, url, updatedAt: 1 })
  const opts = { actionCenterUrl: 'http://x', compactWarnPct: 60 }
  const one = (project: object, tickets = [t('SRI-2', 'done', 'https://linear.app/w/issue/SRI-2/t'), t('SRI-3', 'ready')]) => buildSnapshot(tickets, [{ id: 'p', name: 'P', ...project }], opts, null, [{ id: 'claude', pct: 1, unavailable: null }], 'spread')
  const local = one({ summaryTicket: 'SRI-1' })
  assert.deepEqual([local.projects[0].done, local.projects[0].total, local.projects[0].trackerUrl], [1, 2, 'https://linear.app/w/issue/SRI-1'])
  assert.equal(local.cycle!.strategy, 'spread')
  assert.equal(one({ url: 'https://linear.app/w/project/p' }).projects[0].trackerUrl, 'https://linear.app/w/project/p')
  assert.equal(one({ summaryTicket: 'SRI-1', tree: { levels: [['a', 'b', 'c']], blockedBy: {} } }, []).projects[0].trackerUrl, null)
})
