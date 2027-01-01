// Linear adapter. Issue work goes through `orca linear` (already signed in through Orca);
// project listing with status and project creation use Linear GraphQL with the API key in
// <home>/linear.key, because the Orca CLI has no project-create command.
import { existsSync, readFileSync, renameSync, writeFileSync, statSync } from 'node:fs'
import type { FactoryConfig } from './config.ts'
import { runJson, type Runner } from './exec.ts'
import type { IssueComment, Tracker } from './tracker.ts'

export interface LinearProject {
  id: string
  name: string
  url?: string
  description?: string
  /** Linear project status type: backlog | planned | started | paused | completed | canceled */
  statusType: string
  statusName?: string
}

export interface LinearIssue {
  id: string
  identifier: string
  title: string
  url: string
  description?: string | null
  stateName: string
  stateType: string
  estimate: number | null
  labels: string[]
  projectId: string | null
  branchName?: string
  /** Linear's last-modified time (ISO), when the read included it. */
  updatedAt?: string
}

export interface Relation {
  type: string
  relationship: string // blocks | blockedBy | related | ...
  related: string // identifier
}

export type Fetcher = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; json(): Promise<unknown> }>

interface RawIssue {
  id: string
  identifier: string
  title: string
  url: string
  description?: string | null
  state: { name: string; type: string }
  estimate: number | null
  labels: ({ name: string } | string)[]
  project: { id: string } | null
  branchName?: string
  updatedAt?: string
}

/** A cached relations entry as a list: a plain array (older versions) or `{ stamp, relations }`; null for any other shape. */
export function relationList(v: unknown): Relation[] | null {
  if (Array.isArray(v)) return v as Relation[]
  const r = (v as { relations?: unknown } | null)?.relations
  return Array.isArray(r) ? (r as Relation[]) : null
}

export function toIssue(r: RawIssue): LinearIssue {
  return {
    id: r.id,
    identifier: r.identifier,
    title: r.title,
    url: r.url,
    description: r.description ?? null,
    stateName: r.state.name,
    stateType: r.state.type,
    estimate: r.estimate ?? null,
    labels: (r.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)),
    projectId: r.project?.id ?? null,
    branchName: r.branchName,
    ...(r.updatedAt ? { updatedAt: r.updatedAt } : {})
  }
}

export class Linear implements Tracker {
  readonly cfg: FactoryConfig
  readonly run: Runner
  readonly fetcher: Fetcher
  readonly now: () => number
  /**
   * Relations change only when a plan is applied or revised, but every supervisor tick reads them
   * for every ticket (about 1.5s per CLI call, one after another), so they are cached for an hour.
   * Local writes invalidate, and so does a newer `updatedAt` on the issue in a project listing
   * (another process, e.g. the planner, changed it).
   */
  static readonly RELATIONS_TTL_MS = 60 * 60_000
  /**
   * Issues are read for every ticket on every supervisor tick; Linear allows 2500 requests an
   * hour, so they are cached for the same window. Local writes invalidate.
   */
  static readonly ISSUE_TTL_MS = 5 * 60_000
  /** A slow Linear read is abandoned after this long (the last known value is used instead). */
  static readonly READ_TIMEOUT_MS = 30_000
  /**
   * Issue and relation reads, keyed `issue:<id>` / `rel:<id>`. When Linear fails or is slow, the
   * last known value is served, so one bad call never stalls a supervisor tick. Saved to
   * `cacheFile` when given, so a restarted supervisor starts warm.
   */
  private readonly cache: Map<string, { at: number; value: unknown }>
  private readonly cacheFile: string | null
  /**
   * Serve whatever is cached however old, picking up what other processes saved. The web app sets
   * this for page reads, so a slow Linear call never freezes it; a child process does the re-reading.
   */
  staleOk = false
  private fileSeen = 0
  /** Each issue's `updatedAt` from the latest project listing. */
  private readonly stamps = new Map<string, string>()
  constructor(cfg: FactoryConfig, run: Runner, fetcher: Fetcher = fetch as unknown as Fetcher, now: () => number = Date.now, cacheFile: string | null = null) {
    this.cfg = cfg
    this.run = run
    this.fetcher = fetcher
    this.now = now
    this.cacheFile = cacheFile
    let saved: Record<string, { at: number; value: unknown }> = {}
    try {
      if (cacheFile && existsSync(cacheFile)) saved = JSON.parse(readFileSync(cacheFile, 'utf8'))
    } catch {
      // a damaged cache file is ignored; it is rewritten on the next read
    }
    this.cache = new Map(Object.entries(saved))
  }

