import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runCli } from '../src/cli.ts'
import { conductTick } from '../src/conductor.ts'
import { answerDesign, askDesign, askLevelByName, askLevelOf, parseOptions, setAskLevel, wantsAnswer } from '../src/design.ts'
import { autoAnswer } from '../src/autonomy.ts'
import { bootstrapProject, markPlanned, projectView, startTicket } from '../src/factory.ts'
import { api, ViewCache } from '../src/server.ts'
import { makeDeps, tmp } from './fake.ts'

function seeded() {
  const d = makeDeps()
  d.world.wtRoot = tmp('sf-wt-')
  d.world.projects.push({ id: 'p1', name: 'Demo App', url: 'u', description: 'd', state: 'started' })
  d.world.addIssue('SRI-1', 'One', { project: { id: 'p1' } })
  bootstrapProject(d, { id: 'p1', name: 'Demo App', statusType: 'started' }, { launchPlanner: false })
  markPlanned(d, 'p1')
  const rec = startTicket(d, 'SRI-1')
  return { d, rec }
}
const ask = { level: 'major' as const, title: 'Which database?', context: 'Storage choice', options: [{ label: 'Postgres', detail: 'relational' }, { label: 'SQLite' }], recommend: 2 }

test('wantsAnswer: none asks nothing, major asks major, all asks both', () => {
  assert.deepEqual((['none', 'major', 'all'] as const).map((a) => [wantsAnswer(a, 'major'), wantsAnswer(a, 'minor')]), [[false, false], [true, false], [true, true]])
})

test('by default agents are told to decide; the ask level is per project and validated', () => {
  const { d } = seeded()
  assert.equal(askLevelOf(d, 'p1'), 'none')
  const r = askDesign(d, 'SRI-1', ask)
  assert.equal(r.asked, false)
  assert.match(r.message, /Not asking.*option 2, "SQLite"/)
  assert.equal(d.store.getTicket('SRI-1')!.question ?? null, null)
  assert.throws(() => setAskLevel(d, 'p1', 'loud'), /ask level must be/)
  assert.throws(() => setAskLevel(d, 'nope', 'all'), /unknown project/)
  assert.equal(setAskLevel(d, 'demo app', 'major').askLevel, 'major')
  assert.equal(askLevelByName(d, 'P1'), 'major')
  assert.throws(() => askLevelByName(d, 'nope'), /unknown project/)
  d.cfg.pipeline.askLevel = 'all'
  d.store.updateProject('p1', (p) => ({ ...p, askLevel: undefined }))
  assert.equal(askLevelOf(d, 'p1'), 'all')
  assert.equal(projectView(d, 'p1').askLevel, 'all')
})

test('major level asks major questions, and minor ones are decided by the agent', () => {
  const { d } = seeded()
  setAskLevel(d, 'p1', 'major')
  const minor = askDesign(d, 'SRI-1', { ...ask, level: 'minor', recommend: undefined })
  assert.equal(minor.asked, false)
  assert.match(minor.message, /option 1, "Postgres"/)
  const r = askDesign(d, 'SRI-1', { ...ask, recommend: 9 })
  assert.equal(r.asked, true)
  const t = d.store.getTicket('SRI-1')!
  assert.equal(t.status, 'needs_input')
  assert.deepEqual([t.question!.kind, t.question!.level, t.question!.recommended, t.question!.options.map((o) => o.key)], ['design', 'major', '2', ['1', '2']])
  assert.equal(t.history!.at(-1)!.event, 'needs-input')
  assert.equal(askDesign(d, 'SRI-1', { ...ask, context: undefined, recommend: undefined }).question!.prompt, 'Which database?')
  assert.throws(() => askDesign(d, 'NOPE-1', ask), /unknown ticket/)
  assert.throws(() => askDesign(d, 'SRI-1', { ...ask, title: ' ' }), /needs a title/)
  assert.throws(() => askDesign(d, 'SRI-1', { ...ask, options: [{ label: 'x' }] }), /two options/)
})

