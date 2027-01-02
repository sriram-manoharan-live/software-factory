// In-memory simulation of the orca / gh / git CLIs, driven through the same Runner interface
// the adapters use in production. Tests assert on world state and recorded calls.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, type FactoryConfig } from '../src/config.ts'
import type { RunOptions, RunResult, Runner } from '../src/exec.ts'
import type { Deps } from '../src/factory.ts'
import { Linear, type Fetcher } from '../src/linear.ts'
import { Orca } from '../src/orca.ts'
import { Store } from '../src/state.ts'
import type { AgentState } from '../src/status.ts'

export interface FakeIssue {
  id: string
  identifier: string
  title: string
  description: string
  state: { name: string; type: string }
  estimate: number | null
  labels: { name: string }[]
  project: { id: string } | null
  blockedBy: string[]
  comments: string[]
  attachments: string[]
  updatedAt?: string
}

export interface Call {
  cmd: string
  args: string[]
  opts?: RunOptions
}

const STATE_TYPES: Record<string, string> = { Backlog: 'backlog', Todo: 'unstarted', 'In Progress': 'started', 'In Review': 'started', Done: 'completed', Canceled: 'canceled' }

export class World {
  issues: Record<string, FakeIssue> = {}
  projects: { id: string; name: string; url: string; description: string; state: string }[] = []
  repos: { id: string; path: string; displayName: string }[] = []
  worktrees: Record<string, { id: string; path: string; branch: string; displayName: string; status?: string; linear?: string }> = {}
  terminals: Record<string, { handle: string; worktree: string; title: string; command: string; alive: boolean; sent: string[]; screen?: string; draft?: string }> = {}
  /** Ticket record seen by the conductor pane at the moment it was spawned (start-order check). */
  onSplit: ((command: string) => void) | null = null
  agents: { state: AgentState; worktreeId: string; terminalHandle: string | null; sessionId: string; programStatus?: { state: string; kind?: string } | null; lastAssistantMessage?: string }[] = []
  onSend: ((handle: string, text: string) => void) | null = null
  ghRepos = new Set<string>()
  /** CLIs `which` finds (agent providers). */
  installed = new Set<string>(['claude'])
  /** Provider CLIs whose `login status` succeeds. */
  loggedIn = new Set<string>()
  account: Record<string, unknown> = { codex: { accounts: [], systemDefault: { hasAuth: false } }, rateLimits: { claude: { session: { usedPercent: 10, resetsAt: 9_000_000 }, weekly: { usedPercent: 5, resetsAt: 99_000_000 } } } }
  gitRemotes: Record<string, string> = {}
  calls: Call[] = []
  fail: ((c: Call) => RunResult | null) | null = null
  pageSize = 100
  /** Where fake worktrees live; tests that write into worktrees point this at a temp dir. */
  wtRoot = '/wt'
  seq = 0

  addIssue(identifier: string, title: string, opts: Partial<FakeIssue> = {}): FakeIssue {
    const issue: FakeIssue = {
      id: `uuid-${identifier}`,
      identifier,
      title,
      description: '',
      state: { name: 'Todo', type: 'unstarted' },
      estimate: null,
      labels: [],
      project: null,
      blockedBy: [],
      comments: [],
      attachments: [],
      ...opts
    }
    this.issues[identifier] = issue
    return issue
  }

