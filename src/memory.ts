// Keeps the machine under its memory ceiling. Test runs and their headless browsers are what fill
// it, so this module reads how full memory is, finds each ticket's test processes, stops the ones
// left behind by finished work, and (via the supervisor) parks the heaviest ticket near the ceiling.
import type { FactoryConfig } from './config.ts'
import type { Runner } from './exec.ts'
import type { TicketRecord } from './state.ts'

export interface MemoryReading {
  level: 'ok' | 'high' | 'critical'
  freePct: number
  /** Swap in use as a percentage of RAM: it climbs well before macOS reports pressure. */
  swapPct: number
  reason: string | null
}

const SWAP_UNIT: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }

/** Parse `sysctl -n kern.memorystatus_vm_pressure_level hw.memsize vm.swapusage` and `memory_pressure -Q`. */
export function parseMemory(sysctl: string, pressure: string, cfg: FactoryConfig['supervisor']['memory']): MemoryReading | null {
  const [level, ram, swap = ''] = sysctl.trim().split('\n')
  const free = pressure.match(/free percentage:\s*(\d+)%/)
  const used = swap.match(/used = ([\d.]+)([KMG])/)
  if (!free || !used || !(Number(ram) > 0)) return null
  const freePct = Number(free[1])
  const swapPct = Math.round((Number(used[1]) * SWAP_UNIT[used[2]] * 100) / Number(ram))
  const at = (l: 'high' | 'critical', pressureLevel: number, minFree: number, maxSwap: number): MemoryReading | null => {
    const why = [
      Number(level) >= pressureLevel && `macOS reports ${l} memory pressure`,
      freePct <= minFree && `only ${freePct}% of memory is free`,
      swapPct >= maxSwap && `swap in use is ${swapPct}% of RAM`
    ].filter(Boolean)
    return why.length ? { level: l, freePct, swapPct, reason: why.join('; ') } : null
  }
  return at('critical', 4, cfg.criticalFreePct, cfg.criticalSwapPct) ?? at('high', 2, cfg.highFreePct, cfg.highSwapPct) ?? { level: 'ok', freePct, swapPct, reason: null }
}

/** How full memory is, or null where it cannot be read (not macOS): the guard then does nothing. */
export function readMemory(run: Runner, cfg: FactoryConfig['supervisor']['memory']): MemoryReading | null {
  if (!cfg.guard) return null
  const s = run('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'hw.memsize', 'vm.swapusage'], { timeoutMs: 10_000 })
  const p = run('memory_pressure', ['-Q'], { timeoutMs: 10_000 })
  return s.code === 0 && p.code === 0 ? parseMemory(s.stdout, p.stdout, cfg) : null
}

export interface Proc {
  pid: number
  ppid: number
  rssKb: number
  ageMs: number
  command: string
}

/** Parse `ps -Awwo pid=,ppid=,rss=,etime=,command=` (etime is [[dd-]hh:]mm:ss). */
export function parseProcs(out: string): Proc[] {
  return out.split('\n').flatMap((line) => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s+(.+)$/)
    if (!m) return []
    const [, pid, ppid, rss, days = 0, hours = 0, mins, secs, command] = m
    return [{ pid: Number(pid), ppid: Number(ppid), rssKb: Number(rss), ageMs: (((Number(days) * 24 + Number(hours)) * 60 + Number(mins)) * 60 + Number(secs)) * 1000, command }]
  })
}

export function listProcs(run: Runner): Proc[] {
  const r = run('ps', ['-Awwo', 'pid=,ppid=,rss=,etime=,command='], { timeoutMs: 20_000 })
  return r.code === 0 ? parseProcs(r.stdout) : []
}

const TEST_RUN = /\bplaywright\b|\bvitest\b|\bjest\b|\bnode\b.*\s--test\b/
/** Preview and dev servers: small, so only stopped once their ticket is finished. */
const SERVER = /\bnode_modules\/\S*(serve|http-server|vite|next|astro)\b|\bhttp\.server\b/
/** Never a target, whatever its arguments mention: agents, shells, and the factory's own processes. */
const PROTECTED = /^(\S*\/)?(claude|codex|cursor-agent|orca|zsh|bash|sh|login)(\s|$)|\bsf\.ts\b/

