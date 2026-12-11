// Marker files saying where each project and ticket stands, rewritten by the supervisor from the
// factory's own state: `progress/<project>/PROJECT.md` plus one `<ticket>.md` per ticket. A person
// (or an agent picking the work up cold) reads these instead of the state JSON.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Deps } from './factory.ts'
import { handoffPath } from './handoff.ts'
import { STAGES, stageDef } from './pipeline.ts'
import { PROVIDER_LABEL } from './providers.ts'

export function progressPath(d: Deps, projectId: string, file = 'PROJECT'): string {
  return join(d.store.root, 'progress', d.store.getProject(projectId)?.slug ?? projectId, `${file}.md`)
}

const finished = (status: string | undefined) => status === 'done' || status === 'closed'

/** Write the project's marker and its tickets'; returns the project file, or null with no tree yet. */
export function writeProgress(d: Deps, projectId: string): string | null {
  const project = d.store.getProject(projectId)
  if (!project?.tree) return null
  const { levels, blockedBy, titles = {} } = project.tree
  const file = progressPath(d, projectId)
  mkdirSync(join(file, '..'), { recursive: true })
  const at = new Date(d.store.now()).toISOString()
  const count = { done: 0, running: 0, ready: 0, waiting: 0 }
  const rows = levels.map((ids, level) => {
    const lines = ids.map((id) => {
      const rec = d.store.getTicket(id)
      const waits = (blockedBy[id] ?? []).filter((x) => !finished(d.store.getTicket(x)?.status))
      const stage = rec?.stage ? stageDef(rec.stage).label : null
      const kind = finished(rec?.status) ? 'done' : rec?.stage || rec?.status === 'running' ? 'running' : waits.length ? 'waiting' : 'ready'
      count[kind]++
      const where = kind === 'done' ? 'done' : kind === 'running' ? `${rec!.status.replace('_', ' ')} at ${stage ?? 'start-up'}` : kind === 'ready' ? 'ready to start' : `waiting on ${waits.join(', ')}`
      const last = rec?.history?.filter((h) => h.note).at(-1)
      writeFileSync(progressPath(d, projectId, id), `# ${id} ${titles[id] ?? rec?.title ?? ''}

- Status: ${where}
- Updated: ${at}
- Depends on: ${(blockedBy[id] ?? []).join(', ') || 'nothing'}
- Agent: ${rec?.launch ? PROVIDER_LABEL[rec.launch.provider ?? 'claude'] : '(not started)'}
- Workspace: ${rec?.worktreePath ?? '(none yet)'}
- Pull request: ${rec?.prUrl ?? '(none yet)'}
- Handoff note: ${rec ? handoffPath(d, id) : '(none yet)'}
- Last note: ${last ? `${last.stage ?? '-'}: ${last.note}` : '(none)'}

## Stages
${STAGES.map((s) => `- [${rec?.stages[s.id]?.status === 'done' || kind === 'done' ? 'x' : ' '}] ${s.label}`).join('\n')}
`)
      return `- [${kind === 'done' ? 'x' : ' '}] ${id} ${titles[id] ?? rec?.title ?? ''} — ${where}`
    })
    return `### Level ${level + 1} (${ids.length} can run in parallel)\n${lines.join('\n')}`
  })
  const total = levels.flat().length
  writeFileSync(file, `# ${project.name}: where it stands

Updated ${at}. Run: ${project.run?.state ?? 'not started'}.

**${count.done} of ${total} done** · ${count.running} in progress · ${count.ready} ready · ${count.waiting} waiting

${rows.join('\n\n')}
`)
  return file
}
