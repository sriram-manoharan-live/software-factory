// Process execution behind an injectable interface so every adapter is testable
// without touching the real orca/gh/git binaries.
import { spawnSync } from 'node:child_process'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

export interface RunOptions {
  cwd?: string
  input?: string
  env?: Record<string, string>
  /** Kill the process after this long (default 120 s); a hung CLI must never stall a loop. */
  timeoutMs?: number
}

export type Runner = (cmd: string, args: string[], opts?: RunOptions) => RunResult

export const realRunner: Runner = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 120_000,
    killSignal: 'SIGKILL'
  })
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? String(r.error)
  }
}

export class CommandError extends Error {
  readonly result: RunResult
  constructor(cmd: string, args: string[], result: RunResult) {
    super(`${cmd} ${args.join(' ')} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 500)}`)
    this.result = result
  }
}

/** Run and throw on non-zero exit. */
export function must(run: Runner, cmd: string, args: string[], opts?: RunOptions): string {
  const r = run(cmd, args, opts)
  if (r.code !== 0) throw new CommandError(cmd, args, r)
  return r.stdout
}

/** Orca-style JSON envelope: { ok, result, error }. */
export function runJson<T>(run: Runner, cmd: string, args: string[], opts?: RunOptions): T {
  const r = run(cmd, args, opts)
  let parsed: { ok?: boolean; result?: T; error?: { code?: string; message?: string } }
  try {
    parsed = JSON.parse(r.stdout)
  } catch {
    throw new CommandError(cmd, args, r)
  }
  if (parsed.ok === false || r.code !== 0) {
    const e = new CommandError(cmd, args, {
      ...r,
      stderr: `${parsed.error?.code ?? 'error'}: ${parsed.error?.message ?? r.stderr}`
    })
    throw e
  }
  return parsed.result as T
}

/** Synchronous sleep that does not spin the CPU. */
export function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
