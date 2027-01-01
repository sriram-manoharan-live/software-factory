// GitHub Issues tracker. All tickets of all projects live in one repo (tracker.repo, default
// <owner>/sf-tickets):
//   project  = an issue labelled type:project + project:<slug>; its body carries the factory project
//              id in a <!-- sf-project-id: … --> marker. The label sf:started starts the project.
//   ticket   = an issue labelled type:ticket + project:<slug>, titled "[SRI-12] Title", nested as a
//              sub-issue of its project (or of its feature).
//   state    = open/closed plus the labels sf:running / sf:review / sf:canceled.
//   blocked-by = GitHub issue dependencies.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { FactoryConfig } from './config.ts'
import { must, type Runner } from './exec.ts'
import type { LinearIssue, LinearProject, Relation } from './linear.ts'
import type { IssueComment, IssueCreate, Tracker } from './tracker.ts'

interface RawLabel {
  name: string
}
interface RawGhIssue {
  id: number
  number: number
  title: string
  html_url: string
  body?: string | null
  state: 'open' | 'closed'
  state_reason?: string | null
  labels: RawLabel[]
  updated_at?: string
  pull_request?: unknown
}

const RESERVED = /^(sf|type|project|estimate|stage|feature):/
const TITLE_ID = /^\[([A-Z][A-Z0-9]*-\d+)\]\s*/
const MARKER = /<!--\s*sf-project-id:\s*(\S+)\s*-->/

export const slugOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project'
const labelNames = (r: RawGhIssue): string[] => r.labels.map((l) => l.name)

/** Labels of issues that are not tickets: they never answer to a ticket ID. */
const NOT_TICKET = ['type:project', 'type:padding', 'type:feature']

export function ghIdentifier(r: RawGhIssue, prefix: string): string {
  const titled = TITLE_ID.exec(r.title)?.[1]
  if (titled) return titled
  // A project, feature or reserved-number issue is named by its issue number alone, so a project
  // issue #259 or a padding issue #262 can never be mistaken for the migrated ticket SRI-259 or SRI-262.
  if (labelNames(r).some((l) => NOT_TICKET.includes(l))) return `#${r.number}`
  return `${prefix}-${r.number}`
}

export class GitHubIssues implements Tracker {
  static readonly TTL_MS = 60_000
  readonly cfg: FactoryConfig
  readonly run: Runner
  readonly now: () => number
  staleOk = false
  private readonly cacheFile: string | null
  private cache = new Map<string, { at: number; value: unknown }>()
  private readonly madeLabels = new Set<string>()

  constructor(cfg: FactoryConfig, run: Runner, now: () => number = Date.now, cacheFile: string | null = null) {
    this.cfg = cfg
    this.run = run
    this.now = now
    this.cacheFile = cacheFile
    try {
      if (cacheFile && existsSync(cacheFile)) this.cache = new Map(Object.entries(JSON.parse(readFileSync(cacheFile, 'utf8'))))
    } catch {
      // a damaged cache is rebuilt on the next read
    }
  }

  get repo(): string {
    return this.cfg.tracker.repo || `${this.cfg.github.owner}/sf-tickets`
  }
  get prefix(): string {
    return this.cfg.tracker.prefix
  }

  // ---- plumbing ----
  private api<T>(method: string, path: string, body?: unknown): T {
    const args = ['api', '-X', method, path]
    if (body !== undefined) args.push('--input', '-')
    const out = must(this.run, 'gh', args, body === undefined ? undefined : { input: JSON.stringify(body) })
    return JSON.parse(out) as T
  }