  private cached<T>(key: string, ttlMs: number, read: () => T): T {
    if (this.staleOk) this.reload()
    const hit = this.cache.get(key)
    if (hit && (this.staleOk || this.now() - hit.at < ttlMs)) return hit.value as T
    let value: T
    try {
      value = read()
    } catch (e) {
      if (!hit) throw e
      // Linear is failing (often its hourly rate limit): keep the last value for another window
      // instead of retrying every entry on every tick, which only prolongs the limit.
      hit.at = this.now()
      return hit.value as T
    }
    this.cache.set(key, { at: this.now(), value })
    this.save()
    return value
  }

  /** Take newer entries another process has saved to the cache file. */
  private reload(): void {
    if (!this.cacheFile) return
    try {
      const at = statSync(this.cacheFile).mtimeMs
      if (at === this.fileSeen) return
      this.fileSeen = at
      for (const [k, v] of Object.entries(JSON.parse(readFileSync(this.cacheFile, 'utf8')) as Record<string, { at: number; value: unknown }>)) {
        if (!this.cache.has(k) || v.at > this.cache.get(k)!.at) this.cache.set(k, v)
      }
    } catch {
      // no file yet, or one mid-write: keep what is in memory
    }
  }

  /** Expire entries after a local write; they stay as a fallback if the next read fails. */
  private expire(...keys: string[]): void {
    for (const k of keys) {
      const hit = this.cache.get(k)
      if (hit) hit.at = -Infinity
    }
  }

  private save(): void {
    if (!this.cacheFile) return
    try {
      writeFileSync(`${this.cacheFile}.tmp`, JSON.stringify(Object.fromEntries(this.cache)))
      renameSync(`${this.cacheFile}.tmp`, this.cacheFile)
    } catch {
      // the cache is an optimisation; a failed save only costs a cold start
    }
  }

  private orca<T>(args: string[], input?: string, timeoutMs?: number): T {
    const ws = this.cfg.linear.workspaceId ? ['--workspace', this.cfg.linear.workspaceId] : []
    const opts = input === undefined ? (timeoutMs ? { timeoutMs } : undefined) : { input }
    return runJson<T>(this.run, this.cfg.orca.bin, ['linear', ...args, ...ws, '--json'], opts)
  }

