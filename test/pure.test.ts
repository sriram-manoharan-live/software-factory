import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { configPath, LEAN_SKIP, deepMerge, defaultConfig, loadConfig, validateConfig } from '../src/config.ts'
import { backgroundTasksForCwd, claudeProjectDir, contextTokensForCwd, contextTokensFromTranscript, latestTranscript, pendingBackgroundTasks } from '../src/context.ts'
import { buildGraph, compareIds, CycleError, findCycle, layoutGraph, readyTickets } from '../src/graph.ts'
import { contextActionBefore, contextPct, firstStage, isComplex, modelFor, nextStage, STAGES, stageDef, stagePrompt } from '../src/pipeline.ts'
import { deriveRunningStatus, sidebarName, STATUS_COLOR, STATUS_ICON, statusFromLinear } from '../src/status.ts'
import { tmp } from './fake.ts'

const cfg = defaultConfig('/h')

test('config: defaults, deep merge, file loading and validation', () => {
  assert.equal(cfg.linear.apiKeyFile, '/h/linear.key')
  assert.deepEqual(deepMerge({ a: { b: 1, c: 2 }, d: [1] }, { a: { b: 9 }, d: [2] }), { a: { b: 9, c: 2 }, d: [2] })
  assert.equal(deepMerge(1, undefined), 1)
  assert.equal(deepMerge({ a: 1 }, 'x'), 'x')
  assert.equal(configPath({ SF_CONFIG: '/x.json' }), '/x.json')
  assert.equal(configPath({ SF_HOME: '/y' }), '/y/config.json')
  assert.match(configPath({}), /\.software-factory\/config\.json$/)

  const home = tmp()
  assert.equal(loadConfig({ SF_HOME: home }).home, home)
  assert.match(loadConfig({ SF_CONFIG: join(home, 'absent.json') }).home, /\.software-factory$/)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ linear: { teamKey: 'SRI' }, models: { qa: 'claude-opus-5-5' } }))
  const loaded = loadConfig({ SF_HOME: home })
  assert.equal(loaded.linear.teamKey, 'SRI')
  assert.equal(loaded.linear.states.done, 'Done')
  assert.equal(loaded.models.qa, 'claude-opus-5-5')
  assert.equal(loaded.models.plan, 'claude-opus-5-5')
  assert.equal(loadConfig({ SF_CONFIG: join(home, 'config.json'), SF_HOME: home }).linear.teamKey, 'SRI')

  const bad = defaultConfig('/h')
  bad.context.clearBefore = ['nope' as never]
  ;(bad.models as Record<string, string>).bogus = 'x'
  bad.agent.autoCompactPct = 5
  assert.throws(() => validateConfig(bad), /unknown stage in context policy: nope.*unknown stage in models: bogus.*autoCompactPct/)
  const hi = defaultConfig('/h')
  hi.agent.autoCompactPct = 99
  assert.throws(() => validateConfig(hi), /autoCompactPct/)
})

test('pipeline: order, next stage, models, context policy', () => {
  assert.equal(firstStage(), 'plan')
  assert.equal(STAGES.length, 13)
  assert.equal(stageDef('qa').label, 'Manual QA')
  assert.throws(() => stageDef('nope'), /unknown stage/)
  assert.equal(nextStage('plan', cfg), 'implement')
  assert.equal(nextStage('qa', cfg), 'merge')
  const lean = { pipeline: { ...cfg.pipeline, skipStages: [...LEAN_SKIP] } }
  assert.equal(nextStage('commit_push', lean), 'sync_main', 'lean tickets skip every review stage')
  assert.equal(nextStage('implement', lean), 'commit_push')
  assert.equal(nextStage('merge', cfg), null)
  assert.equal(nextStage('qa', { pipeline: { ...cfg.pipeline, autoMerge: false } }), null)

  assert.equal(isComplex({}, cfg), false)
  assert.equal(isComplex({ estimate: 5 }, cfg), true)
  assert.equal(isComplex({ labels: ['Complex'] }, cfg), true)
  assert.equal(modelFor('implement', { estimate: 1 }, cfg), 'claude-sonnet-5-5')
  assert.equal(modelFor('implement', { estimate: 8 }, cfg), 'claude-opus-5-5')
  assert.equal(modelFor('code_review', {}, cfg), 'claude-opus-5-5')
  const partial = { ...cfg, models: { default: 'm-default' } as typeof cfg.models }
  assert.equal(modelFor('qa', {}, partial), 'm-default')

  assert.equal(contextActionBefore('qa', null, cfg), 'clear')
  assert.equal(contextActionBefore('advisor', 10, cfg), 'compact')
  assert.equal(contextActionBefore('implement', 130_000, cfg), 'compact')
  assert.equal(contextActionBefore('implement', 1_000, cfg), 'none')
  assert.equal(contextActionBefore('implement', null, cfg), 'none')
  assert.equal(contextPct(null, cfg), null)
  assert.equal(contextPct(100_000, cfg), 50)
  assert.equal(contextPct(900_000, cfg), 100)
  assert.equal(stagePrompt('SRI-1', 'qa'), '/sf-stage SRI-1 qa')
})

