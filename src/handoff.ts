// Handing a ticket from one agent to another, whether the factory does it or a person asks. The
// worktree (commits and uncommitted work) stays; the new agent starts a fresh session and reads a
// handoff note, kept outside the repo so it never shows up in a commit.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tuned } from './agentsettings.ts'
import { sleepMs } from './exec.ts'
import { startTicket, syncSidebar, type Deps } from './factory.ts'
import { PROVIDER_IDS, PROVIDER_LABEL, providerModel, providerPrompt, providerState, unavailableReason, type ProviderId, type ProviderState } from './providers.ts'
import { withHistory } from './question.ts'
import type { LaunchSpec, TicketRecord } from './state.ts'

export function handoffPath(d: Deps, id: string): string {
  return join(d.store.root, 'handoff', `${id}.md`)
}

/** Write what any agent (or person) needs to carry the ticket on; returns the file's path. */
export function writeHandoffNote(d: Deps, rec: TicketRecord): string {
  const cwd = rec.worktreePath
  const git = (...args: string[]) => {
    const r = cwd ? d.run('git', ['-C', cwd, ...args]) : null
    return r?.code === 0 && r.stdout.trim() ? r.stdout.trim() : '(none)'
  }
  const history = (rec.history ?? []).slice(-15).map((h) => `- ${new Date(h.at).toISOString()} ${h.stage ?? '-'} ${h.event}${h.note ? `: ${h.note}` : ''}`)
  const file = handoffPath(d, rec.identifier)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `# Handoff: ${rec.identifier} ${rec.title}

- Workspace: ${cwd ?? '(not created yet)'}
- Stage: ${rec.stage ?? '(not started)'} (${(rec.stage && rec.stages[rec.stage]?.status) || 'pending'})
- Last agent: ${PROVIDER_LABEL[rec.launch?.provider ?? 'claude']}
- Plan: .sf/tickets/${rec.identifier}.md
- Stage instructions: ${join(d.factoryRoot, 'skills', 'sf-stage', 'SKILL.md')}
- When the stage is finished: \`sf stage ${rec.identifier} ${rec.stage ?? 'plan'} done\`

## Commits on this branch
${git('log', '--oneline', `origin/${d.cfg.github.baseBranch}..HEAD`)}

## Uncommitted changes (keep them)
${git('status', '--short')}

## Recent history
${history.join('\n') || '(none)'}
`)
  return file
}

export interface HandoffOptions {
  /** Why, for the ticket's history (default: asked for by a person). */
  reason?: string
  state?: ProviderState
  sleep?: (ms: number) => void
  /** Extra Ctrl-C presses while the old CLI has not made way for the new one. */
  retries?: number
}

/** Move a ticket to agent `to`, mid-stage if need be. Usage limits do not block an explicit handoff. */
export function handoff(base: Deps, id: string, to: string, opts: HandoffOptions = {}): TicketRecord {
  const d = tuned(base)
  const rec = d.store.getTicket(id)
  if (!rec?.launch) throw new Error(`${id} has not been started`)
  if (rec.status === 'done' || rec.status === 'closed') throw new Error(`${id} is finished`)
  if (!(PROVIDER_IDS as readonly string[]).includes(to)) throw new Error(`unknown agent: ${to} (use ${PROVIDER_IDS.join(', ')})`)
  const next = to as ProviderId
  const from = rec.launch.provider ?? 'claude'
  const alive = Boolean(rec.agentTerminal && d.orca.terminalAlive(rec.agentTerminal))
  if (next === from && alive) throw new Error(`${id} is already on ${PROVIDER_LABEL[next]}`)
  const state = opts.state ?? providerState({ ...d, cfg: { ...d.cfg, providers: { ...d.cfg.providers, order: [...PROVIDER_IDS] } } })
  const blocked = unavailableReason(d.cfg, next, state, d.store.now())
  if (blocked === 'not installed' || blocked === 'not signed in') throw new Error(`${PROVIDER_LABEL[next]} is ${blocked}`)

  const note = writeHandoffNote(d, rec)
  const stage = rec.stage ?? null
  const midStage = Boolean(stage && rec.stages[stage]?.status !== 'done')
  const model = stage ? (providerModel(d.cfg, next, stage, rec) ?? '') : ''
  const launch: LaunchSpec = { provider: next, model, resume: false, fresh: true, seq: rec.launch.seq + 1 }
  const switched = (r: TicketRecord): TicketRecord =>
    withHistory(
      {
        ...r,
        launch: { ...launch, seq: alive ? launch.seq : (r.launch as LaunchSpec).seq },
        pendingPrompt: midStage ? providerPrompt(next, id, stage as NonNullable<typeof stage>, d.factoryRoot, true, note, d.cfg) : null,
        status: 'running',
        question: null,
        stages: midStage ? { ...r.stages, [stage as string]: { ...r.stages[stage as NonNullable<typeof stage>], status: 'running', provider: next, model: model || undefined } } : r.stages
      },
      { at: d.store.now(), stage, event: 'switch', provider: next, model: model || undefined, note: `${opts.reason ?? `${from} handed off by a person`} → ${next}` }
    )

  if (!alive) {
    // No pane to switch in: record the new agent first, so the new pane launches it.
    d.store.updateTicket(id, (r) => ({ ...r, launch, agentTerminal: undefined }))
    startTicket(d, id, { force: true })
    const out = d.store.updateTicket(id, switched)
    syncSidebar(d, out)
    return out
  }
  const out = d.store.updateTicket(id, switched)
  const term = rec.agentTerminal as string
  const stop = () => d.orca.send(term, '\x03', false)
  stop()
  stop()
  const sleep = opts.sleep ?? sleepMs
  for (let i = 0; i < (opts.retries ?? 3); i++) {
    sleep(1500)
    if (d.store.getTicket(id)?.agentSeq === launch.seq) break
    stop()
  }
  syncSidebar(d, out)
  return out
}
