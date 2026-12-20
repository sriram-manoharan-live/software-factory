import { join } from 'node:path'
import { homedir } from 'node:os'
// Orca adapter: repos, per-ticket workspaces, terminals and agent state through the `orca` CLI.
import type { FactoryConfig } from './config.ts'
import { runJson, type Runner } from './exec.ts'
import type { AgentState } from './status.ts'

export interface OrcaWorktree {
  id: string
  path: string
  branch: string | null
  displayName?: string
  repoId?: string
}

export interface OrcaAgent {
  state: AgentState
  worktreeId: string
  terminal?: string | null
  sessionId?: string | null
  kind?: string
}

interface UsageWindow {
  usedPercent?: number
  resetsAt?: number
}

export interface Usage {
  sessionPct: number | null
  sessionResetsAt: number | null
  weeklyPct: number | null
  weeklyResetsAt: number | null
}

interface PsRow {
  path: string
  worktreeId: string
  agents?: { state: AgentState; address?: string | null; orcaSessionId?: string | null; agentType?: string; programStatus?: { state: string; kind?: string } | null }[]
}

/** Orca worktree selector for a path. */
export const pathSelector = (p: string): string => `path:${p}`

export class Orca {
  readonly cfg: FactoryConfig
  readonly run: Runner
  constructor(cfg: FactoryConfig, run: Runner) {
    this.cfg = cfg
    this.run = run
  }

  private call<T>(args: string[]): T {
    return runJson<T>(this.run, this.cfg.orca.bin, [...args, '--json'])
  }

  listRepos(): { id: string; path: string; displayName: string }[] {
    return this.call<{ repos: { id: string; path: string; displayName: string }[] }>(['repo', 'list']).repos
  }

  /** Register a local checkout as an Orca project (left-pane group); idempotent by path. */
  addRepo(path: string): string {
    const existing = this.listRepos().find((r) => r.path === path)
    if (existing) return existing.id
    return this.call<{ repo: { id: string } }>(['repo', 'add', '--path', path]).repo.id
  }

  /** Create the ticket's workspace on its own branch. */
  createWorktree(repoId: string, name: string, branch: string, linearIssue: string | null, base?: string): OrcaWorktree {
    const args = ['worktree', 'create', '--repo', `id:${repoId}`, '--name', name, '--branch', branch, '--no-parent']
    if (base) args.push('--base-branch', base)
    if (linearIssue) args.push('--linear-issue', linearIssue)
    return this.call<{ worktree: OrcaWorktree }>(args).worktree
  }

  setWorkspace(selector: string, opts: { displayName?: string; status?: string; comment?: string }): void {
    const args = ['worktree', 'set', '--worktree', selector]
    if (opts.displayName !== undefined) args.push('--display-name', opts.displayName)
    if (opts.status !== undefined) args.push('--workspace-status', opts.status)
    if (opts.comment !== undefined) args.push('--comment', opts.comment)
    this.call(args)
  }

  removeWorktree(selector: string): void {
    this.call(['worktree', 'rm', '--worktree', selector, '--force'])
  }

  createTerminal(selector: string, title: string, command: string, focus = false): string {
    const args = ['terminal', 'create', '--worktree', selector, '--title', title, '--command', command]
    if (focus) args.push('--focus')
    return this.call<{ terminal: { handle: string } }>(args).terminal.handle
  }

  splitTerminal(handle: string, command: string): string {
    const r = this.call<{ split?: { handle: string }; terminal?: { handle: string } }>(['terminal', 'split', '--terminal', handle, '--direction', 'horizontal', '--command', command])
    return r.split?.handle ?? r.terminal?.handle ?? ''
  }

  /** Type text into a terminal; with enter it submits (bracketed paste into a recognized agent). */
  send(handle: string, text: string, enter = true): void {
    const args = ['terminal', 'send', '--terminal', handle, '--text', text]
    if (enter) args.push('--enter')
    this.call(args)
  }

  focus(handle: string): void {
    this.call(['terminal', 'switch', '--terminal', handle])
  }

  closeTerminal(handle: string): void {
    this.call(['terminal', 'close', '--terminal', handle, '--tab'])
  }

  /** Every live terminal Orca knows, in one call: handle -> still connected. */
  terminalStates(): Map<string, boolean> {
    const r = this.call<{ terminals: { handle: string; connected?: boolean; status?: string }[] }>(['terminal', 'list'])
    return new Map(r.terminals.map((t) => [t.handle, t.status !== 'exited' && t.connected !== false]))
  }

  terminalAlive(handle: string): boolean {
    try {
      const r = this.call<{ terminal: { status?: string; connected?: boolean } }>(['terminal', 'show', '--terminal', handle])
      return r.terminal.status !== 'exited' && r.terminal.connected !== false
    } catch {
      return false
    }
  }

