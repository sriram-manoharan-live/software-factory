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
