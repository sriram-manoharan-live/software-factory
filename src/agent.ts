// The agent pane's process: runs the ticket's agent (Claude Code, Codex or Cursor) and relaunches
// it when the conductor asks for a different provider, model or a fresh context. Each process gets
// its model on the command line, so switching never touches the user's saved default model.
import type { Deps } from './factory.ts'
import { firstStage, modelFor } from './pipeline.ts'
import { PROVIDER_LABEL, providerArgs, providerCommand, providerEnv } from './providers.ts'
import type { LaunchSpec, TicketRecord } from './state.ts'

/** Run a command attached to this terminal; resolves with its exit code. */
export type Interactive = (cmd: string, args: string[], env: Record<string, string>) => number

export function initialLaunch(rec: Pick<TicketRecord, 'stage' | 'launch' | 'estimate' | 'labels'>, d: Pick<Deps, 'cfg'>): LaunchSpec {
  return {
    provider: rec.launch?.provider ?? 'claude',
    model: rec.launch?.model ?? modelFor(rec.stage ?? firstStage(), rec, d.cfg),
    resume: Boolean(rec.stage) && !rec.launch?.fresh,
    seq: (rec.launch?.seq ?? 0) + 1
  }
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
    const provider = l.provider ?? 'claude'
    const cmd = providerCommand(d.cfg, provider, d.run) ?? (provider === 'claude' ? d.cfg.agent.command : d.cfg.providers[provider].command)
    log(`${identifier}: launching ${PROVIDER_LABEL[provider]} on ${l.model || 'its default model'}${l.resume ? ' (continuing conversation)' : ' (fresh context)'}`)
    launched++
    spawn(cmd, providerArgs(d.cfg, provider, l.model || null, l.resume), { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(d.cfg.agent.autoCompactPct), ...providerEnv(d, provider) })
  }
}