test('status: sidebar names, derived status, Linear mapping', () => {
  assert.equal(Object.keys(STATUS_COLOR).length, Object.keys(STATUS_ICON).length)
  assert.equal(sidebarName('SRI-1', 'Short', 'done', 'Merge'), '✅ SRI-1 Short')
  assert.equal(sidebarName('SRI-1', 'Short', 'running', 'Plan'), '🟡 SRI-1 Short · Plan')
  assert.equal(sidebarName('SRI-1', 'x'.repeat(50), 'needs_input', null), `🔴 SRI-1 ${'x'.repeat(39)}…`)
  assert.equal(deriveRunningStatus('blocked', false), 'needs_input')
  assert.equal(deriveRunningStatus('waiting', true), 'needs_input')
  assert.equal(deriveRunningStatus('done', false), 'needs_input')
  assert.equal(deriveRunningStatus('done', true), 'running')
  assert.equal(deriveRunningStatus('working', false), 'running')
  assert.equal(deriveRunningStatus(null, false), 'running')
  assert.equal(statusFromLinear('completed', false), 'done')
  assert.equal(statusFromLinear('canceled', true), 'closed')
  assert.equal(statusFromLinear('duplicate', true), 'closed')
  assert.equal(statusFromLinear('unstarted', true), 'ready')
  assert.equal(statusFromLinear('started', false), 'blocked')
})

test('graph: levels, edges, external deps, ready set, layout', () => {
  const g = buildGraph([
    { id: 'SRI-10', title: 'ui', blockedBy: ['SRI-3', 'SRI-2'] },
    { id: 'SRI-2', title: 'scaffold', blockedBy: [] },
    { id: 'SRI-3', title: 'api', blockedBy: ['SRI-2', 'SRI-2', 'OTHER-1'] },
    { id: 'SRI-4', title: 'docs', blockedBy: ['SRI-2'] }
  ])
  assert.deepEqual(g.levels, [['SRI-2'], ['SRI-3', 'SRI-4'], ['SRI-10']])
  assert.deepEqual(g.nodes['SRI-3'].external, ['OTHER-1'])
  assert.deepEqual(g.nodes['SRI-2'].blocks, ['SRI-3', 'SRI-4', 'SRI-10'])
  assert.deepEqual(g.edges[0], { from: 'SRI-2', to: 'SRI-3' })
  assert.equal(compareIds('SRI-2', 'SRI-10') < 0, true)

  const done = new Set(['SRI-2'])
  assert.deepEqual(readyTickets(g, (id) => done.has(id), () => false), ['SRI-3', 'SRI-4'])
  assert.deepEqual(readyTickets(g, (id) => done.has(id), (id) => id === 'SRI-3'), ['SRI-4'])

  const L = layoutGraph(g)
  assert.deepEqual(L.nodes['SRI-2'], { x: 24, y: 24, w: 220, h: 72 })
  assert.equal(L.nodes['SRI-4'].y, 24 + 96)
  assert.equal(L.width, 24 * 2 + 3 * 260 - 40)
  assert.equal(L.height, 24 * 2 + 2 * 96 - 24)
  assert.match(L.edges[0].path, /^M244,60 C/)
  const empty = layoutGraph(buildGraph([]))
  assert.equal(empty.width, 24 * 2 + 220)

  assert.throws(() => buildGraph([{ id: 'A', title: '', blockedBy: [] }, { id: 'A', title: '', blockedBy: [] }]), /duplicate/)
  assert.throws(
    () => buildGraph([{ id: 'A', title: '', blockedBy: ['C'] }, { id: 'B', title: '', blockedBy: ['A'] }, { id: 'C', title: '', blockedBy: ['B'] }]),
    (e: unknown) => e instanceof CycleError && e.cycle.join(',') === 'A,C,B,A'
  )
  assert.deepEqual(findCycle({ A: ['A'] }), ['A', 'A'])
  assert.equal(findCycle({ A: ['B', 'X'], B: [], C: ['B'] }), null)
  assert.deepEqual(findCycle({ A: ['B'], B: ['C'], C: ['B'] }), ['B', 'C', 'B'])
})

