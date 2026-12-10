// The documents a project page shows, as they are on the base branch (the local clone can be behind).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Deps } from './factory.ts'

const DOCS = [
  { path: '.sf/scope.md', title: 'Scope' },
  { path: 'README.md', title: 'README' },
  { path: 'docs/ARCHITECTURE.md', title: 'Architecture' },
  { path: 'CLAUDE.md', title: 'Working rules' }
]

export interface ProjectDoc {
  path: string
  title: string
  text: string
}

export function projectDocs(d: Deps, projectId: string): ProjectDoc[] {
  const root = d.store.getProject(projectId)?.localPath
  if (!root) return []
  return DOCS.flatMap(({ path, title }) => {
    const shown = d.run('git', ['-C', root, 'show', `origin/${d.cfg.github.baseBranch}:${path}`])
    const file = join(root, path)
    const text = shown.code === 0 ? shown.stdout : existsSync(file) ? readFileSync(file, 'utf8') : ''
    return text.trim() ? [{ path, title, text: text.slice(0, 200_000) }] : []
  })
}
