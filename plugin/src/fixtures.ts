// Shared fixtures for plugin tests and `orca plugin check` scenarios.
import type { Snapshot, TicketRecord } from './model.ts'
import { buildSnapshot } from './model.ts'

export const projects = [
  { id: 'p1', name: 'Demo App', repo: 'octo/demo-app', phase: 'planned', run: { state: 'running' as const, runs: 2, level: 1, log: [{ at: 1, kind: 'stage', message: 'stage 2 of 3: SRI-3' }] } },
  { id: 'p2', name: 'Paused App', phase: 'planned', run: { state: 'paused' as const, runs: 1, level: 0, log: [] } },
  { id: 'p3', name: 'Fresh App', phase: 'planned' },
  { id: 'p4', name: 'Unplanned', phase: 'bootstrapped' }
]

export const tickets: TicketRecord[] = [
  { identifier: 'SRI-1', projectId: 'p1', title: 'Scaffold the repo', status: 'done', stage: 'merge', stages: { plan: { status: 'done', model: 'claude-opus-5-5' }, implement: { status: 'done' }, merge: { status: 'done' } }, prUrl: 'https://github.com/octo/demo-app/pull/1', updatedAt: 1 },
  { identifier: 'SRI-2', projectId: 'p1', title: 'Build the API', status: 'needs_input', stage: 'implement', stages: { plan: { status: 'done', model: 'claude-opus-5-5' }, implement: { status: 'running', model: 'claude-sonnet-5-5' } }, contextTokens: 140_000, run: 2, launch: { provider: 'codex', model: '' }, question: { kind: 'permission', prompt: 'npm test && git push\nDo you want to proceed?', options: [{ key: '1', label: 'Yes' }, { key: '2', label: 'No' }], at: 5 }, history: [{ at: 1, stage: 'plan', event: 'start', model: 'claude-opus-5-5', run: 2 }, { at: 2, stage: 'plan', event: 'done', note: 'planned', run: 2 }, { at: 3, stage: 'implement', event: 'needs-input', run: 2 }, { at: 4, stage: null, event: 'answer', note: 'ok' }, { at: 5, stage: 'implement', event: 'fail' }], updatedAt: 2 },
  { identifier: 'SRI-3', projectId: 'p1', title: 'Write the docs', status: 'running', stage: 'code_review', stages: { plan: { status: 'done' }, implement: { status: 'done' }, commit_push: { status: 'done' }, advisor: { status: 'done' }, simplify: { status: 'done' }, security_review: { status: 'done' }, code_review: { status: 'running', model: 'claude-opus-5-5' } }, contextTokens: 40_000, launch: { model: 'claude-opus-5-5' }, updatedAt: 3 },
  { identifier: 'SRI-4', projectId: 'p1', title: 'Wire the UI', status: 'ready', stages: {}, updatedAt: 4 },
  { identifier: 'SRI-5', projectId: 'p1', title: 'Old work', status: 'closed', stages: {}, updatedAt: 5 }
]

export const snapshot: Snapshot = buildSnapshot(tickets, projects, { actionCenterUrl: 'http://127.0.0.1:4777', compactWarnPct: 60 })