  /** Claude usage Orca tracks for the signed-in account (session and weekly windows), or null. */
  usage(): Usage | null {
    try {
      const r = this.call<{ rateLimits?: { claude?: { session?: UsageWindow | null; weekly?: UsageWindow | null } | null } }>(['account', 'list'])
      const c = r.rateLimits?.claude
      if (!c) return null
      return { sessionPct: c.session?.usedPercent ?? null, sessionResetsAt: c.session?.resetsAt ?? null, weeklyPct: c.weekly?.usedPercent ?? null, weeklyResetsAt: c.weekly?.resetsAt ?? null }
    } catch {
      return null
    }
  }

  /** Every provider's usage windows as Orca reports them (`rateLimits`), or null. */
  rateLimits(): Record<string, unknown> | null {
    try {
      return this.call<{ rateLimits?: Record<string, unknown> }>(['account', 'list']).rateLimits ?? null
    } catch {
      return null
    }
  }

  /** Whether Codex is signed in on this host (accounts or the system default). */
  codexSignedIn(): boolean {
    try {
      const r = this.call<{ codex?: { accounts?: unknown[]; systemDefault?: { hasAuth?: boolean } } }>(['account', 'list'])
      return Boolean(r.codex?.accounts?.length || r.codex?.systemDefault?.hasAuth)
    } catch {
      return false
    }
  }

  /**
   * Orca signs Codex in through a managed home per account (CODEX_HOME). Panes Orca opens for the
   * factory do not carry it, so Codex launched there must be pointed at it. null without one.
   */
  codexHome(env: NodeJS.ProcessEnv = process.env, appSupport = join(homedir(), 'Library', 'Application Support', 'orca')): string | null {
    if (env.CODEX_HOME) return env.CODEX_HOME
    if (env.ORCA_CODEX_HOME) return env.ORCA_CODEX_HOME
    try {
      const r = this.call<{ codex?: { accounts?: { id: string }[]; activeAccountId?: string | null } }>(['account', 'list'])
      const id = r.codex?.activeAccountId ?? r.codex?.accounts?.[0]?.id
      return id ? join(appSupport, 'codex-accounts', id, 'home') : null
    } catch {
      return null
    }
  }

  /** What the terminal shows right now (rendered screen), or '' when unreadable. */
  screen(handle: string): string {
    try {
      return this.call<{ terminal: { tail: string[] } }>(['terminal', 'read', '--terminal', handle, '--screen']).terminal.tail.join('\n')
    } catch {
      return ''
    }
  }

  /** Text Orca sees typed but unsent in the agent's input box; Codex's is not part of screen(). */
  draft(handle: string): string {
    try {
      return this.call<{ terminal: { draft?: string } }>(['terminal', 'read', '--terminal', handle, '--screen']).terminal.draft ?? ''
    } catch {
      return ''
    }
  }

  /** Wait until the terminal's TUI is idle (agent ready for input). */
  waitIdle(handle: string, timeoutMs: number): boolean {
    try {
      this.call(['terminal', 'wait', '--terminal', handle, '--for', 'tui-idle', '--timeout-ms', String(timeoutMs)])
      return true
    } catch {
      return false
    }
  }

  /**
   * Agents in a workspace (path selector). Read from `worktree ps`, whose `programStatus` shows a
   * pending permission prompt as blocked even while the turn itself still reads "working".
   */
  agents(selector: string): OrcaAgent[] {
    const path = selector.replace(/^path:/, '')
    const r = this.call<{ worktrees: PsRow[] }>(['worktree', 'ps'])
    const row = r.worktrees.find((w) => w.path === path)
    return (row?.agents ?? []).map((a) => ({
      state: a.programStatus?.state === 'blocked' ? 'blocked' : a.state,
      worktreeId: row!.worktreeId,
      terminal: a.address ?? null,
      sessionId: a.orcaSessionId ?? null,
      kind: a.agentType
    }))
  }

  /** The agent's last message in a workspace (what it asked, when it stopped to ask). */
  lastMessage(selector: string): string | null {
    try {
      const r = this.call<{ agents: { lastAssistantMessage?: string | null }[] }>(['agent', 'list', '--worktree', selector])
      return r.agents.find((a) => a.lastAssistantMessage)?.lastAssistantMessage ?? null
    } catch {
      return null
    }
  }

  /** Live state of the agent running in a given terminal (or the only agent in the workspace). */
  agentState(selector: string, terminal?: string): OrcaAgent | null {
    const all = this.agents(selector)
    return all.find((a) => terminal && a.terminal === terminal) ?? (all.length === 1 ? all[0] : null)
  }
}
