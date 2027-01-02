#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// Entry point: wires real adapters into the CLI. All logic lives in src/.
import { execFile, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { runCli } from '../src/cli.ts'
import { loadConfig } from '../src/config.ts'
import { realRunner } from '../src/exec.ts'
import type { Deps } from '../src/factory.ts'
import { GitHubIssues } from '../src/github-issues.ts'
import { Linear } from '../src/linear.ts'
import { Orca } from '../src/orca.ts'
import { createActionCenter } from '../src/server.ts'
import { Store } from '../src/state.ts'

const cfg = loadConfig()
const factoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const store = new Store(cfg.home)
const linear = cfg.tracker.kind === 'linear' ? new Linear(cfg, realRunner, undefined, undefined, join(store.root, 'linear-cache.json')) : new GitHubIssues(cfg, realRunner, undefined, join(store.root, 'tracker-cache.json'))
const deps: Deps = { cfg, run: realRunner, store, linear, orca: new Orca(cfg, realRunner), factoryRoot }
const io = { out: (s: string) => process.stdout.write(s + '\n'), err: (s: string) => process.stderr.write(s + '\n'), env: process.env }

// Re-read Linear for each project in a child process, so the web server itself never waits on it.
const keepFresh = async (): Promise<void> => {
  for (const p of store.listProjects()) {
    await new Promise((done) => execFile(process.execPath, ['--no-warnings=ExperimentalWarning', fileURLToPath(import.meta.url), 'graph', p.id], { timeout: 5 * 60_000 }, done))
  }
  setTimeout(keepFresh, 60_000)
}

const listen = (d: Deps, port: number) => {
  createActionCenter(d, join(d.factoryRoot, 'web')).listen(port, d.cfg.server.host, () => {
    process.stdout.write(`Action Center on http://${d.cfg.server.host}:${port}\n`)
    keepFresh()
  })
}

const spawn = (cmd: string, args: string[], env: Record<string, string>) =>
  spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } }).status ?? 1

// A spawnSync can hang the main thread; a worker thread still runs and kills the
// process when the supervisor's heartbeat goes stale, so its pane loop restarts it.
const watchdog = (file: string, staleMs: number) => {
  const src = `
    const { readFileSync } = require('node:fs')
    const { workerData: { file, staleMs, pid } } = require('node:worker_threads')
    const start = Date.now()
    setInterval(() => {
      let beat = 0
      try { const j = JSON.parse(readFileSync(file, 'utf8')); beat = Math.max(j.beat || 0, j.progressAt || 0) } catch {}
      const last = Math.max(beat, start)
      if (Date.now() - last > staleMs) {
        process.stderr.write('supervisor watchdog: no tick for ' + Math.round((Date.now() - last) / 60000) + ' min; exiting so the pane restarts it\\n')
        process.kill(pid, 'SIGKILL')
      }
    }, 30000)`
  new Worker(src, { eval: true, workerData: { file, staleMs, pid: process.pid } }).unref()
}

runCli(process.argv.slice(2), deps, io, { listen, spawn, watchdog }).then(
  (code) => {
    // exit only after piped stdout has drained, or large --json output is cut off
    if (process.argv[2] !== 'serve') process.stdout.write('', () => process.exit(code))
  },
  (e: Error) => {
    process.stderr.write(`sf: ${e.message}\n`)
    process.exit(1)
  }
)