  /** Every page of a list endpoint. */
  private pages<T>(path: string): T[] {
    const out: T[] = []
    let rows: T[]
    let page = 0
    do {
      rows = this.api<T[]>('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${++page}`)
      out.push(...rows)
    } while (rows.length === 100)
    return out
  }

  private cached<T>(key: string, ttl: number, read: () => T): T {
    const hit = this.cache.get(key)
    if (hit && (this.staleOk || this.now() - hit.at < ttl)) return hit.value as T
    let value: T
    try {
      value = read()
    } catch (e) {
      if (!hit) throw e
      hit.at = this.now()
      return hit.value as T
    }
    this.cache.set(key, { at: this.now(), value })
    this.save()
    return value
  }

  /** Fold a changed issue into the cached listing, so one write never forces re-reading every issue. */
  private put(raw: RawGhIssue): void {
    const hit = this.cache.get('all')
    if (!hit) return
    const list = hit.value as RawGhIssue[]
    const i = list.findIndex((x) => x.number === raw.number)
    if (i >= 0) list[i] = raw
    else list.push(raw)
    this.cache.set(`issue:${ghIdentifier(raw, this.prefix)}`, { at: this.now(), value: raw })
  }

  /** Every ticket and project ID the tracker knows. */
  identifiers(): Set<string> {
    return new Set(this.all().map((i) => ghIdentifier(i, this.prefix)))
  }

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
      // the cache only saves time
    }
  }

  private ensureLabel(name: string): void {
    if (this.madeLabels.has(name)) return
    const color = name.startsWith('sf:') ? '1d76db' : name.startsWith('type:') ? '5319e7' : name.startsWith('project:') ? '0e8a16' : 'ededed'
    // 422 means it exists already: that is fine.
    this.run('gh', ['api', '-X', 'POST', `repos/${this.repo}/labels`, '-f', `name=${name}`, '-f', `color=${color}`])
    this.madeLabels.add(name)
  }

  // ---- mapping ----
  /** Every issue of the tracker repo (tickets, projects), read once a minute. */
  private all(): RawGhIssue[] {
    return this.cached('all', GitHubIssues.TTL_MS, () => this.pages<RawGhIssue>(`repos/${this.repo}/issues?state=all`).filter((i) => !i.pull_request))
  }

  private projectsRaw(): { raw: RawGhIssue; id: string; slug: string }[] {
    return this.all()
      .filter((i) => labelNames(i).includes('type:project'))
      .map((raw) => {
        const slug = labelNames(raw).find((l) => l.startsWith('project:'))!.slice(8)
        return { raw, slug, id: MARKER.exec(raw.body ?? '')?.[1] ?? `gh-${slug}` }
      })
  }

  private toIssue(r: RawGhIssue): LinearIssue {
    const labels = labelNames(r)
    const slug = labels.find((l) => l.startsWith('project:'))?.slice(8)
    const estimate = labels.find((l) => l.startsWith('estimate:'))
    let state: [string, string] = ['Todo', 'unstarted']
    if (r.state === 'closed') state = labels.includes('sf:canceled') || r.state_reason === 'not_planned' ? ['Canceled', 'canceled'] : ['Done', 'completed']
    else if (labels.includes('sf:running')) state = ['In Progress', 'started']
    else if (labels.includes('sf:review')) state = ['In Review', 'started']
    return {
      id: String(r.id),
      identifier: ghIdentifier(r, this.prefix),
      title: r.title.replace(TITLE_ID, ''),
      url: r.html_url,
      description: r.body ?? null,
      stateName: state[0],
      stateType: state[1],
      estimate: estimate ? Number(estimate.slice(9)) : null,
      labels: labels.filter((l) => !RESERVED.test(l)),
      projectId: slug ? (this.projectsRaw().find((p) => p.slug === slug)?.id ?? `gh-${slug}`) : null,
      ...(r.updated_at ? { updatedAt: r.updated_at } : {})
    }
  }

  private number(identifier: string): number {
    const find = () => this.all().find((i) => ghIdentifier(i, this.prefix) === identifier)
    let hit = find()
    if (!hit) {
      this.expire('all')
      hit = find()
    }
    if (!hit) throw new Error(`unknown ticket: ${identifier}`)
    return hit.number
  }

  private slugFor(projectId: string): string {
    const p = this.projectsRaw().find((x) => x.id === projectId)
    if (!p) throw new Error(`unknown project: ${projectId}`)
    return p.slug
  }

  // ---- projects ----
  async listProjects(): Promise<LinearProject[]> {
    this.expire('all')
    return this.projectsRaw().map(({ raw, id }) => ({
      id,
      name: raw.title.replace(/^\[Project\]\s*/, ''),
      url: raw.html_url,
      description: (raw.body ?? '').replace(MARKER, '').trim(),
      statusType: raw.state === 'closed' ? 'completed' : labelNames(raw).includes('sf:started') ? 'started' : 'backlog',
      statusName: raw.state === 'closed' ? 'Done' : labelNames(raw).includes('sf:started') ? 'Started' : 'Backlog'
    }))
  }

  /** The highest issue number in the repo (the next ticket gets a larger one). */
  lastNumber(): number {
    this.expire('all')
    return this.all().reduce((m, i) => Math.max(m, i.number), 0)
  }

  /** Use up issue numbers with closed placeholders, so a new ticket's `SRI-<number>` cannot equal a migrated ID. */
  padTo(n: number): number {
    let made = 0
    this.ensureLabel('type:padding')
    for (let last = this.lastNumber(); last < n; last++) {
      const r = this.api<RawGhIssue>('POST', `repos/${this.repo}/issues`, { title: 'Reserved number (migration)', body: 'Keeps new ticket numbers clear of migrated Linear IDs.', labels: ['type:padding'] })
      this.put(this.api<RawGhIssue>('PATCH', `repos/${this.repo}/issues/${r.number}`, { state: 'closed', state_reason: 'not_planned' }))
      made++
    }
    return made
  }

  async createProject(name: string, description: string, started = true, id?: string): Promise<LinearProject> {
    const slug = slugOf(name)
    const labels = ['type:project', `project:${slug}`, ...(started ? ['sf:started'] : [])]
    labels.forEach((l) => this.ensureLabel(l))
    const pid = id ?? `gh-${slug}`
    const r = this.api<RawGhIssue>('POST', `repos/${this.repo}/issues`, { title: `[Project] ${name}`, body: `${description}\n\n<!-- sf-project-id: ${pid} -->`, labels })
    this.put(r)
    return { id: pid, name, url: r.html_url, description, statusType: started ? 'started' : 'backlog', statusName: started ? 'Started' : 'Backlog' }
  }

  // ---- tickets ----
  listProjectIssues(projectId: string): LinearIssue[] {
    this.expire('all')
    const slug = this.slugFor(projectId)
    return this.all()
      .filter((i) => labelNames(i).includes(`project:${slug}`) && !labelNames(i).includes('type:project') && !labelNames(i).includes('type:feature'))
      .map((i) => this.toIssue(i))
  }

  getIssue(identifier: string): LinearIssue {
    return this.toIssue(this.cached(`issue:${identifier}`, GitHubIssues.TTL_MS, () => this.api<RawGhIssue>('GET', `repos/${this.repo}/issues/${this.number(identifier)}`)))
  }

  relations(identifier: string): Relation[] {
    const rows = this.cached(`rel:${identifier}`, GitHubIssues.TTL_MS, () => this.api<RawGhIssue[]>('GET', `repos/${this.repo}/issues/${this.number(identifier)}/dependencies/blocked_by`))
    return rows.map((r) => ({ type: 'blocks', relationship: 'blockedBy', related: ghIdentifier(r, this.prefix) }))
  }

  blockedBy(identifier: string): string[] {
    return this.relations(identifier)
      .map((r) => r.related)
      .sort()
  }

  createIssue(input: IssueCreate): LinearIssue {
    const labels = ['type:ticket']
    if (input.project) labels.push(`project:${this.slugFor(input.project)}`)
    if (input.estimate != null) labels.push(`estimate:${input.estimate}`)
    labels.push(...(input.labels ?? []))
    labels.forEach((l) => this.ensureLabel(l))
    const made = this.api<RawGhIssue>('POST', `repos/${this.repo}/issues`, { title: input.title, body: input.body, labels })
    const identifier = input.identifier ?? `${this.prefix}-${made.number}`
    const r = this.api<RawGhIssue>('PATCH', `repos/${this.repo}/issues/${made.number}`, { title: `[${identifier}] ${input.title}` })
    this.put(r)
    // Folder view: nest it under its feature, else under its project (best effort: GitHub allows 100 sub-issues).
    const parent = input.parent ? this.number(input.parent) : input.project ? this.projectsRaw().find((p) => p.id === input.project)?.raw.number : undefined
    if (parent) this.run('gh', ['api', '-X', 'POST', `repos/${this.repo}/issues/${parent}/sub_issues`, '--input', '-'], { input: JSON.stringify({ sub_issue_id: made.id }) })
    if (input.state) this.setState(identifier, input.state)
    return this.toIssue(r)
  }

  private editLabels(identifier: string, add: string[], remove: string[]): void {
    const n = this.number(identifier)
    add.forEach((l) => this.ensureLabel(l))
    if (add.length) this.api('POST', `repos/${this.repo}/issues/${n}/labels`, { labels: add })
    for (const l of remove) this.run('gh', ['api', '-X', 'DELETE', `repos/${this.repo}/issues/${n}/labels/${encodeURIComponent(l)}`])
    this.put(this.api<RawGhIssue>('GET', `repos/${this.repo}/issues/${n}`))
  }

  setProject(identifier: string, projectId: string): void {
    const old = this.all().find((i) => ghIdentifier(i, this.prefix) === identifier)!
    this.editLabels(identifier, [`project:${this.slugFor(projectId)}`], labelNames(old).filter((l) => l.startsWith('project:')))
  }

  addBlockedBy(identifier: string, blocker: string): void {
    const blocking = this.api<RawGhIssue>('GET', `repos/${this.repo}/issues/${this.number(blocker)}`)
    this.api('POST', `repos/${this.repo}/issues/${this.number(identifier)}/dependencies/blocked_by`, { issue_id: blocking.id })
    this.expire(`rel:${identifier}`, `rel:${blocker}`)
  }

  /** Workflow state names come from config (linear.states) or are Todo / Backlog / Canceled. */
  setState(identifier: string, state: string): void {
    const n = this.number(identifier)
    const s = this.cfg.linear.states
    const lanes = ['sf:running', 'sf:review']
    let change: Record<string, string>
    if (state === s.done) {
      this.editLabels(identifier, [], lanes)
      change = { state: 'closed', state_reason: 'completed' }
    } else if (/^cancel/i.test(state)) {
      this.editLabels(identifier, ['sf:canceled'], lanes)
      change = { state: 'closed', state_reason: 'not_planned' }
    } else {
      const lane = state === s.inProgress ? 'sf:running' : state === s.review ? 'sf:review' : null
      this.editLabels(identifier, lane ? [lane] : [], lanes.filter((l) => l !== lane))
      change = { state: 'open' }
    }
    this.put(this.api<RawGhIssue>('PATCH', `repos/${this.repo}/issues/${n}`, change))
  }

  comment(identifier: string, body: string): void {
    this.api('POST', `repos/${this.repo}/issues/${this.number(identifier)}/comments`, { body })
  }

  attach(identifier: string, url: string, title: string): void {
    this.comment(identifier, `📎 [${title}](${url})`)
  }

  show(identifier: string): { issue: LinearIssue; comments: IssueComment[]; relations: Relation[] } {
    const comments = this.pages<{ user?: { login: string }; created_at: string; body: string }>(`repos/${this.repo}/issues/${this.number(identifier)}/comments`).map((c) => ({ author: c.user?.login ?? 'unknown', at: c.created_at, body: c.body }))
    return { issue: this.getIssue(identifier), comments, relations: this.relations(identifier) }
  }
}
