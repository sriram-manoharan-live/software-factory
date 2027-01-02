// The per-ticket pipeline: stage order, labels, model choice and context policy.
// Pure functions: the conductor asks these what to do next.
import { STAGE_IDS, type ContextAction, type FactoryConfig, type StageId } from './config.ts'

export interface StageDef {
  id: StageId
  label: string
  /** One-line goal shown in the Action Center and plugin. */
  goal: string
}

export const STAGES: readonly StageDef[] = [
  { id: 'plan', label: 'Plan', goal: 'Read the ticket and write an implementation plan' },
  { id: 'implement', label: 'Implement', goal: 'Build the change with tests' },
  { id: 'commit_push', label: 'Commit & push', goal: 'Commit, push the branch, open a draft PR' },
  { id: 'advisor', label: 'Advisor', goal: 'Get an advisor review of the approach and apply it' },
  { id: 'simplify', label: 'Simplify', goal: 'Run /simplify and apply the cleanups' },
  { id: 'security_review', label: 'Security review', goal: 'Run /security-review and fix findings' },
  { id: 'code_review', label: 'Code review', goal: 'Run /code-review and fix findings' },
  { id: 'adversarial_review', label: 'Adversarial review', goal: 'A different model reviews the change; fix what it finds' },
  { id: 'pr_comments', label: 'PR comments', goal: 'Get a Copilot review; fix and resolve every PR comment' },
  { id: 'sync_main', label: 'Sync main', goal: 'Merge latest main into the branch and resolve conflicts' },
  { id: 'push', label: 'Commit & push', goal: 'Commit and push the reviewed branch' },
  { id: 'qa', label: 'Manual QA', goal: 'Run the manual QA skill and post results to the ticket' },
  { id: 'merge', label: 'Merge', goal: 'Mark the PR ready, merge it, and close the ticket' }
]

export function stageDef(id: string): StageDef {
  const s = STAGES.find((x) => x.id === id)
  if (!s) throw new Error(`unknown stage: ${id}`)
  return s
}

export function firstStage(): StageId {
  return STAGES[0].id
}

/** The stage after `id`, or null when the pipeline is finished. */
export function nextStage(id: StageId, cfg: Pick<FactoryConfig, 'pipeline'>): StageId | null {
  const skip = cfg.pipeline.skipStages ?? []
  let i = STAGE_IDS.indexOf(id)
  while (skip.includes(STAGE_IDS[i + 1])) i++
  const next = STAGE_IDS[i + 1] ?? null
  if (next === 'merge' && !cfg.pipeline.autoMerge) return null
  return next
}

export interface TicketTraits {
  estimate?: number | null
  labels?: string[]
}

export function isComplex(t: TicketTraits, cfg: Pick<FactoryConfig, 'complexEstimate'>): boolean {
  return (t.estimate ?? 0) >= cfg.complexEstimate || (t.labels ?? []).some((l) => l.toLowerCase() === 'complex')
}

/** Most appropriate model for a stage; implement escalates for complex tickets. */
export function modelFor(stage: StageId, t: TicketTraits, cfg: Pick<FactoryConfig, 'models' | 'complexModel' | 'complexEstimate'>): string {
  if (stage === 'implement' && isComplex(t, cfg)) return cfg.complexModel
  return cfg.models[stage] ?? cfg.models.default
}

/**
 * What to do to the agent's context before starting `stage`.
 * clear wins over compact; a session over the token threshold is compacted.
 */
export function contextActionBefore(stage: StageId, contextTokens: number | null, cfg: Pick<FactoryConfig, 'context'>): ContextAction {
  if (cfg.context.clearBefore.includes(stage)) return 'clear'
  if (cfg.context.compactBefore.includes(stage)) return 'compact'
  if (contextTokens !== null && contextTokens >= cfg.context.compactAtTokens) return 'compact'
  return 'none'
}

/** Context usage as a 0..100 percentage, or null when unknown. */
export function contextPct(tokens: number | null, cfg: Pick<FactoryConfig, 'context'>): number | null {
  if (tokens === null) return null
  return Math.min(100, Math.round((tokens / cfg.context.windowTokens) * 100))
}

/** The prompt typed into the ticket's agent to run a stage (a skill invocation). */
export function stagePrompt(ticketId: string, stage: StageId): string {
  return `/sf-stage ${ticketId} ${stage}`
}
