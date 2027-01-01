// Run report: a markdown record of one project run (run log, each ticket's stages, agents,
// decisions and PRs) for posting to the ticket or committing next to the code.
import type { Deps } from './factory.ts'
import { runOf } from './projectrun.ts'
import { stageDef } from './pipeline.ts'
import type { HistoryEntry, TicketRecord } from './state.ts'

const iso = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19)

function minutes(a: number, b: number): string {
  const m = Math.max(0, Math.round((b - a) / 60000))
  return m < 1 ? '<1m' : `${m}m`
}

/** The time window of run `n` from the project run log (start to finish, or to now). */
export function runWindow(log: { at: number; kind: string; message: string }[], n: number, now: number): { from: number; to: number } | null {
  const starts = log.filter((e) => e.kind === 'started')
  const start = starts.find((e) => e.message === `run ${n} started`)
  if (!start) return null
  const next = starts.find((e) => e.at > start.at)
  const end = log.find((e) => e.kind === 'finished' && e.at >= start.at && (!next || e.at <= next.at))
  return { from: start.at, to: end?.at ?? next?.at ?? now }
}

function ticketSection(t: TicketRecord, h: HistoryEntry[]): string[] {
  const agents = [...new Set(h.filter((x) => x.event === 'start').map((x) => `${x.provider ?? 'claude'}${x.model ? `/${x.model.replace('claude-', '')}` : ''}`))]
  const lines = [`### ${t.identifier} · ${t.title} — ${t.status}`, '']
  if (t.prUrl) lines.push(`PR: ${t.prUrl}`)
  if (agents.length) lines.push(`Agents: ${agents.join(', ')}`)
  lines.push('', '| time (UTC) | stage | event | agent | note |', '|---|---|---|---|---|')
  for (const x of h) {
    const start = x.event === 'done' || x.event === 'fail' ? h.find((y) => y.stage === x.stage && y.event === 'start' && y.at <= x.at) : undefined
    const note = `${x.note ?? ''}${start ? ` (${minutes(start.at, x.at)})` : ''}`.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 200)
    lines.push(`| ${iso(x.at).slice(11)} | ${x.stage ? stageDef(x.stage).label : '-'} | ${x.event} | ${x.provider ?? (x.model ? 'claude' : '')}${x.model ? ` ${x.model.replace('claude-', '')}` : ''} | ${note} |`)
  }
  return [...lines, '']
}

export function projectReport(d: Deps, projectId: string, n?: number, extra: string[] = []): string {
  const p = d.store.getProject(projectId)
  if (!p) throw new Error(`unknown project: ${projectId}`)
  const run = runOf(p)
  const num = n ?? run.runs
  const win = runWindow(run.log, num, d.store.now())
  if (!win) throw new Error(`${p.name} has no run ${num}`)
  const inRun = (at: number) => at >= win.from && at <= win.to
  const log = run.log.filter((e) => inRun(e.at) || (e.kind === 'replan' && e.at <= win.from && e.at > win.from - 60 * 60_000))
  const tickets = d.store
    .listTickets(projectId)
    .map((t) => ({ t, h: (t.history ?? []).filter((x) => inRun(x.at)) }))
    .filter((x) => x.h.length)
    .sort((a, b) => a.h[0].at - b.h[0].at)
  const sup = (d.store.getDoc<{ events?: { at: number; kind: string; ticket?: string; message: string }[] }>('supervisor')?.events ?? []).filter((e) => inRun(e.at) && (!e.ticket || tickets.some((x) => x.t.identifier === e.ticket)))
  return [
    `## ${p.name} — run ${num} report`,
    '',
    `${iso(win.from)} → ${iso(win.to)} UTC (${minutes(win.from, win.to)}) · state: ${run.runs === num ? run.state : 'done'} · ${tickets.length} ticket(s)${p.repo ? ` · repo https://github.com/${p.repo}` : ''}`,
    '',
    '### Run log',
    '',
    ...log.map((e) => `- ${iso(e.at).slice(11)} **${e.kind}** ${e.message}`),
    '',
    ...tickets.flatMap(({ t, h }) => ticketSection(t, h)),
    '### Supervisor events',
    '',
    ...(sup.length ? [...sup].reverse().map((e) => `- ${iso(e.at).slice(11)} **${e.kind}** ${e.message}`) : ['- none']),
    ...(extra.length ? ['', ...extra] : []),
    ''
  ].join('\n')
}