  private ok(result: unknown): RunResult {
    return { code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' }
  }
  private err(code: string, message: string): RunResult {
    return { code: 1, stdout: JSON.stringify({ ok: false, error: { code, message } }), stderr: message }
  }
  private flag(args: string[], name: string): string | undefined {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : undefined
  }
  private flags(args: string[], name: string): string[] {
    return args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []))
  }
  private raw(i: FakeIssue) {
    const { blockedBy: _b, comments: _c, attachments: _a, ...rest } = i
    return { ...rest, url: `https://linear.app/x/issue/${i.identifier}`, branchName: `user/${i.identifier.toLowerCase()}` }
  }

  runner: Runner = (cmd, args, opts) => {
    const call = { cmd, args, opts }
    this.calls.push(call)
    const forced = this.fail?.(call)
    if (forced) return forced
    if (cmd === 'orca') return this.orca(args.filter((a) => a !== '--json'), opts)
    if (cmd === 'gh') return this.gh(args)
    if (cmd === 'git') return this.git(args, opts)
    if (cmd === 'which') return this.installed.has(args[0]) ? { code: 0, stdout: `/usr/bin/${args[0]}\n`, stderr: '' } : { code: 1, stdout: '', stderr: '' }
    if (args.join(' ') === 'login status') return this.loggedIn.has(cmd) ? { code: 0, stdout: 'Logged in', stderr: '' } : { code: 1, stdout: 'Not logged in', stderr: '' }
    return { code: 127, stdout: '', stderr: `${cmd}: not found` }
  }

  private orca(a: string[], opts?: RunOptions): RunResult {
    const [g, v, ...rest] = a
    const key = `${g} ${v}`
    if (g === 'linear') return this.linear(a.slice(1), opts)
    switch (key) {
      case 'repo list':
        return this.ok({ repos: this.repos })
      case 'repo add': {
        const repo = { id: `repo-${++this.seq}`, path: this.flag(rest, 'path') as string, displayName: 'x' }
        this.repos.push(repo)
        return this.ok({ repo })
      }
      case 'worktree create': {
        const name = this.flag(rest, 'name') as string
        const path = `${this.wtRoot}/${name}`
        const wt = { id: `${this.flag(rest, 'repo')}::${path}`, path, branch: this.flag(rest, 'branch') as string, displayName: name, linear: this.flag(rest, 'linear-issue') }
        this.worktrees[path] = wt
        return this.ok({ worktree: wt })
      }
      case 'worktree set': {
        const wt = this.worktrees[(this.flag(rest, 'worktree') as string).replace(/^path:/, '')]
        if (!wt) return this.err('not_found', 'no worktree')
        const dn = this.flag(rest, 'display-name')
        if (dn !== undefined) wt.displayName = dn
        const st = this.flag(rest, 'workspace-status')
        if (st !== undefined) wt.status = st
        return this.ok({ worktree: wt })
      }
      case 'worktree rm': {
        delete this.worktrees[(this.flag(rest, 'worktree') as string).replace(/^path:/, '')]
        return this.ok({ removed: true })
      }
      case 'terminal create': {
        const handle = `term_${++this.seq}`
        this.terminals[handle] = { handle, worktree: (this.flag(rest, 'worktree') as string).replace(/^path:/, ''), title: this.flag(rest, 'title') as string, command: this.flag(rest, 'command') as string, alive: true, sent: [] }
        return this.ok({ terminal: { handle } })
      }
      case 'terminal split': {
        const parent = this.terminals[this.flag(rest, 'terminal') as string]
        const handle = `term_${++this.seq}`
        this.terminals[handle] = { handle, worktree: parent.worktree, title: 'split', command: this.flag(rest, 'command') as string, alive: true, sent: [] }
        this.onSplit?.(this.terminals[handle].command)
        return this.ok({ split: { handle, leafId: 'leaf' } })
      }
      case 'terminal send': {
        const t = this.terminals[this.flag(rest, 'terminal') as string]
        if (!t?.alive) return this.err('terminal_not_found', 'gone')
        t.sent.push(this.flag(rest, 'text') as string)
        this.onSend?.(t.handle, this.flag(rest, 'text') as string)
        return this.ok({ accepted: true })
      }
      case 'terminal list':
        return this.ok({ terminals: Object.values(this.terminals).map((t) => ({ handle: t.handle, status: t.alive ? 'running' : 'exited', connected: t.alive })) })
      case 'terminal show': {
        const t = this.terminals[this.flag(rest, 'terminal') as string]
        if (!t) return this.err('terminal_not_found', 'gone')
        return this.ok({ terminal: { handle: t.handle, status: t.alive ? 'running' : 'exited', connected: t.alive } })
      }
      case 'terminal read': {
        const t = this.terminals[this.flag(rest, 'terminal') as string]
        if (!t) return this.err('terminal_not_found', 'gone')
        return this.ok({ terminal: { handle: t.handle, tail: (t.screen ?? '').split('\n'), source: 'screen', draft: t.draft } })
      }
      case 'terminal wait':
      case 'terminal switch':
        return this.terminals[this.flag(rest, 'terminal') as string]?.alive ? this.ok({}) : this.err('terminal_not_found', 'gone')
      case 'terminal close': {
        const t = this.terminals[this.flag(rest, 'terminal') as string]
        if (t) t.alive = false
        return this.ok({})
      }
      case 'worktree ps': {
        const rows = Object.values(this.worktrees).map((wt) => ({
          path: wt.path,
          worktreeId: wt.id,
          agents: this.agents
            .filter((x) => x.worktreeId.endsWith(`::${wt.path}`))
            .map((x) => ({ state: x.state, address: x.terminalHandle, orcaSessionId: x.sessionId, agentType: 'claude', programStatus: x.programStatus ?? null }))
        }))
        return this.ok({ worktrees: rows })
      }
      case 'account list':
        return this.ok(this.account)
      case 'agent list': {
        const sel = (this.flag(rest, 'worktree') as string).replace(/^path:/, '')
        return this.ok({ agents: this.agents.filter((x) => x.worktreeId.endsWith(`::${sel}`) || x.worktreeId === sel) })
      }
    }
    return this.err('unknown_command', `fake orca has no ${a.join(' ')}`)
  }

  private linear(a: string[], opts?: RunOptions): RunResult {
    const [v, ...rest] = a
    const id = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined
    const sub = v === 'project' || v === 'relation' || v === 'status' || v === 'comment' ? `${v} ${rest[0]}` : v
    const target = (x?: string) => (x ? this.issues[x] : undefined)
    switch (sub) {
      case 'project list':
        return this.ok({ projects: this.projects.map((p) => ({ id: p.id, name: p.name, url: p.url, description: p.description, state: p.state })) })
      case 'list-issues': {
        const pid = this.flag(rest, 'project')
        const all = Object.values(this.issues).filter((i) => !pid || i.project?.id === pid)
        const start = Number(this.flag(rest, 'cursor') ?? 0)
        const page = all.slice(start, start + this.pageSize)
        const hasMore = start + this.pageSize < all.length
        return this.ok({ issues: page.map((i) => this.raw(i)), meta: { hasMore, nextCursor: hasMore ? String(start + this.pageSize) : undefined } })
      }
      case 'issue': {
        const i = target(id)
        if (!i) return this.err('linear_not_found', `no issue ${id}`)
        const relations = [
          ...i.blockedBy.map((b) => ({ type: 'blocks', relationship: 'blockedBy', relatedIssue: { identifier: b } })),
          ...Object.values(this.issues)
            .filter((o) => o.blockedBy.includes(i.identifier))
            .map((o) => ({ type: 'blocks', relationship: 'blocks', relatedIssue: { identifier: o.identifier } }))
        ]
        return this.ok({ issue: this.raw(i), relations })
      }
      case 'create': {
        const n = Object.keys(this.issues).length + 1
        const identifier = `SRI-${100 + n}`
        const project = this.flag(rest, 'project')
        const est = this.flag(rest, 'estimate')
        const issue = this.addIssue(identifier, this.flag(rest, 'title') as string, {
          description: opts?.input ?? '',
          project: project ? { id: project } : null,
          estimate: est ? Number(est) : null,
          labels: this.flags(rest, 'label').map((name) => ({ name }))
        })
        return this.ok({ issue: this.raw(issue) })
      }
      case 'save-issue': {
        const i = target(id)
        if (!i) return this.err('linear_not_found', 'missing')
        const project = this.flag(rest, 'project')
        if (project) i.project = { id: project }
        return this.ok({ issue: this.raw(i) })
      }
      case 'relation add': {
        const i = target(rest[1])
        const other = this.flag(rest, 'related') as string
        if (!i || !this.issues[other]) return this.err('linear_not_found', 'missing issue')
        if (this.flag(rest, 'type') === 'blocked-by') i.blockedBy.push(other)
        return this.ok({ operation: 'add' })
      }
      case 'status set': {
        const i = target(rest[1])
        const to = this.flag(rest, 'to') as string
        if (!i) return this.err('linear_not_found', 'missing')
        if (!STATE_TYPES[to]) return this.err('linear_invalid_state', to)
        i.state = { name: to, type: STATE_TYPES[to] }
        return this.ok({ issue: this.raw(i) })
      }
      case 'comment add': {
        const i = target(rest[1])
        if (!i) return this.err('linear_not_found', 'missing')
        i.comments.push(opts?.input ?? (this.flag(rest, 'body') as string))
        return this.ok({ comment: { id: `c${i.comments.length}` } })
      }
      case 'attach': {
        const i = target(id)
        if (!i) return this.err('linear_not_found', 'missing')
        i.attachments.push(this.flag(rest, 'url') as string)
        return this.ok({})
      }
    }
    return this.err('unknown_command', `fake linear has no ${a.join(' ')}`)
  }

  private gh(a: string[]): RunResult {
    if (a[0] === 'api' && a[1] === 'user') return { code: 0, stdout: 'octo\n', stderr: '' }
    if (a[0] === 'repo' && a[1] === 'view') return this.ghRepos.has(a[2]) ? { code: 0, stdout: '{}', stderr: '' } : { code: 1, stdout: '', stderr: 'not found' }
    if (a[0] === 'repo' && a[1] === 'create') {
      this.ghRepos.add(a[2])
      return { code: 0, stdout: `https://github.com/${a[2]}`, stderr: '' }
    }
    return { code: 1, stdout: '', stderr: `fake gh: ${a.join(' ')}` }
  }

  private git(a: string[], opts?: RunOptions): RunResult {
    const cwd = opts?.cwd as string
    if (a[0] === 'remote' && a[1] === 'get-url') return this.gitRemotes[cwd] ? { code: 0, stdout: this.gitRemotes[cwd], stderr: '' } : { code: 2, stdout: '', stderr: 'no remote' }
    if (a[0] === 'remote' && a[1] === 'add') this.gitRemotes[cwd] = a[3]
    return { code: 0, stdout: '', stderr: '' }
  }

  sentTo(handle: string): string[] {
    return this.terminals[handle]?.sent ?? []
  }
}

