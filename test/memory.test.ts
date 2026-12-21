import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { conductTick, resumeInterrupted } from '../src/conductor.ts'
import { defaultConfig, validateConfig } from '../src/config.ts'
import type { RunResult } from '../src/exec.ts'
import { bootstrapProject, markPlanned, memoryFull, startReady, startTicket } from '../src/factory.ts'
import { candidates, leftoverRuns, listProcs, parseMemory, parseProcs, processFolders, readMemory, realKill, stopRun, testRuns } from '../src/memory.ts'
import { startProject } from '../src/projectrun.ts'
import type { TicketRecord } from '../src/state.ts'
import { superviseTick, type SupervisorStatus } from '../src/supervisor.ts'
import { makeDeps, tmp } from './fake.ts'

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const fail: RunResult = { code: 1, stdout: '', stderr: 'no' }
const mem = defaultConfig('/h').supervisor.memory
const sysctl = (level: number, swapGb: number) => `${level}\n${16 * 1024 ** 3}\ntotal = 9000.00M  used = ${swapGb * 1024}.00M  free = 1.00M  (encrypted)\n`
const free = (pct: number) => `The system has 17179869184\nSystem-wide memory free percentage: ${pct}%\n`

test('memory: levels from pressure, free memory and swap', () => {
  assert.deepEqual(parseMemory(sysctl(1, 1), free(70), mem), { level: 'ok', freePct: 70, swapPct: 6, reason: null })
  assert.equal(parseMemory(sysctl(2, 1), free(70), mem)!.level, 'high')
  assert.match(parseMemory(sysctl(1, 1), free(15), mem)!.reason!, /only 15% of memory is free/)
  assert.match(parseMemory(sysctl(1, 5), free(70), mem)!.reason!, /swap in use is 31% of RAM/)
  assert.equal(parseMemory(sysctl(4, 1), free(70), mem)!.level, 'critical')
  assert.equal(parseMemory(sysctl(1, 8), free(5), mem)!.level, 'critical')
  assert.equal(parseMemory(sysctl(1, 1), 'garbage', mem), null)
  assert.equal(parseMemory('1\n0', free(70), mem), null)
  assert.equal(readMemory(() => fail, mem), null, 'not macOS')
  assert.equal(readMemory(() => ok(), { ...mem, guard: false }), null)
  assert.equal(readMemory((c) => ok(c === 'sysctl' ? sysctl(1, 1) : free(70)), mem)!.level, 'ok')
  const c = defaultConfig('/h')
  c.supervisor.memory.criticalFreePct = 50
  assert.throws(() => validateConfig(c), /supervisor.memory/)
})

const PS = [
  '  10     1  1000    05:00 /bin/zsh -c npm test',
  '  11    10  2000    05:00 npm exec playwright test',
  '  12    11 50000 01:02:03 node /w/sri-9/node_modules/.bin/playwright test',
  '  13    12 90000 2-01:00:00 /cache/chrome-headless-shell --type=renderer',
  '  20     1  1000    00:10 node /w/sri-9/node_modules/.bin/serve -l 5300 .',
  '  30     1  1000    00:10 claude --resume playwright',
  '  40     1  1000    00:10 node --test a.test.ts',
  'junk'
].join('\n')

test('memory: finds each workspace\'s test runs by working folder, never agents or shells', () => {
  const procs = parseProcs(PS)
  assert.equal(procs.length, 7)
  assert.equal(procs.find((p) => p.pid === 13)!.ageMs, 49 * 3600_000)
  assert.equal(listProcs(() => ok(PS)).length, 7)
  assert.deepEqual(listProcs(() => fail), [])
  assert.deepEqual(candidates(procs).map((p) => p.pid), [11, 12, 20, 40])
  assert.equal(processFolders(() => assert.fail('nothing to ask'), []).size, 0)
  // 12 runs sri-9's playwright but works in sri-1, so it is sri-1's; 40 works outside every workspace.
  const folders = processFolders(() => ({ ...fail, stdout: 'p11\nfcwd\nn/w/sri-1/design\np12\nfcwd\nn/w/sri-1/design\np20\nfcwd\nn/w/sri-1\np40\nfcwd\nn/w/sri-10\n' }), [11, 12, 20, 40])
  const runs = testRuns(procs, folders, [{ identifier: 'SRI-9', worktreePath: '/w/sri-9' }, { identifier: 'SRI-1', worktreePath: '/w/sri-1' }, { identifier: 'SRI-2' }])
  assert.deepEqual(runs.map((r) => [r.ticket, r.pids, r.rssKb, r.server]), [['SRI-1', [11, 12, 13], 142000, false], ['SRI-1', [20], 1000, true]])
})