  apiKey(): string | null {
    const f = this.cfg.linear.apiKeyFile
    if (process.env.LINEAR_API_KEY) return process.env.LINEAR_API_KEY
    return existsSync(f) ? readFileSync(f, 'utf8').trim() || null : null
  }

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const key = this.apiKey()
    if (!key) throw new Error(`Linear API key missing: save it to ${this.cfg.linear.apiKeyFile} (chmod 600) or set LINEAR_API_KEY`)
    const res = await this.fetcher('https://api.linear.app/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: key },
      body: JSON.stringify({ query, variables })
    })
    const body = (await res.json()) as { data?: T; errors?: { message: string }[] }
    if (res.status !== 200 || body.errors?.length) {
      throw new Error(`Linear GraphQL error (${res.status}): ${(body.errors ?? []).map((e) => e.message).join('; ')}`)
    }
    return body.data as T
  }

  /** All projects with their status. Uses GraphQL when a key exists, else the Orca CLI. */
  async listProjects(): Promise<LinearProject[]> {
    if (this.apiKey()) {
      const d = await this.graphql<{ projects: { nodes: { id: string; name: string; url: string; description: string; status: { name: string; type: string } | null; state?: string }[] } }>(
        `query { projects(first: 250) { nodes { id name url description status { name type } } } }`
      )
      return d.projects.nodes.map((p) => ({
        id: p.id,
        name: p.name,
        url: p.url,
        description: p.description,
        statusType: p.status?.type ?? 'backlog',
        statusName: p.status?.name
      }))
    }
    const r = this.orca<{ projects: { id: string; name: string; url?: string; description?: string; state?: string; status?: { name?: string; type?: string } }[] }>(['project', 'list'])
    return r.projects.map((p) => ({
      id: p.id,
      name: p.name,
      url: p.url,
      description: p.description,
      statusType: p.status?.type ?? p.state ?? 'backlog',
      statusName: p.status?.name
    }))
  }

  async teamId(): Promise<string> {
    const d = await this.graphql<{ teams: { nodes: { id: string; key: string }[] } }>(`query { teams { nodes { id key } } }`)
    const t = d.teams.nodes.find((n) => n.key === this.cfg.linear.teamKey)
    if (!t) throw new Error(`Linear team ${this.cfg.linear.teamKey} not found`)
    return t.id
  }

  /** Create a project (GraphQL), optionally in the team's "started" status. */
  async createProject(name: string, description: string, started = true): Promise<LinearProject> {
    const teamId = await this.teamId()
    let statusId: string | undefined
    if (started) {
      const s = await this.graphql<{ projectStatuses: { nodes: { id: string; type: string }[] } }>(`query { projectStatuses { nodes { id type } } }`)
      statusId = s.projectStatuses.nodes.find((n) => n.type === 'started')?.id
    }
    const d = await this.graphql<{ projectCreate: { success: boolean; project: { id: string; name: string; url: string; status: { name: string; type: string } | null } } }>(
      `mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { success project { id name url status { name type } } } }`,
      { input: { name, description, teamIds: [teamId], ...(statusId ? { statusId } : {}) } }
    )
    const p = d.projectCreate.project
    return { id: p.id, name: p.name, url: p.url, description, statusType: p.status?.type ?? 'backlog', statusName: p.status?.name }
  }

  listProjectIssues(projectId: string): LinearIssue[] {
    // Always read afresh (new tickets matter at once), except for page reads.
    return this.cached(`list:${projectId}`, 0, () => this.readProjectIssues(projectId))
  }

  private readProjectIssues(projectId: string): LinearIssue[] {
    const out: LinearIssue[] = []
    let cursor: string | undefined
    do {
      const r = this.orca<{ issues: RawIssue[]; meta: { hasMore?: boolean; nextCursor?: string } }>([
        'list-issues',
        '--project',
        projectId,
        '--limit',
        '100',
        ...(cursor ? ['--cursor', cursor] : [])
      ])
      out.push(...r.issues.map(toIssue))
      cursor = r.meta.hasMore ? r.meta.nextCursor : undefined
    } while (cursor)
    // The listing already holds every issue: serve them from the cache instead of one CLI call each.
    for (const i of out) {
      this.cache.set(`issue:${i.identifier}`, { at: this.now(), value: i })
      if (i.updatedAt) this.stamps.set(i.identifier, i.updatedAt)
    }
    return out
  }

  /** A finished issue (and its relations) hardly changes: re-read it rarely. */
  static readonly FINISHED_TTL_MS = 6 * 60 * 60_000

  private finished(identifier: string): boolean {
    const t = (this.cache.get(`issue:${identifier}`)?.value as LinearIssue | undefined)?.stateType
    return t === 'completed' || t === 'canceled'
  }

  getIssue(identifier: string): LinearIssue {
    return this.cached(`issue:${identifier}`, this.finished(identifier) ? Linear.FINISHED_TTL_MS : Linear.ISSUE_TTL_MS, () => toIssue(this.orca<{ issue: RawIssue }>(['issue', identifier], undefined, Linear.READ_TIMEOUT_MS).issue))
  }

  relations(identifier: string): Relation[] {
    const key = `rel:${identifier}`
    const stamp = this.stamps.get(identifier)
    const hit = this.cache.get(key)?.value as { stamp?: string; relations: Relation[] } | Relation[] | undefined
    // The issue changed since its relations were read (e.g. a replan rewired it): read them again.
    if (stamp && hit && !Array.isArray(hit) && hit.stamp && hit.stamp !== stamp) this.expire(key)
    const read = () =>
      this.cached<unknown>(key, this.finished(identifier) ? Linear.FINISHED_TTL_MS : Linear.RELATIONS_TTL_MS, () => {
        const r = this.orca<{ relations: { type: string; relationship: string; relatedIssue: { identifier: string } }[] }>(['issue', identifier, '--relations'], undefined, Linear.READ_TIMEOUT_MS)
        return { stamp, relations: r.relations.map((x) => ({ type: x.type, relationship: x.relationship, related: x.relatedIssue.identifier })) }
      })
    // The cache file is shared by every factory process, and one running other code may have
    // saved an entry in a shape this one does not know: read such an entry again from Linear.
    const known = relationList(read())
    if (known) return known
    this.expire(key)
    const fresh = relationList(read())
    if (!fresh) throw new Error(`relations of ${identifier} are unreadable (Linear did not answer and the cached entry is from another version)`)
    return fresh
  }

  /** Identifiers that block `identifier`. */
  blockedBy(identifier: string): string[] {
    return this.relations(identifier)
      .filter((r) => r.relationship === 'blockedBy')
      .map((r) => r.related)
      .sort()
  }

  createIssue(input: { title: string; body: string; project?: string; estimate?: number | null; labels?: string[]; parent?: string; state?: string }): LinearIssue {
    const args = ['create', '--title', input.title, '--team', this.cfg.linear.teamKey, '--body-file', '-']
    if (input.project) args.push('--project', input.project)
    if (input.estimate != null) args.push('--estimate', String(input.estimate))
    for (const l of input.labels ?? []) args.push('--label', l)
    if (input.parent) args.push('--parent', input.parent)
    if (input.state) args.push('--state', input.state)
    return toIssue(this.orca<{ issue: RawIssue }>(args, input.body).issue)
  }

  setProject(identifier: string, projectId: string): void {
    this.orca(['save-issue', identifier, '--project', projectId])
    this.expire(`issue:${identifier}`)
  }

  addBlockedBy(identifier: string, blocker: string): void {
    this.orca(['relation', 'add', identifier, '--related', blocker, '--type', 'blocked-by'])
    this.expire(`rel:${identifier}`, `rel:${blocker}`)
  }

  setState(identifier: string, state: string): void {
    this.orca(['status', 'set', identifier, '--to', state])
    this.expire(`issue:${identifier}`)
  }

  comment(identifier: string, body: string): void {
    this.orca(['comment', 'add', identifier, '--body-file', '-'], body)
  }

  attach(identifier: string, url: string, title: string): void {
    this.orca(['attach', identifier, '--url', url, '--title', title])
  }

  show(identifier: string): { issue: LinearIssue; comments: IssueComment[]; relations: Relation[] } {
    const full = this.orca<{ issue: RawIssue & { comments?: { user?: { name?: string }; createdAt?: string; body?: string }[] } }>(['issue', identifier, '--full'])
    const comments = (full.issue.comments ?? []).map((c) => ({ author: c.user?.name ?? 'unknown', at: c.createdAt ?? '', body: c.body ?? '' }))
    return { issue: toIssue(full.issue), comments, relations: this.relations(identifier) }
  }
}
