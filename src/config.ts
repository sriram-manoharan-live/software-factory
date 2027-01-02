// Factory configuration: built-in defaults deep-merged with ~/.software-factory/config.json.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AskLevel } from './state.ts'
import { DEFAULT_PROMPTS } from './prompts.ts'

export const STAGE_IDS = [
  'plan',
  'implement',
  'commit_push',
  'advisor',
  'simplify',
  'security_review',
  'code_review',
  'adversarial_review',
  'pr_comments',
  'sync_main',
  'push',
  'qa',
  'merge'
] as const
export type StageId = (typeof STAGE_IDS)[number]

/** Stages a lean project's tickets skip; they run once for the whole repo in the pre-prod phase. */
export const LEAN_SKIP: readonly StageId[] = ['advisor', 'simplify', 'security_review', 'code_review', 'adversarial_review', 'pr_comments']

export type ContextAction = 'none' | 'compact' | 'clear'

export interface FactoryConfig {
  home: string
  /** Where tickets live: GitHub Issues in one repo (default), or Linear. */
  tracker: { kind: 'github' | 'linear'; repo: string; prefix: string }
  linear: {
    workspaceId: string
    teamKey: string
    apiKeyFile: string
    states: { inProgress: string; review: string; done: string }
  }
  /**
   * baseBranch: every ticket branches off and merges into it. autoMerge: 'factory' merges the PR
   * itself when the pipeline passes; 'github' also arms GitHub auto-merge (needs branch protection).
   */
  github: { owner: string; visibility: 'private' | 'public'; baseBranch: string; autoMerge: 'factory' | 'github' }
  orca: { bin: string; projectsRoot: string }
  agent: {
    command: string
    permissionMode: string
    /** Claude Code auto-compact threshold (percent of the context window). */
    autoCompactPct: number
  }
  /** Model per stage; `default` covers anything not listed. */
  models: Record<StageId | 'default', string>
  /** Prompt per stage. The defaults are shown here; change one and your text is added to that stage's prompt. */
  prompts: Record<StageId, string>
  /** Tickets with estimate >= complexEstimate (or label `complex`) use complexModel for implement. */
  complexModel: string
  complexEstimate: number
  context: {
    /** Window size used to turn token counts into a percentage. */
    windowTokens: number
    /** Compact at the next stage boundary once the session holds this many tokens. */
    compactAtTokens: number
    /** Stages that always start from a compacted context. */
    compactBefore: StageId[]
    /** Stages that always start from a cleared context (fresh eyes). */
    clearBefore: StageId[]
  }
  /**
   * questionGraceMs: how long a turn must stay ended (without the stage reported) before it counts as a question.
   * autoClose: when a ticket finishes, close its agent pane and remove its workspace if all of its work is on GitHub.
   */
  pipeline: {
    autoMerge: boolean
    autoStartReady: boolean
    autoClose: boolean
    pollMs: number
    questionGraceMs: number
    autonomous: boolean
    /** When every ticket of a project run is done, open an agent that manually tests the whole project (skill sf-project-qa). */
    finalQa: boolean
    /** Most final-QA rounds per project run set (QA fails -> bug tickets -> fix -> QA again). */
    finalQaMaxRounds: number
    /** Design decisions agents stop to ask about: none (default), major, or all (major and minor). A project can override it. */
    askLevel: AskLevel
    /** Stages skipped for every ticket (set per project by `lean`). */
    skipStages?: StageId[]
  }
  supervisor: {
    /** Most agents running at once across all projects (Action Center can override it live). */
    maxAgents: number
    tickMs: number
    /** Start ready tickets automatically as slots free up. */
    autoStart: boolean
    /** Automatic retries of a failed stage before it is left for a person. */
    maxRetries: number
    /** Never give up on a failing stage: after every agent has tried, wait retryCooldownMs and start over. */
    retryUntilFixed: boolean
    retryCooldownMs: number
    /** A conductor that has not ticked for this long is restarted. */
    conductorStaleMs: number
    /** Gap between automatic starts, so agents do not all hit the API at once. */
    minStartGapMs: number
    /** Pause new stages/starts when Claude usage reaches these percentages (from Orca). */
    sessionPausePct: number
    weeklyPausePct: number
    /** Pause after an agent hits a rate limit, when the reset time cannot be read. */
    rateLimitCooldownMs: number
    /** Hold a macOS idle-sleep assertion (caffeinate -i) while agents are active. */
    keepAwake: boolean
    /** Memory guard (macOS): hold new starts when memory is high, park the heaviest ticket near the ceiling. */
    memory: {
      guard: boolean
      /** Free memory at or under these percentages counts as high / critical. */
      highFreePct: number
      criticalFreePct: number
      /** Swap in use, as a percentage of RAM, at or over these counts as high / critical. */
      highSwapPct: number
      criticalSwapPct: number
      /** Time for memory to settle between parking or resuming tickets. */
      gapMs: number
      /** A parked ticket is tried again after this long unless memory is still critical (swap drains slowly). */
      maxDeferMs: number
    }
  }
  /** Project scoping (research before planning): the most capable model at high effort. */
  scoping: { enabled: boolean; model: string; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }
  /**
   * Agent providers in failover order. When a ticket starts, the provider the last ticket got is used while it is installed,
   * under switchAtPct of its usage limits and not rate-limited is used for the whole ticket.
   */
  providers: {
    order: ('claude' | 'codex' | 'cursor')[]
    /** cycle: one agent until it fills, then the next. spread: parallel tickets use different agents. */
    strategy: 'cycle' | 'spread'
    switchAtPct: number
    /** Tickets one agent runs at once; further ready tickets start on the next usable one. */
    maxPerProvider: number
    /**
     * A ticket whose agent hits a usage limit that resets further off than this moves, mid-stage,
     * to another usable agent (with a hand-off note) instead of waiting. Shorter waits keep the agent.
     */
    switchOnLimitMs: number
    /**
     * command 'auto' = the Codex CLI Orca manages. model '' = the provider's default.
     * approvals 'ask' = Codex asks before commands (each one waits in the decision panel);
     * 'bypass' = no prompts and no sandbox (fully automatic; nothing vets its commands).
     */
    codex: { command: string; model: string; approvals?: 'ask' | 'bypass' }
    cursor: { command: string; model: string }
  }
  review: {
    /** Adversarial reviewer: codex when signed in (auto), else a different Claude model than the author. */
    adversary: 'auto' | 'codex' | 'claude'
    adversaryModels: string[]
    copilot: boolean
    copilotWaitMs: number
  }
  server: { host: string; port: number }
}

