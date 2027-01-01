// Agent providers (Claude Code, Codex, Cursor) and failover between them. When a ticket starts, the
// conductor gives it the provider the last ticket got, or the next one round `providers.order` once
// that one is at `providers.switchAtPct` of its usage limits or otherwise unusable; the ticket keeps it.
// Only a signed-out or uninstalled provider moves a ticket mid-pipeline, with a hand-off prompt.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { FactoryConfig, StageId } from './config.ts'
import type { Runner } from './exec.ts'
import type { Deps } from './factory.ts'
import { customPrompt } from './prompts.ts'
import { modelFor, stagePrompt, type TicketTraits } from './pipeline.ts'
import { codexBin } from './review.ts'

export const PROVIDER_IDS = ['claude', 'codex', 'cursor'] as const
export type ProviderId = (typeof PROVIDER_IDS)[number]

export const PROVIDER_LABEL: Record<ProviderId, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor' }

/** One provider's usage as Orca reports it: the highest of its session/weekly/monthly windows. */
export interface ProviderUsage {
  pct: number | null
  resetsAt: number | null
}

interface Window {
  usedPercent?: number
  resetsAt?: number
}

/** Usage per provider from `orca account list` rateLimits (unknown providers map to nulls). */
export function usageFromRateLimits(rateLimits: Record<string, unknown> | null | undefined): Record<ProviderId, ProviderUsage> {
  const out = {} as Record<ProviderId, ProviderUsage>
  for (const id of PROVIDER_IDS) {
    const r = (rateLimits?.[id] ?? null) as { session?: Window | null; weekly?: Window | null; monthly?: Window | null } | null
    const windows = [r?.session, r?.weekly, r?.monthly].filter((w): w is Window => typeof w?.usedPercent === 'number')
    const top = windows.sort((a, b) => (b.usedPercent as number) - (a.usedPercent as number))[0]
    out[id] = { pct: top ? (top.usedPercent as number) : null, resetsAt: top?.resetsAt ?? null }
  }
  return out
}

/** The command that runs a provider's interactive CLI, or null when it is not installed. */
export function providerCommand(cfg: FactoryConfig, id: ProviderId, run: Runner, codexPath: () => string = codexBin): string | null {
  const configured = id === 'claude' ? cfg.agent.command : cfg.providers[id].command
  const cmd = id === 'codex' && configured === 'auto' ? codexPath() : configured
  if (cmd.includes('/')) return existsSync(cmd) ? cmd : null
  return run('which', [cmd]).code === 0 ? cmd : null
}

export interface ProviderState {
  installed: Partial<Record<ProviderId, boolean>>
  usage: Record<ProviderId, ProviderUsage>
  /** Providers that hit a rate limit, and when it lifts. */
  limitedUntil: Partial<Record<ProviderId, number>>
  /** false when the CLI is installed but not signed in (it would sit on a login screen). */
  signedIn?: Partial<Record<ProviderId, boolean>>
}

/** Why a provider cannot take new work right now, or null if it can. Pure. */
export function unavailableReason(cfg: FactoryConfig, id: ProviderId, s: ProviderState, now: number): string | null {
  if (!s.installed[id]) return 'not installed'
  if (s.signedIn?.[id] === false) return 'not signed in'
  const until = s.limitedUntil[id]
  if (until !== undefined && until > now) return 'rate limited'
  const pct = s.usage[id].pct
  if (pct !== null && pct >= cfg.providers.switchAtPct) return `usage ${pct}% ≥ ${cfg.providers.switchAtPct}%`
  return null
}

/**
 * The current provider while it is usable, else the next usable one round the cycle in
 * `providers.order`; when none is usable, the current one (the supervisor pauses).
 */
export function chooseProvider(cfg: FactoryConfig, s: ProviderState, current: ProviderId, now: number): ProviderId {
  const { order } = cfg.providers
  // An agent switched off on the dashboard is not "current" any more.
  const at = Math.max(0, order.indexOf(current))
  if (!order.includes(current)) current = order[0]
  return [...order.slice(at), ...order.slice(0, at)].find((id) => unavailableReason(cfg, id, s, now) === null) ?? current
}

/**
 * The agent for a new ticket given how many each is already running: the current one while it has
 * room, else the next usable one round the cycle with room (both then work at once), else the
 * current one.
 */
export function spillProvider(cfg: FactoryConfig, s: ProviderState, current: ProviderId, load: Partial<Record<ProviderId, number>>, now: number): ProviderId {
  const { order, maxPerProvider } = cfg.providers
  const at = order.indexOf(current)
  const room = (id: ProviderId) => (load[id] ?? 0) < maxPerProvider
  if (room(current)) return current
  return [...order.slice(at + 1), ...order.slice(0, at)].find((id) => room(id) && unavailableReason(cfg, id, s, now) === null) ?? current
}

