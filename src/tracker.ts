// The ticket tracker the factory works against. GitHub Issues is the default (src/github-issues.ts);
// Linear (src/linear.ts) still works. Both expose this surface.
import type { LinearIssue, LinearProject, Relation } from './linear.ts'

export type { LinearIssue as TrackerIssue, LinearProject as TrackerProject, Relation }

export interface IssueCreate {
  title: string
  body: string
  project?: string
  estimate?: number | null
  labels?: string[]
  parent?: string
  state?: string
  /** Keep this ID (a migrated ticket) instead of numbering a new one. */
  identifier?: string
}

export interface IssueComment {
  author: string
  at: string
  body: string
}

export interface Tracker {
  /** Serve cached reads however old (page reads must never wait on the network). */
  staleOk: boolean
  listProjects(): Promise<LinearProject[]>
  createProject(name: string, description: string, started?: boolean): Promise<LinearProject>
  listProjectIssues(projectId: string): LinearIssue[]
  getIssue(identifier: string): LinearIssue
  relations(identifier: string): Relation[]
  blockedBy(identifier: string): string[]
  createIssue(input: IssueCreate): LinearIssue
  setProject(identifier: string, projectId: string): void
  addBlockedBy(identifier: string, blocker: string): void
  setState(identifier: string, state: string): void
  comment(identifier: string, body: string): void
  attach(identifier: string, url: string, title: string): void
  /** A ticket with its comments and relations, for `sf issue` (what agents read). */
  show(identifier: string): { issue: LinearIssue; comments: IssueComment[]; relations: Relation[] }
}