test('a design question waits (never auto-answered, kept by the conductor) until you answer it', () => {
  const { d, rec } = seeded()
  setAskLevel(d, 'p1', 'all')
  d.store.updateTicket('SRI-1', (t) => ({ ...t, stage: 'implement', stages: { implement: { status: 'running' } } }))
  askDesign(d, 'SRI-1', ask)
  assert.equal(autoAnswer(d, d.store.getTicket('SRI-1')!), false)
  d.world.agents.push({ state: 'blocked', worktreeId: `repo-1::${d.world.wtRoot}/sri-1`, terminalHandle: rec.agentTerminal!, sessionId: 's' })
  const tick = () => conductTick(d, 'SRI-1', true, { readTokens: () => null, readBackground: () => [], sleep: () => {} })
  // the conductor saw the agent idle just before the question landed: it keeps the design question
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'running' }))
  tick()
  const kept = d.store.getTicket('SRI-1')!
  assert.equal(kept.status, 'needs_input')
  assert.equal(kept.question!.kind, 'design')
  assert.equal(kept.history!.filter((h) => h.event === 'needs-input').length, 1)
  // an ordinary question left over from before is replaced by what the screen shows
  d.store.updateTicket('SRI-1', (t) => ({ ...t, status: 'running', question: { kind: 'choice', prompt: 'old', options: [], at: 0 } }))
  tick()
  assert.notEqual(d.store.getTicket('SRI-1')!.question?.prompt, 'old')
  askDesign(d, 'SRI-1', ask)
  assert.throws(() => answerDesign(d, 'SRI-1', '', ''), /choose one of 1, 2/)
  const done = answerDesign(d, 'SRI-1', '1', 'use the managed one')
  assert.equal(done.status, 'running')
  assert.equal(done.question, null)
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /Decision on "Which database\?": 1\. Postgres\. use the managed one\. Carry on/)
  assert.throws(() => answerDesign(d, 'SRI-1', '1'), /no design question waiting/)
  assert.throws(() => answerDesign(d, 'NOPE-1', '1'), /no design question waiting/)

  askDesign(d, 'SRI-1', ask)
  answerDesign(d, 'SRI-1', 'my own idea', 'with a note')
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /: your own\. my own idea\. with a note\./)
  askDesign(d, 'SRI-1', ask)
  answerDesign(d, 'SRI-1', '2')
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /2\. SQLite\. Carry on/)
})

test('parseOptions reads label::detail lists', () => {
  assert.deepEqual(parseOptions('A::fast::really|B'), [{ label: 'A', detail: 'fast::really' }, { label: 'B' }])
  assert.throws(() => parseOptions('only one'), /2 to 6 options/)
  assert.throws(() => parseOptions('A|'), /2 to 6 options/)
  assert.throws(() => parseOptions('1|2|3|4|5|6|7'), /2 to 6 options/)
})