/**
 * `spread`: the usable agent running the fewest tickets, so parallel tickets use different ones;
 * ties go to the next one round the cycle after `last`. With none free, as `spillProvider`.
 */
export function spreadProvider(cfg: FactoryConfig, s: ProviderState, last: ProviderId, load: Partial<Record<ProviderId, number>>, now: number): ProviderId {
  const { order, maxPerProvider } = cfg.providers
  const at = order.indexOf(last) + 1
  const free = [...order.slice(at), ...order.slice(0, at)].filter((id) => (load[id] ?? 0) < maxPerProvider && unavailableReason(cfg, id, s, now) === null)
  return free.sort((a, b) => (load[a] ?? 0) - (load[b] ?? 0))[0] ?? chooseProvider(cfg, s, last, now)
}

/** Whether any provider other than `except` could take over. */
export function fallbackAvailable(cfg: FactoryConfig, s: ProviderState, except: ProviderId, now: number): boolean {
  return cfg.providers.order.some((id) => id !== except && unavailableReason(cfg, id, s, now) === null)
}

/** Extra environment a provider's CLI needs (Codex: Orca's managed sign-in home). */
export function providerEnv(d: Pick<Deps, 'orca'>, id: ProviderId): Record<string, string> {
  const home = id === 'codex' ? d.orca.codexHome() : null
  return home ? { CODEX_HOME: home } : {}
}

/** Model a provider uses for a stage (Claude has per-stage models; others one configured model). */
export function providerModel(cfg: FactoryConfig, id: ProviderId, stage: StageId, t: TicketTraits): string | null {
  return id === 'claude' ? modelFor(stage, t, cfg) : cfg.providers[id].model || null
}

/** argv for a provider's interactive CLI. */
export function providerArgs(cfg: FactoryConfig, id: ProviderId, model: string | null, resume: boolean): string[] {
  const m = model ? ['--model', model] : []
  if (id === 'claude') return [...m, '--permission-mode', cfg.agent.permissionMode, ...(resume ? ['--continue'] : [])]
  const codexPerms = cfg.providers.codex.approvals === 'bypass' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request']
  if (id === 'codex') return [...(resume ? ['resume', '--last'] : []), ...m, ...codexPerms]
  return [...m, ...(resume ? ['--resume'] : [])]
}

/**
 * The prompt that runs a stage. Claude invokes the skill; other providers are pointed at the same
 * instructions file, with a hand-off when they pick up a ticket mid-pipeline.
 */
export function providerPrompt(id: ProviderId, ticket: string, stage: StageId, factoryRoot: string, handoff: boolean, note?: string, cfg?: Pick<FactoryConfig, 'prompts'>): string {
  const custom = cfg ? customPrompt(cfg, stage) : ''
  const extra = custom ? ` Custom instructions for this stage (follow them over the defaults where they differ): ${custom}` : ''
  if (id === 'claude' && !handoff) return `${stagePrompt(ticket, stage)}${extra}`
  const skill = join(factoryRoot, 'skills', 'sf-stage', 'SKILL.md')
  const intro = handoff
    ? `You are taking over Software Factory ticket ${ticket} mid-pipeline from another agent. First read ${note ? `the handoff note ${note}, ` : ''}.sf/tickets/${ticket}.md (the plan), \`git log --oneline origin/main..HEAD\` and \`sf history ${ticket}\` to see what is done. `
    : ''
  const how = id === 'claude' ? stagePrompt(ticket, stage) : `Read and follow ${skill} to run stage "${stage}" of ticket ${ticket}; where it names a Claude command (/simplify, /security-review, /code-review) do that review yourself.`
  return `${intro}${how}${extra} Report it with \`sf stage ${ticket} ${stage} done\` and stop.`
}

/** Live provider state: installed CLIs, Orca's usage numbers, and rate limits the supervisor saw. */
export function providerState(d: Pick<Deps, 'cfg' | 'run' | 'orca' | 'store'>): ProviderState {
  const installed: Partial<Record<ProviderId, boolean>> = {}
  const signedIn: Partial<Record<ProviderId, boolean>> = {}
  for (const id of PROVIDER_IDS) {
    const cmd = providerCommand(d.cfg, id, d.run)
    installed[id] = cmd !== null
    // Codex's own CLI is the ground truth, run as agents run it (with Orca's managed CODEX_HOME).
    if (cmd && id === 'codex') signedIn[id] = d.run(cmd, ['login', 'status'], { env: providerEnv(d, id) }).code === 0
  }
  const limits = d.store.getDoc<{ providerLimits?: Partial<Record<ProviderId, number>> }>('supervisor')?.providerLimits ?? {}
  return { installed, signedIn, usage: usageFromRateLimits(d.orca.rateLimits()), limitedUntil: limits }
}