test('memory: leftovers are what began before the ticket finished or its current stage started', () => {
  const now = 10_000_000
  const rec = (o: Partial<TicketRecord>) => [{ identifier: 'SRI-1', stages: {}, ...o } as TicketRecord]
  const run = (ageMs: number, server = false) => [{ ticket: 'SRI-1', pids: [1], rssKb: 1, ageMs, server }]
  const count = (r: ReturnType<typeof run>, o: Partial<TicketRecord>) => leftoverRuns(r, rec(o), now).length
  const done = { status: 'done', stage: 'merge', stages: { merge: { status: 'done', finishedAt: now - 1000 } } } as Partial<TicketRecord>
  assert.equal(count(run(5000), done), 1)
  assert.equal(count(run(5000, true), { ...done, status: 'closed' }), 1)
  assert.equal(count(run(500), done), 0, 'started by a person afterwards')
  assert.equal(count(run(5000), { status: 'closed' }), 0, 'no finish time known')
  const qa = { status: 'running', stage: 'qa', stages: { qa: { status: 'running', startedAt: now - 100_000 } } } as Partial<TicketRecord>
  assert.equal(count(run(500_000), qa), 1)
  assert.equal(count(run(500_000, true), qa), 0, 'a server may span stages')
  assert.equal(count(run(150_000), qa), 0, 'within the slack')
})

test('memory: stopping asks first, children first, then forces', async () => {
  const sent: string[] = []
  const run = { ticket: 'SRI-1', pids: [1, 2], rssKb: 1, ageMs: 1, server: false }
  assert.deepEqual(stopRun(run, [2], (p, s) => sent.push(`${p} ${s}`)), [1, 2])
  assert.deepEqual(sent, ['2 SIGKILL', '1 SIGTERM'])
  const child = spawn('sleep', ['60'])
  realKill(child.pid as number, 'SIGTERM')
  await once(child, 'exit')
  assert.equal(child.signalCode, 'SIGTERM')
  assert.doesNotThrow(() => realKill(child.pid as number, 'SIGKILL'))
})

