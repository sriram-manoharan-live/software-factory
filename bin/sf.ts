#!/usr/bin/env -S node --no-warnings=ExperimentalWarning
// Entry point: wires real adapters into the CLI. All logic lives in src/.
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCli } from '../src/cli.ts'
import { loadConfig } from '../src/config.ts'
import { realRunner } from '../src/exec.ts'
import type { Deps } from '../src/factory.ts'
import { Linear } from '../src/linear.ts'
import { Orca } from '../src/orca.ts'
import { createActionCenter } from '../src/server.ts'
import { Store } from '../src/state.ts'

const cfg = loadConfig()
const factoryRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const deps: Deps = { cfg, run: realRunner, store: new Store(cfg.home), linear: new Linear(cfg, realRunner), orca: new Orca(cfg, realRunner), factoryRoot }
const io = { out: (s: string) => process.stdout.write(s + '\n'), err: (s: string) => process.stderr.write(s + '\n'), env: process.env }

const listen = (d: Deps, port: number) => {
  createActionCenter(d, join(d.factoryRoot, 'web')).listen(port, d.cfg.server.host, () => {
    process.stdout.write(`Action Center on http://${d.cfg.server.host}:${port}\n`)
  })
}

const spawn = (cmd: string, args: string[], env: Record<string, string>) =>
  spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } }).status ?? 1

runCli(process.argv.slice(2), deps, io, { listen, spawn }).then(
  (code) => {
    if (process.argv[2] !== 'serve') process.exit(code)
  },
  (e: Error) => {
    process.stderr.write(`sf: ${e.message}\n`)
    process.exit(1)
  }
)
