// Software Factory plugin worker: reads factory state from disk, keeps the status bar and
// open panels current, notifies on needs-input / failed / done / compaction-due, and runs
// `sf` for actions so the panel and the Action Center share one deterministic code path.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { buildSnapshot, expandHome, memo, statusBar, transitions, type ProjectRecord, type Snapshot, type TicketRecord } from './model.ts'
import './protocol.ts'

export interface Settings {
  stateDir: string
  sfPath: string
  actionCenterUrl: string
  compactWarnPct: number
  notify: boolean
}

const DEFAULTS: Settings = {
  stateDir: '~/.software-factory/state',
  sfPath: '~/.local/bin/sf',
  actionCenterUrl: 'http://127.0.0.1:4777',
  compactWarnPct: 60,
  notify: true
}

export async function readSettings(orca: OrcaWorkerApi): Promise<Settings> {
  const s = (await orca.settings.get()) as Partial<Settings>
  return { ...DEFAULTS, ...s }
}

function readDir<T>(dir: string): T[] {
  if (!existsSync(dir)) return []
  const out: T[] = []
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue
    try {
      out.push(JSON.parse(readFileSync(join(dir, f), 'utf8')) as T)
    } catch {
      // a file mid-write is skipped; the next refresh picks it up
    }
  }
  return out
}

function readDoc<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export function loadSnapshot(s: Settings, home = homedir()): Snapshot {
  const dir = expandHome(s.stateDir, home)
  return buildSnapshot(readDir<TicketRecord>(join(dir, 'tickets')), readDir<ProjectRecord>(join(dir, 'projects')), {
    actionCenterUrl: s.actionCenterUrl,
    compactWarnPct: s.compactWarnPct
  }, readDoc<{ provider: string }>(join(dir, 'rotation.json'))?.provider ?? null, readDoc<{ providers?: { id: string; pct: number | null; unavailable: string | null }[] }>(join(dir, 'supervisor.json'))?.providers ?? [], readDoc<{ strategy?: string }>(join(dir, 'agents.json'))?.strategy)
}

/** PATH for `sf`: the worker's own PATH can miss the orca CLI, node and gh. */
export function sfPath(env: Record<string, string | undefined> = process.env): string {
  const dirs = [env.ORCA_CLI_BIN_DIR, '/Applications/Orca.app/Contents/Resources/bin', dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', ...(env.PATH ?? '').split(':'), '/usr/bin', '/bin']
  return [...new Set(dirs.filter((d): d is string => Boolean(d)))].join(':')
}

/** Run `sf <args>`; resolves with stdout or rejects with the CLI's error text. */
export function runSf(s: Settings, args: string[], home = homedir()): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(expandHome(s.sfPath, home), args, { timeout: 60_000, env: { ...process.env, PATH: sfPath() } }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()))
      else resolve(stdout.trim())
    })
  })
}

const ID = /^[A-Za-z][A-Za-z0-9]*-\d+$/

let timer: ReturnType<typeof setInterval> | null = null