test('CLI and API: ask-level, ask, answer a design question', async () => {
  const { d, rec } = seeded()
  const out: string[] = []
  const io = { env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s) }
  const run = (...a: string[]) => runCli(a, d, io, { spawn: () => 0 } as never)
  await run('ask-level', 'Demo App')
  assert.match(out.at(-1)!, /design questions none/)
  await run('ask-level', 'Demo App', 'major')
  assert.match(out.at(-1)!, /design questions major/)
  await run('ask-level', 'Demo App')
  assert.match(out.at(-1)!, /design questions major/)
  await assert.rejects(run('ask-level'), /missing project/)
  const flags = ['--level', 'major', '--title', 'Which database?', '--options', 'Postgres::relational|SQLite', '--recommend', '2', '--context', 'why']
  await run('ask', 'SRI-1', ...flags)
  assert.match(out.at(-1)!, /^Asked \(major\)/)
  await run('ask', 'SRI-1', '--level', 'minor', '--title', 't', '--options', 'A|B')
  assert.match(out.at(-1)!, /Not asking/)
  await assert.rejects(run('ask', 'SRI-1', '--level', 'huge'), /--level must be/)
  await run('answer', 'SRI-1', '2', '--note', 'cheap')
  assert.match(out.at(-1)!, /SRI-1 ← /)
  assert.match(d.world.sentTo(rec.agentTerminal!).at(-1)!, /2\. SQLite\. cheap/)

  askDesign(d, 'SRI-1', ask)
  const cache = new ViewCache(0)
  assert.equal((api(d, cache, 'POST', '/api/projects/p1/ask-level', { level: 'all' }).body as { askLevel: string }).askLevel, 'all')
  assert.equal(api(d, cache, 'POST', '/api/tickets/SRI-1/answer', { choice: '1', note: 'n' }).status, 200)
  askDesign(d, 'SRI-1', ask)
  assert.equal(api(d, cache, 'POST', '/api/tickets/SRI-1/answer', { answer: '2' }).status, 200)
  askDesign(d, 'SRI-1', ask)
  assert.throws(() => api(d, cache, 'POST', '/api/tickets/SRI-1/answer', {}), /choose one of/)
})

test('stage prompts: defaults are in the config, custom text is added to the stage prompt', async () => {
  const { defaultConfig, validateConfig } = await import('../src/config.ts')
  const { DEFAULT_PROMPTS, customPrompt, promptTable } = await import('../src/prompts.ts')
  const { providerPrompt } = await import('../src/providers.ts')
  const cfg = defaultConfig('/h')
  assert.deepEqual(cfg.prompts, DEFAULT_PROMPTS)
  assert.equal(customPrompt(cfg, 'qa'), '')
  assert.equal(promptTable(cfg).every((r) => !r.custom), true)
  assert.equal(providerPrompt('claude', 'SRI-1', 'qa', '/f', false, undefined, cfg), '/sf-stage SRI-1 qa')
  cfg.prompts.qa = 'Also test   dark mode.\nAnd print.'
  assert.equal(customPrompt(cfg, 'qa'), 'Also test dark mode. And print.')
  assert.equal(promptTable(cfg).find((r) => r.stage === 'qa')!.custom, true)
  assert.match(providerPrompt('claude', 'SRI-1', 'qa', '/f', false, undefined, cfg), /^\/sf-stage SRI-1 qa Custom instructions for this stage \(follow them over the defaults where they differ\): Also test dark mode\. And print\.$/)
  assert.match(providerPrompt('codex', 'SRI-1', 'qa', '/f', false, undefined, cfg), /Custom instructions[^]*dark mode\. And print\. Report it with/)
  delete (cfg.prompts as Record<string, string>).plan
  assert.equal(promptTable(cfg).find((r) => r.stage === 'plan')!.prompt, DEFAULT_PROMPTS.plan)
  assert.equal(customPrompt({ prompts: {} as never }, 'plan'), '')
  ;(cfg.prompts as Record<string, string>).bogus = 'x'
  assert.throws(() => validateConfig(cfg), /unknown stage in prompts: bogus/)

  const { d } = seeded()
  const out: string[] = []
  const io = { env: {}, out: (s: string) => out.push(s), err: (s: string) => out.push(s) }
  d.cfg.prompts.qa = 'Also test dark mode.'
  await runCli(['prompts'], d, io, { spawn: () => 0 } as never)
  assert.match(out.join('\n'), /plan\n {2}Read the ticket[^]*qa {2}\(custom\)\n {2}Also test dark mode\./)
  out.length = 0
  await runCli(['prompts', 'merge'], d, io, { spawn: () => 0 } as never)
  assert.equal(out.length, 1)
  await assert.rejects(runCli(['prompts', 'nope'], d, io, { spawn: () => 0 } as never), /unknown stage/)
})