test('context: transcript token accounting', () => {
  const row = (o: object) => JSON.stringify(o)
  const text = [
    row({ type: 'assistant', message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
    'not json',
    row({ type: 'assistant', isSidechain: true, message: { usage: { input_tokens: 999 } } }),
    row({ type: 'user', message: {} }),
    row({ type: 'assistant', message: { usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 2 } } }),
    row({ type: 'assistant', message: {} }),
    ''
  ].join('\n')
  assert.equal(contextTokensFromTranscript(text), 117)
  assert.equal(contextTokensFromTranscript(row({ type: 'assistant', message: { usage: {} } })), 0)
  assert.equal(contextTokensFromTranscript(text + row({ type: 'summary' })), 0)
  assert.equal(contextTokensFromTranscript(''), null)
  assert.equal(contextTokensFromTranscript(text + '\n{truncated'), 117)

  const home = tmp()
  assert.equal(claudeProjectDir('/a b/c', home), join(home, 'projects', '-a-b-c'))
  assert.equal(latestTranscript(join(home, 'missing')), null)
  assert.equal(contextTokensForCwd('/a b/c', home), null)
  const dir = claudeProjectDir('/a b/c', home)
  mkdirSync(dir, { recursive: true })
  assert.equal(latestTranscript(dir), null)
  writeFileSync(join(dir, 'old.jsonl'), row({ type: 'assistant', message: { usage: { input_tokens: 1 } } }))
  writeFileSync(join(dir, 'new.jsonl'), row({ type: 'assistant', message: { usage: { input_tokens: 42 } } }))
  writeFileSync(join(dir, 'tie.jsonl'), '')
  utimesSync(join(dir, 'old.jsonl'), 1, 1)
  utimesSync(join(dir, 'new.jsonl'), 3, 3)
  utimesSync(join(dir, 'tie.jsonl'), 3, 3)
  assert.equal(latestTranscript(dir), join(dir, 'new.jsonl'))
  assert.equal(contextTokensForCwd('/a b/c', home), 42)
})

test('context: pending background subagents and shell tasks', () => {
  const row = (o: object) => JSON.stringify(o)
  const launchedAgent = row({ type: 'user', toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a1' } })
  const launchedShell = row({ type: 'user', toolUseResult: { backgroundTaskId: 'b2' } })
  const syncTool = row({ type: 'user', toolUseResult: { isAsync: false, agentId: 'a9' } })
  const done = (id: string) => row({ type: 'user', message: { content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>` } })
  const text = [launchedAgent, 'garbage', '', launchedShell, syncTool, row({ type: 'assistant', message: { content: '<task-id>b2</task-id>' } })].join('\n')
  assert.deepEqual(pendingBackgroundTasks(text), ['a1', 'b2'], 'assistant echoes do not count as completion')
  assert.deepEqual(pendingBackgroundTasks(text + '\n' + done('a1')), ['b2'])
  assert.deepEqual(pendingBackgroundTasks([text, done('a1'), done('b2')].join('\n')), [])
  assert.deepEqual(pendingBackgroundTasks(row({ type: 'user', message: {} })), [])
  // newer Claude Code records completions as queue-operation / queued-command attachment rows
  const queued = row({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>' })
  const attached = row({ type: 'attachment', attachment: { type: 'queued_command', prompt: '<task-notification>\n<task-id>b2</task-id>' } })
  assert.deepEqual(pendingBackgroundTasks([text, queued].join('\n')), ['b2'])
  assert.deepEqual(pendingBackgroundTasks([text, queued, attached].join('\n')), [])
  const home = tmp()
  assert.deepEqual(backgroundTasksForCwd('/w', home), [])
  const dir = claudeProjectDir('/w', home)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 's.jsonl'), launchedAgent)
  assert.deepEqual(backgroundTasksForCwd('/w', home), ['a1'])
})
