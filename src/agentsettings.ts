// Agent choices made on the dashboard: which agents take tickets and in what order, how they are
// shared out, their models, and per-ticket picks. Stored beside the factory's state and laid over
// the config file, so running conductors and the supervisor pick a change up on their next tick.
import { STAGE_IDS, type FactoryConfig } from './config.ts'
import type { Deps } from './factory.ts'
import { PROVIDER_IDS, type ProviderId } from './providers.ts'

export interface AgentSettings {
  order?: ProviderId[]
  /** cycle: one agent until it fills, then the next. spread: parallel tickets use different agents. */
  strategy?: 'cycle' | 'spread'
  maxPerProvider?: number
  switchAtPct?: number
  codexModel?: string
  cursorModel?: string
  /** Claude model per stage. */
  models?: Record<string, string>
  /** Agent picked for a ticket that has not started yet. */
  pins?: Record<string, ProviderId>
}

export function agentSettings(d: Pick<Deps, 'cfg' | 'store'>): Required<AgentSettings> {
  const s = d.store.getDoc<AgentSettings>('agents') ?? {}
  const p = d.cfg.providers
  return {
    order: s.order ?? p.order,
    strategy: s.strategy ?? p.strategy,
    maxPerProvider: s.maxPerProvider ?? p.maxPerProvider,
    switchAtPct: s.switchAtPct ?? p.switchAtPct,
    codexModel: s.codexModel ?? p.codex.model,
    cursorModel: s.cursorModel ?? p.cursor.model,
    models: { ...d.cfg.models, ...s.models },
    pins: s.pins ?? {}
  }
}

/** `d` with the dashboard's choices applied to its config. */
export function tuned<T extends Pick<Deps, 'cfg' | 'store'>>(d: T): T {
  const s = agentSettings(d)
  const providers = { ...d.cfg.providers, order: s.order, strategy: s.strategy, maxPerProvider: s.maxPerProvider, switchAtPct: s.switchAtPct, codex: { ...d.cfg.providers.codex, model: s.codexModel }, cursor: { ...d.cfg.providers.cursor, model: s.cursorModel } }
  return { ...d, cfg: { ...d.cfg, providers, models: s.models as FactoryConfig['models'] } }
}

const isAgent = (x: unknown): x is ProviderId => (PROVIDER_IDS as readonly unknown[]).includes(x)
const MODEL = /^[A-Za-z0-9._\[\]-]{0,80}$/

/** Validate and save a change from the dashboard; returns the settings now in force. */
export function setAgentSettings(d: Pick<Deps, 'cfg' | 'store'>, patch: Record<string, unknown>): Required<AgentSettings> {
  const next: AgentSettings = { ...d.store.getDoc<AgentSettings>('agents') }
  const int = (v: unknown, name: string, max: number) => {
    const n = Number(v)
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`${name} must be a whole number 1..${max}`)
    return n
  }
  const model = (v: unknown) => {
    if (typeof v !== 'string' || !MODEL.test(v)) throw new Error(`invalid model name: ${String(v)}`)
    return v
  }
  if (patch.order !== undefined) {
    const order = patch.order
    if (!Array.isArray(order) || !order.length || !order.every(isAgent) || new Set(order).size !== order.length) throw new Error('choose at least one agent: claude, codex, cursor')
    next.order = order
  }
  if (patch.strategy !== undefined) {
    if (patch.strategy !== 'cycle' && patch.strategy !== 'spread') throw new Error('strategy must be cycle or spread')
    next.strategy = patch.strategy
  }
  if (patch.maxPerProvider !== undefined) next.maxPerProvider = int(patch.maxPerProvider, 'tickets per agent', 32)
  if (patch.switchAtPct !== undefined) next.switchAtPct = int(patch.switchAtPct, 'switch percentage', 100)
  if (patch.codexModel !== undefined) next.codexModel = model(patch.codexModel)
  if (patch.cursorModel !== undefined) next.cursorModel = model(patch.cursorModel)
  if (patch.models !== undefined) {
    const entries = Object.entries(patch.models as Record<string, unknown>)
    if (entries.some(([k]) => k !== 'default' && !(STAGE_IDS as readonly string[]).includes(k))) throw new Error('unknown stage in models')
    next.models = { ...next.models, ...Object.fromEntries(entries.map(([k, v]) => [k, model(v) || d.cfg.models[k as 'default']])) }
  }
  d.store.putDoc('agents', next)
  return agentSettings(d)
}

/** Pick the agent a ticket will start on, or (null) leave it to the strategy. */
export function pinAgent(d: Pick<Deps, 'cfg' | 'store'>, ticket: string, agent: string | null): Required<AgentSettings> {
  if (agent !== null && !isAgent(agent)) throw new Error(`unknown agent: ${agent}`)
  if (d.store.getTicket(ticket)?.stage) throw new Error(`${ticket} has already started; hand it off instead`)
  const next: AgentSettings = { ...d.store.getDoc<AgentSettings>('agents') }
  const pins = { ...next.pins }
  if (agent === null) delete pins[ticket]
  else pins[ticket] = agent
  d.store.putDoc('agents', { ...next, pins })
  return agentSettings(d)
}