export interface TestRun {
  ticket: string
  /** Root process first, then everything it started. */
  pids: number[]
  rssKb: number
  ageMs: number
  /** Only a server (no tests): never a reason to park a ticket. */
  server: boolean
}

/** Working folder of each process (`lsof -Fpn` prints p<pid> then n<path>). */
export function processFolders(run: Runner, pids: number[]): Map<number, string> {
  const out = new Map<number, string>()
  if (!pids.length) return out
  // lsof exits 1 when any one of the processes has gone; what it printed is still right.
  const r = run('lsof', ['-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn'], { timeoutMs: 20_000 })
  let pid = 0
  for (const line of r.stdout.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1))
    if (line[0] === 'n') out.set(pid, line.slice(1))
  }
  return out
}

/** Processes that could be a ticket's tests or servers. */
export const candidates = (procs: Proc[]): Proc[] => procs.filter((p) => !PROTECTED.test(p.command) && (TEST_RUN.test(p.command) || SERVER.test(p.command)))

/**
 * Each ticket's test runs and servers: the topmost such process working inside the ticket's
 * workspace, with everything it started. The working folder decides, not the command line: a
 * workspace can run another one's node_modules.
 */
export function testRuns(procs: Proc[], folders: Map<number, string>, tickets: Pick<TicketRecord, 'identifier' | 'worktreePath'>[]): TestRun[] {
  const paths = tickets.flatMap((t) => (t.worktreePath ? [{ id: t.identifier, path: t.worktreePath }] : []))
  const owner = new Map<number, string>()
  for (const p of candidates(procs)) {
    const cwd = folders.get(p.pid)
    const t = paths.find((x) => cwd === x.path || cwd?.startsWith(`${x.path}/`))
    if (t) owner.set(p.pid, t.id)
  }
  return procs.flatMap((p) => {
    const ticket = owner.get(p.pid)
    if (!ticket || owner.has(p.ppid)) return []
    const tree = [p]
    for (const x of tree) tree.push(...procs.filter((c) => c.ppid === x.pid && !tree.includes(c)))
    return [{ ticket, pids: tree.map((x) => x.pid), rssKb: tree.reduce((n, x) => n + x.rssKb, 0), ageMs: p.ageMs, server: !tree.some((x) => TEST_RUN.test(x.command)) }]
  })
}

/** Slack between a stage's recorded start and the processes its agent starts. */
const STAGE_SLACK_MS = 60_000

/**
 * What nobody needs any more: tests and servers begun before their ticket finished, and tests begun
 * before the ticket's current stage or while it is parked. Anything a person starts later in a finished workspace is left alone.
 */
export function leftoverRuns(runs: TestRun[], tickets: TicketRecord[], now: number): TestRun[] {
  return runs.filter((r) => {
    const t = tickets.find((x) => x.identifier === r.ticket) as TicketRecord
    const stage = t.stage ? t.stages[t.stage] : undefined
    const began = now - r.ageMs
    if (t.status === 'done' || t.status === 'closed') return stage?.finishedAt !== undefined && began < stage.finishedAt
    if (r.server) return false
    return Boolean(t.deferredAt) || (stage?.startedAt !== undefined && began < stage.startedAt - STAGE_SLACK_MS)
  })
}

export type Kill = (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void

export const realKill: Kill = (pid, signal) => {
  try {
    process.kill(pid, signal)
  } catch {
    // already gone
  }
}

/** Stop a run, children first; whatever ignored an earlier request (in `asked`) is forced. Returns the pids. */
export function stopRun(run: TestRun, asked: number[], kill: Kill): number[] {
  for (const pid of run.pids.toReversed()) kill(pid, asked.includes(pid) ? 'SIGKILL' : 'SIGTERM')
  return run.pids
}

export const gb = (kb: number): string => `${(kb / 1024 ** 2).toFixed(1)} GB`