export function tmp(prefix = 'sf-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export function makeDeps(opts: { world?: World; cfg?: Partial<FactoryConfig>; fetcher?: Fetcher; now?: () => number } = {}): Deps & { world: World; linear: Linear } {
  const world = opts.world ?? new World()
  const home = tmp()
  const base = defaultConfig(home)
  const cfg: FactoryConfig = {
    ...base,
    ...opts.cfg,
    linear: { ...base.linear, workspaceId: 'ws1', teamKey: 'SRI', apiKeyFile: join(home, 'linear.key'), ...opts.cfg?.linear },
    orca: { bin: 'orca', projectsRoot: join(home, 'projects') },
    github: { ...base.github, owner: 'octo', visibility: 'private', ...opts.cfg?.github },
    pipeline: { ...base.pipeline, pollMs: 0, autonomous: false, ...opts.cfg?.pipeline },
    // Never hold a real sleep assertion from tests unless a test asks for it.
    supervisor: { ...base.supervisor, keepAwake: false, ...opts.cfg?.supervisor },
    // Deterministic providers: Codex is not installed unless a test says so.
    providers: { ...base.providers, codex: { command: '/nonexistent/codex', model: '' }, ...opts.cfg?.providers }
  }
  let t = 1_000
  const now = opts.now ?? (() => ++t)
  const store = new Store(home, now)
  // Simulates `sf agent` in the agent pane: /exit makes it relaunch with the requested seq.
  world.onSend = (handle, text) => {
    if (text !== '/exit') return
    const rec = store.listTickets().find((r) => r.agentTerminal === handle)
    if (rec?.launch) store.updateTicket(rec.identifier, (r) => ({ ...r, agentSeq: r.launch!.seq }))
  }
  return {
    world,
    cfg,
    run: world.runner,
    store,
    linear: new Linear(cfg, world.runner, opts.fetcher ?? (async () => ({ status: 500, json: async () => ({}) }))),
    orca: new Orca(cfg, world.runner),
    factoryRoot: '/factory'
  }
}

/** A fetcher that answers Linear GraphQL queries from a table keyed by a query substring. */
export function graphqlFetcher(table: Record<string, unknown>, seen: { query: string; variables: unknown; auth: string }[] = []): Fetcher {
  return async (_url, init) => {
    const body = JSON.parse(init.body) as { query: string; variables: unknown }
    seen.push({ query: body.query, variables: body.variables, auth: init.headers.authorization })
    const hit = Object.entries(table).find(([k]) => body.query.includes(k))
    if (!hit) return { status: 200, json: async () => ({ errors: [{ message: `no fake for ${body.query.slice(0, 40)}` }] }) }
    return { status: 200, json: async () => ({ data: hit[1] }) }
  }
}