export default function activate(orca: OrcaWorkerApi): void {
  let last: Snapshot | null = null

  const refresh = async (): Promise<Snapshot> => {
    const s = await readSettings(orca)
    const snap = loadSnapshot(s)
    const prev = ((await orca.storage.get('memo')) ?? {}) as ReturnType<typeof memo>
    const seen = new Set(((await orca.storage.get('notified')) ?? []) as string[])
    if (s.notify) {
      for (const n of transitions(prev, snap)) {
        if (seen.has(n.key)) continue
        seen.add(n.key)
        await orca.host.call('notifications.show', { title: n.title, body: n.body }).catch((e: Error) => orca.log(`notify failed: ${e.message}`))
      }
    }
    await orca.storage.set('memo', memo(snap))
    await orca.storage.set('notified', [...seen].slice(-500))
    const bar = statusBar(snap)
    await orca.host.call('statusBar.update', { id: 'sf', text: bar.text, tone: bar.tone, tooltip: bar.tooltip }).catch(() => {})
    if (JSON.stringify(snap) !== JSON.stringify(last)) orca.panels.post('sf.changed', snap)
    last = snap
    return snap
  }

  const act = async (args: string[]): Promise<{ ok: boolean; message: string }> => {
    try {
      const message = await runSf(await readSettings(orca), args)
      void refresh()
      return { ok: true, message }
    } catch (e) {
      return { ok: false, message: (e as Error).message }
    }
  }

  const checkId = (id: string) => {
    if (!ID.test(id)) throw new Error(`invalid ticket id: ${id}`)
  }

  orca.panels.handle('sf.snapshot', () => refresh())
  orca.panels.handle('sf.act', ({ id, prompt }) => {
    checkId(id)
    return act(['act', id, ...(prompt ? [prompt] : [])])
  })
  orca.panels.handle('sf.start', ({ id }) => {
    checkId(id)
    return act(['start', id, '--force'])
  })
  orca.panels.handle('sf.answer', ({ id, answer }) => {
    checkId(id)
    if (!answer.trim()) throw new Error('empty answer')
    return act(['answer', id, answer])
  })
  orca.panels.handle('sf.project', ({ id, action, goal }) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error(`invalid project id: ${id}`)
    if (!['start', 'pause', 'resume', 'replan', 'qa', 'heal-plan', 'heal-fix'].includes(action)) throw new Error(`invalid action: ${action}`)
    if (action === 'heal-plan' || action === 'heal-fix') return act(['heal', action.slice(5), id])
    return act(['project', action, id, ...(action === 'replan' && goal?.trim() ? ['--goal', goal.trim()] : [])])
  })
  orca.panels.handle('sf.openProject', async ({ id }) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error(`invalid project id: ${id}`)
    const url = `${(await readSettings(orca)).actionCenterUrl.replace(/\/+$/, '')}/#${encodeURIComponent(id)}`
    return new Promise((resolve) => {
      execFile('orca', ['tab', 'create', '--url', url], { env: { ...process.env, PATH: sfPath() } }, (err, _out, stderr) => resolve({ ok: !err, message: err ? (stderr || err.message).trim() : 'opened in an Orca tab' }))
    })
  })
  orca.panels.handle('sf.handoff', ({ id, to }) => {
    checkId(id)
    if (!['claude', 'codex', 'cursor'].includes(to)) throw new Error(`invalid agent: ${to}`)
    return act(['handoff', id, to])
  })
  orca.panels.handle('sf.strategy', ({ strategy }) => {
    if (!['cycle', 'spread'].includes(strategy)) throw new Error(`invalid strategy: ${strategy}`)
    return act(['agents', '--strategy', strategy])
  })
  orca.panels.handle('sf.pin', ({ id, agent }) => {
    checkId(id)
    if (!['claude', 'codex', 'cursor', 'auto'].includes(agent)) throw new Error(`invalid agent: ${agent}`)
    return act(['agents', 'pin', id, agent])
  })
  orca.panels.handle('sf.interact', ({ id, on }) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(id)) throw new Error(`invalid project id: ${id}`)
    return act(['interact', id, on ? 'on' : 'off'])
  })
  orca.panels.handle('sf.close', ({ id }) => {
    checkId(id)
    return act(['close', id])
  })

  orca.events.on('agent.status.changed', () => void refresh())
  orca.events.on('workspace.changed', () => void refresh())

  orca.commands.register('sf.refresh', async () => {
    const snap = await refresh()
    return statusBar(snap).text
  })
  orca.commands.register('sf.openActionCenter', async () => {
    const s = await readSettings(orca)
    await new Promise<void>((resolve) => execFile('open', [s.actionCenterUrl], () => resolve()))
    return `Opened ${s.actionCenterUrl}`
  })

  timer = setInterval(() => void refresh(), 4000)
  timer.unref?.()
  void refresh()
}

/** Orca awaits this before stopping the worker. */
export function deactivate(): void {
  if (timer) clearInterval(timer)
  timer = null
}
