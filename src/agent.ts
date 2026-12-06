// The agent pane's process: runs Claude Code for a ticket and relaunches it when the conductor
// asks for a different model or a fresh context. Each process gets its model from --model, so
// switching never touches the user's saved default (which Claude's /model would overwrite).
import type { Deps } from './factory.ts'
import { firstStage, modelFor } from './pipeline.ts'
import type { LaunchSpec, TicketRecord } from './state.ts'

/** Run a command attached to this terminal; resolves with its exit code. */
export type Interactive = (cmd: string, args: string[], env: Record<string, string>) => number

export function initialLaunch(rec: Pick<TicketRecord, 'stage' | 'launch' | 'estimate' | 'labels'>, d: Pick<Deps, 'cfg'>): LaunchSpec {
  return {
    model: rec.launch?.model ?? modelFor(rec.stage ?? firstStage(), rec, d.cfg),
    resume: Boolean(rec.stage),
    seq: (rec.launch?.seq ?? 0) + 1
  }
}

export function claudeArgs(d: Pick<Deps, 'cfg'>, l: LaunchSpec): string[] {
  return ['--model', l.model, '--permission-mode', d.cfg.agent.permissionMode, ...(l.resume ? ['--continue'] : [])]
}

/**
 * Launch Claude for the ticket, and again each time the conductor bumps `launch.seq` before the
 * previous process exits. Returns when Claude exits without a pending relaunch (the person quit,
 * or the ticket is gone). Returns the number of launches.
 */
export function agentLoop(d: Deps, identifier: string, spawn: Interactive, log: (s: string) => void): number {
  let launched = 0
  let lastSeq = -1
  for (;;) {
    const rec = d.store.getTicket(identifier)
    if (!rec?.launch || rec.launch.seq === lastSeq) return launched
    const l = rec.launch
    lastSeq = l.seq
    d.store.updateTicket(identifier, (t) => ({ ...t, agentSeq: l.seq }))
    log(`${identifier}: launching ${d.cfg.agent.command} on ${l.model}${l.resume ? ' (continuing conversation)' : ' (fresh context)'}`)
    launched++
    spawn(d.cfg.agent.command, claudeArgs(d, l), { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(d.cfg.agent.autoCompactPct) })
  }
}
