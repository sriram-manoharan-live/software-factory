// Shared fixtures for plugin tests and `orca plugin check` scenarios.
import type { Snapshot, TicketRecord } from './model.ts'
import { buildSnapshot } from './model.ts'

export const projects = [{ id: 'p1', name: 'Demo App', repo: 'octo/demo-app' }]

export const tickets: TicketRecord[] = [
  { identifier: 'SRI-1', projectId: 'p1', title: 'Scaffold the repo', status: 'done', stage: 'merge', stages: { plan: { status: 'done', model: 'claude-opus-5-5' }, implement: { status: 'done' }, merge: { status: 'done' } }, prUrl: 'https://github.com/octo/demo-app/pull/1', updatedAt: 1 },
  { identifier: 'SRI-2', projectId: 'p1', title: 'Build the API', status: 'needs_input', stage: 'implement', stages: { plan: { status: 'done', model: 'claude-opus-5-5' }, implement: { status: 'running', model: 'claude-sonnet-5-5' } }, contextTokens: 140_000, updatedAt: 2 },
  { identifier: 'SRI-3', projectId: 'p1', title: 'Write the docs', status: 'running', stage: 'code_review', stages: { plan: { status: 'done' }, implement: { status: 'done' }, commit_push: { status: 'done' }, advisor: { status: 'done' }, simplify: { status: 'done' }, security_review: { status: 'done' }, code_review: { status: 'running', model: 'claude-opus-5-5' } }, contextTokens: 40_000, updatedAt: 3 },
  { identifier: 'SRI-4', projectId: 'p1', title: 'Wire the UI', status: 'ready', stages: {}, updatedAt: 4 },
  { identifier: 'SRI-5', projectId: 'p1', title: 'Old work', status: 'closed', stages: {}, updatedAt: 5 }
]

export const snapshot: Snapshot = buildSnapshot(tickets, projects, { actionCenterUrl: 'http://127.0.0.1:4777', compactWarnPct: 60 })
