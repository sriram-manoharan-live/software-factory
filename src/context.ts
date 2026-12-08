// Context-window usage of a Claude Code session, read from its transcript on disk.
// Used for compaction reminders and the "compact at N tokens" policy.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Claude Code's project directory name for a working directory. */
export function claudeProjectDir(cwd: string, claudeHome = join(homedir(), '.claude')): string {
  return join(claudeHome, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
}

/** Newest transcript in the project dir (the live session), or null. */
export function latestTranscript(dir: string): string | null {
  if (!existsSync(dir)) return null
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t || a.f.localeCompare(b.f))
  return files.length ? join(dir, files[0].f) : null
}

interface Usage {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
}

/** Tokens in context after the last assistant turn of a transcript, or null if none. */
export function contextTokensFromTranscript(text: string): number | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim()
    if (!line) continue
    let row: { type?: string; isSidechain?: boolean; message?: { usage?: Usage } }
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (row.type === 'summary') return 0 // compacted/cleared since the last turn
    const u = row.message?.usage
    if (row.type !== 'assistant' || row.isSidechain || !u) continue
    return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0)
  }
  return null
}

export function contextTokensForCwd(cwd: string, claudeHome?: string): number | null {
  const t = latestTranscript(claudeProjectDir(cwd, claudeHome))
  return t ? contextTokensFromTranscript(readFileSync(t, 'utf8')) : null
}

/**
 * Background work the session launched (async subagents, background shell tasks) whose
 * completion notification has not arrived yet. A turn that ends while these run is waiting on
 * them, not on a person.
 */
export function pendingBackgroundTasks(text: string): string[] {
  const launched: string[] = []
  const finished = new Set<string>()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let row: { type?: string; toolUseResult?: { isAsync?: boolean; agentId?: string; backgroundTaskId?: string }; message?: { content?: unknown } }
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const r = row.toolUseResult
    const id = r?.isAsync ? r.agentId : r?.backgroundTaskId
    if (id) launched.push(id)
    // Completion notices arrive as user rows, or (newer Claude Code) as queue-operation and
    // queued-command attachment rows; only the assistant's own text could merely quote one.
    if (row.type !== 'assistant') for (const m of JSON.stringify(row).matchAll(/<task-id>([^<]+)<\/task-id>/g)) finished.add(m[1])
  }
  return launched.filter((id) => !finished.has(id))
}

export function backgroundTasksForCwd(cwd: string, claudeHome?: string): string[] {
  const t = latestTranscript(claudeProjectDir(cwd, claudeHome))
  return t ? pendingBackgroundTasks(readFileSync(t, 'utf8')) : []
}

export interface RateLimitHit {
  at: number // when the error was recorded (ms)
  text: string
}

/**
 * The session's latest assistant turn, if it is an API rate-limit error (HTTP 429 / "You've hit
 * your limit"). Only the latest turn counts: an agent that recovered is not limited.
 */
export function rateLimitFromTranscript(text: string): RateLimitHit | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: { type?: string; isApiErrorMessage?: boolean; error?: string; apiErrorStatus?: number; timestamp?: string; message?: { content?: { text?: string }[] } }
    try {
      row = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (row.type !== 'assistant') continue
    if (!row.isApiErrorMessage || (row.error !== 'rate_limit' && row.apiErrorStatus !== 429)) return null
    return { at: Date.parse(row.timestamp ?? '') || 0, text: row.message?.content?.[0]?.text ?? 'rate limited' }
  }
  return null
}

export function rateLimitForCwd(cwd: string, claudeHome?: string): RateLimitHit | null {
  const t = latestTranscript(claudeProjectDir(cwd, claudeHome))
  return t ? rateLimitFromTranscript(readFileSync(t, 'utf8')) : null
}

/**
 * When a "resets 12:20am" style limit lifts, as the next such wall-clock time after `now`
 * (local time), or null if the text has no time.
 */
export function resetTimeFrom(text: string, now: number): number | null {
  const m = /resets\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text)
  if (!m) return null
  let h = Number(m[1]) % 12
  if (m[3].toLowerCase() === 'pm') h += 12
  const d = new Date(now)
  d.setHours(h, Number(m[2] ?? 0), 0, 0)
  if (d.getTime() <= now) d.setDate(d.getDate() + 1)
  return d.getTime()
}

/**
 * The session's latest assistant turn, if it is a transient API error that is not a rate limit
 * (the machine slept mid-response, overloaded, network). Retrying the stage fixes these.
 */
export function apiErrorFromTranscript(text: string): RateLimitHit | null {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: { type?: string; isApiErrorMessage?: boolean; error?: string; apiErrorStatus?: number; timestamp?: string; message?: { content?: { text?: string }[] } }
    try {
      row = JSON.parse(lines[i])
    } catch {
      continue
    }
    if (row.type !== 'assistant') continue
    if (!row.isApiErrorMessage || row.error === 'rate_limit' || row.apiErrorStatus === 429) return null
    return { at: Date.parse(row.timestamp ?? '') || 0, text: row.message?.content?.[0]?.text ?? 'API error' }
  }
  return null
}

export function apiErrorForCwd(cwd: string, claudeHome?: string): RateLimitHit | null {
  const t = latestTranscript(claudeProjectDir(cwd, claudeHome))
  return t ? apiErrorFromTranscript(readFileSync(t, 'utf8')) : null
}