export function defaultConfig(home = join(homedir(), '.software-factory')): FactoryConfig {
  return {
    home,
    tracker: { kind: 'github', repo: '', prefix: 'SRI' },
    linear: {
      workspaceId: '',
      teamKey: '',
      apiKeyFile: join(home, 'linear.key'),
      states: { inProgress: 'In Progress', review: 'In Review', done: 'Done' }
    },
    github: { owner: '', visibility: 'private', baseBranch: 'main', autoMerge: 'factory' },
    orca: { bin: 'orca', projectsRoot: join(homedir(), 'orca', 'projects') },
    // auto: Claude's safety check approves routine actions and still asks before risky ones, so a red
    // ticket means a real decision. Use 'acceptEdits' to be asked about every shell command.
    agent: { command: 'claude', permissionMode: 'auto', autoCompactPct: 75 },
    prompts: { ...DEFAULT_PROMPTS },
    models: {
      default: 'claude-sonnet-5-5',
      plan: 'claude-opus-5-5',
      implement: 'claude-sonnet-5-5',
      commit_push: 'claude-haiku-5-5',
      advisor: 'claude-opus-5-5',
      simplify: 'claude-sonnet-5-5',
      security_review: 'claude-opus-5-5',
      code_review: 'claude-opus-5-5',
      adversarial_review: 'claude-sonnet-5-5',
      pr_comments: 'claude-sonnet-5-5',
      sync_main: 'claude-sonnet-5-5',
      push: 'claude-haiku-5-5',
      qa: 'claude-sonnet-5-5',
      merge: 'claude-haiku-5-5'
    },
    complexModel: 'claude-opus-5-5',
    complexEstimate: 5,
    context: {
      windowTokens: 200_000,
      compactAtTokens: 120_000,
      compactBefore: ['advisor', 'code_review'],
      clearBefore: ['qa']
    },
    pipeline: { autoMerge: true, autoStartReady: false, autoClose: true, pollMs: 3000, questionGraceMs: 20_000, autonomous: true, askLevel: 'none', finalQa: true, finalQaMaxRounds: 5 },
    supervisor: {
      maxAgents: 3,
      tickMs: 30_000,
      autoStart: true,
      maxRetries: 2,
      retryUntilFixed: true,
      retryCooldownMs: 600_000,
      conductorStaleMs: 15 * 60_000,
      minStartGapMs: 60_000,
      sessionPausePct: 95,
      weeklyPausePct: 95,
      rateLimitCooldownMs: 15 * 60_000,
      keepAwake: true,
      memory: { guard: true, highFreePct: 20, criticalFreePct: 8, highSwapPct: 30, criticalSwapPct: 45, gapMs: 120_000, maxDeferMs: 30 * 60_000 }
    },
    scoping: { enabled: true, model: 'claude-opus-5-5', effort: 'high' },
    providers: {
      order: ['claude', 'cursor', 'codex'],
      strategy: 'cycle',
      switchAtPct: 95,
      maxPerProvider: 4,
      switchOnLimitMs: 30 * 60_000,
      codex: { command: 'auto', model: '', approvals: 'ask' },
      cursor: { command: 'cursor-agent', model: '' }
    },
    review: { adversary: 'auto', adversaryModels: ['claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5'], copilot: true, copilotWaitMs: 10 * 60_000 },
    server: { host: '127.0.0.1', port: 4777 }
  }
}