/** SRI-1 and SRI-2 running their implement stage, SRI-3 ready; each has a test run (SRI-2's is bigger). */
function busy() {
  const clock = { now: 10_000_000 }
  const d = makeDeps({ now: () => clock.now })
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo', url: 'u', description: 'd', state: 'started' })
  for (const n of [1, 2, 3]) d.world.addIssue(`SRI-${n}`, `T${n}`, { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  startProject(d, 'p1')
  for (const id of ['SRI-1', 'SRI-2']) {
    startTicket(d, id)
    d.store.updateTicket(id, (t) => ({ ...t, status: 'running', stage: 'implement', stages: { implement: { status: 'running', startedAt: clock.now } }, conductorBeat: clock.now + 1e9 }))
  }
  const m = { level: 1, swap: 1, ps: '', folders: '' }
  const path = (id: string) => d.store.getTicket(id)!.worktreePath
  m.ps = ['101 1 100000 00:10 node x/playwright test', '102 101 1000 00:10 chrome', '201 1 900000 00:10 node x/playwright test'].join('\n')
  m.folders = `p101\nn${path('SRI-1')}\np201\nn${path('SRI-2')}/design\n`
  d.world.fail = (c) => (c.cmd === 'sysctl' ? ok(sysctl(m.level, m.swap)) : c.cmd === 'memory_pressure' ? ok(free(70)) : c.cmd === 'ps' ? ok(m.ps) : c.cmd === 'lsof' ? ok(m.folders) : null)
  const killed: string[] = []
  const tick = (ms = 0) => {
    clock.now += ms
    return superviseTick(d, { now: () => clock.now, readRateLimit: () => null, readApiError: () => null, pidAlive: () => true, kill: (p, s) => killed.push(`${p} ${s}`) })
  }
  const rec = (id: string) => d.store.getTicket(id) as TicketRecord
  const sent = (id: string) => d.world.terminals[rec(id).agentTerminal as string].sent
  return { d, m, clock, killed, tick, rec, sent }
}

test('memory guard: parks the heaviest ticket near the ceiling and resumes it when there is room', async () => {
  const { d, m, clock, killed, tick, rec, sent } = busy()
  d.store.updateTicket('SRI-2', (t) => ({ ...t, status: 'needs_input', launch: { ...t.launch!, provider: 'codex' } }))
  m.level = 4
  const r = tick()
  assert.deepEqual(r.status.deferred, ['SRI-2'])
  assert.deepEqual(killed, ['201 SIGTERM'])
  assert.equal(rec('SRI-2').status, 'running')
  assert.match(sent('SRI-2').join('\n'), /parked this ticket because memory is nearly full/)
  assert.ok(r.events.some((e) => e.kind === 'deferred' && /0\.9 GB/.test(e.message)))
  assert.equal(rec('SRI-3')?.agentTerminal, undefined, 'nothing new starts')
  assert.ok(memoryFull(d))
  assert.deepEqual(startReady(d, 'p1'), [])

  // Parked: its conductor only beats.
  const c = conductTick(d, 'SRI-2', true, {})
  assert.deepEqual([c.held, c.heldBy, c.actions.length, rec('SRI-2').conductorBeat], [true, 'memory nearly full', 0, clock.now])
  assert.equal(resumeInterrupted(d, 'SRI-2'), null)

  // Tests that ignored the request, or were started again, are forced without another event.
  assert.equal(tick().events.filter((e) => e.kind === 'cleaned-up').length, 0)
  assert.deepEqual(killed, ['201 SIGTERM', '201 SIGKILL'])
  m.ps = m.ps.replace('201 1', '202 1')
  m.folders = m.folders.replace('p201', 'p202')
  assert.ok(tick().events.some((e) => e.kind === 'cleaned-up' && /of a parked ticket/.test(e.message)))

  // Still critical: the last working ticket is never parked.
  tick(mem.gapMs)
  assert.deepEqual(d.store.getDoc<SupervisorStatus>('supervisor')!.deferred, ['SRI-2'])
  // High: it waits, up to maxDeferMs.
  m.level = 2
  tick(mem.gapMs)
  assert.ok(rec('SRI-2').deferredAt)
  const out: string[] = []
  await runCli(['supervisor', 'status'], d, { out: (s: string) => out.push(s), err: () => {} } as never, {} as never)
  assert.match(out.join('\n'), /memory: high · 70% free · swap 6% of RAM · parked: SRI-2/)
  tick(mem.maxDeferMs)
  assert.equal(rec('SRI-2').deferredAt, null)
  assert.match(sent('SRI-2').join('\n'), /memory has room again/)
  assert.deepEqual(rec('SRI-2').history!.map((h) => h.event).filter((e) => e === 'defer' || e === 'resume'), ['defer', 'resume'])
  assert.ok(memoryFull(d), 'still high')
  clock.now += 11 * 60_000
  assert.equal(memoryFull(d), false, 'a stopped supervisor says nothing')
})

test('memory guard: parks nothing without tests, and does not prompt closed panes or finished stages', () => {
  const { d, m, tick, rec, sent } = busy()
  const { ps } = m
  m.level = 4
  m.ps = ''
  assert.deepEqual(tick().status.deferred, [])
  m.ps = ps
  tick(mem.gapMs)
  assert.ok(rec('SRI-2').deferredAt)
  const before = sent('SRI-2').length
  m.level = 1
  d.store.updateTicket('SRI-2', (t) => ({ ...t, stages: { implement: { ...t.stages.implement!, status: 'done' } } }))
  tick(mem.gapMs)
  assert.equal(rec('SRI-2').deferredAt, null)
  assert.equal(sent('SRI-2').length, before)
  // Its pane is gone: parked all the same, nothing typed.
  m.level = 4
  d.world.terminals[rec('SRI-2').agentTerminal as string].alive = false
  d.store.updateTicket('SRI-2', (t) => ({ ...t, status: 'running', stages: { implement: { status: 'running', startedAt: d.store.now() } } }))
  tick(mem.gapMs)
  assert.equal(sent('SRI-2').length, before)
})

test('memory guard: cleans up leftovers once, forces survivors, and can be switched off', () => {
  const { d, m, clock, killed, tick } = busy()
  m.ps += '\n301 1 1000 00:20 node x/node_modules/.bin/serve .'
  m.folders += `p301\nn${d.store.getTicket('SRI-1')!.worktreePath}\n`
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'done', stage: 'merge', stages: { merge: { status: 'done', finishedAt: clock.now } } }))
  const r = tick()
  assert.deepEqual(r.events.filter((e) => e.kind === 'cleaned-up').map((e) => /test run|server/.exec(e.message)![0]), ['test run', 'server'])
  assert.deepEqual(killed, ['102 SIGTERM', '101 SIGTERM', '301 SIGTERM'])
  assert.equal(tick().events.filter((e) => e.kind === 'cleaned-up').length, 0)
  assert.ok(killed.includes('101 SIGKILL'))
  d.cfg.supervisor.memory.guard = false
  killed.length = 0
  assert.equal(tick().status.memory, null)
  assert.deepEqual(killed, [])
})

test('memory guard: with two tickets parked, the one that has waited longest goes first', () => {
  const { d, m, tick, rec } = busy()
  d.cfg.supervisor.maxAgents = 3
  startTicket(d, 'SRI-3')
  // A record from before providers existed counts as Claude.
  d.store.updateTicket('SRI-1', (t) => ({ ...t, launch: undefined, stage: null }))
  d.store.updateTicket('SRI-3', (t) => ({ ...t, status: 'running', stage: 'implement', stages: { implement: { status: 'running', startedAt: d.store.now() } }, conductorBeat: d.store.now() + 1e9 }))
  m.level = 4
  tick()
  assert.deepEqual(tick(1000).status.deferred, ['SRI-2'], 'one at a time, with a gap')
  assert.deepEqual(tick(mem.gapMs).status.deferred, ['SRI-2', 'SRI-1'])
  m.level = 1
  assert.deepEqual(tick(mem.gapMs).status.deferred, ['SRI-1'])
  assert.deepEqual(tick(mem.gapMs).status.deferred, [])
  assert.equal(rec('SRI-1').deferredAt, null)
})