type Plain = Record<string, unknown>
const isPlain = (v: unknown): v is Plain => typeof v === 'object' && v !== null && !Array.isArray(v)

export function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlain(base) || !isPlain(over)) return (over === undefined ? base : over) as T
  const out: Plain = { ...base }
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge((base as Plain)[k], v)
  return out as T
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.SF_CONFIG ?? join(env.SF_HOME ?? join(homedir(), '.software-factory'), 'config.json')
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): FactoryConfig {
  const base = defaultConfig(env.SF_HOME ?? join(homedir(), '.software-factory'))
  const path = configPath(env)
  if (!existsSync(path)) return base
  const cfg = deepMerge(base, JSON.parse(readFileSync(path, 'utf8')))
  validateConfig(cfg)
  return cfg
}

export function validateConfig(cfg: FactoryConfig): void {
  const problems: string[] = []
  for (const s of cfg.context.compactBefore.concat(cfg.context.clearBefore)) {
    if (!(STAGE_IDS as readonly string[]).includes(s)) problems.push(`unknown stage in context policy: ${s}`)
  }
  for (const k of Object.keys(cfg.prompts)) {
    if (!(STAGE_IDS as readonly string[]).includes(k)) problems.push(`unknown stage in prompts: ${k}`)
  }
  for (const k of Object.keys(cfg.models)) {
    if (k !== 'default' && !(STAGE_IDS as readonly string[]).includes(k)) problems.push(`unknown stage in models: ${k}`)
  }
  if (cfg.agent.autoCompactPct < 10 || cfg.agent.autoCompactPct > 95) problems.push('agent.autoCompactPct must be 10..95')
  if (!Number.isInteger(cfg.supervisor.maxAgents) || cfg.supervisor.maxAgents < 1) problems.push('supervisor.maxAgents must be a positive integer')
  const m = cfg.supervisor.memory
  if (m.criticalFreePct >= m.highFreePct || m.criticalSwapPct <= m.highSwapPct) problems.push('supervisor.memory critical limits must be stricter than the high ones')
  if (!['ask', 'bypass', undefined].includes(cfg.providers.codex.approvals)) problems.push('providers.codex.approvals must be ask or bypass')
  if (!['auto', 'codex', 'claude'].includes(cfg.review.adversary)) problems.push('review.adversary must be auto, codex or claude')
  if (!['cycle', 'spread'].includes(cfg.providers.strategy)) problems.push('providers.strategy must be cycle or spread')
  if (!cfg.providers.order.length || cfg.providers.order.some((p) => !['claude', 'codex', 'cursor'].includes(p))) problems.push('providers.order must list claude, codex and/or cursor')
  if (problems.length) throw new Error(`Invalid config: ${problems.join('; ')}`)
}
