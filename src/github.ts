// GitHub + local repo bootstrap for a new project: scaffold, first commit, private repo, push.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FactoryConfig } from './config.ts'
import { must, type Runner } from './exec.ts'

/** Repo-safe slug from a project name. */
export function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '')
  if (!s) throw new Error(`cannot derive a repo name from "${name}"`)
  return s
}

/** Commands an agent in a factory repo may run without asking (keeps red prompts for real questions). */
export const AGENT_ALLOW = [
  'Bash(git:*)',
  'Bash(gh pr:*)',
  'Bash(gh repo view:*)',
  'Bash(sf:*)',
  'Bash(orca linear:*)',
  'Bash(sf issue:*)',
  'Bash(npm:*)',
  'Bash(npx:*)',
  'Bash(node:*)',
  'Bash(pnpm:*)',
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(mkdir:*)'
]

export function scaffoldFiles(projectName: string, description: string, trackerUrl?: string): Record<string, string> {
  return {
    'README.md': `# ${projectName}\n\n${description || 'Built by the Software Factory.'}\n${trackerUrl ? `\nTickets: ${trackerUrl}\n` : ''}`,
    'CLAUDE.md': [
      `# ${projectName}`,
      '',
      'This repository is built by the Software Factory. Each GitHub issue is worked in its own',
      'Orca workspace on its own branch and moves through the `/sf-stage` pipeline.',
      '',
      '- Report stage progress with `sf stage <TICKET> <stage> done|fail [--note ...]`.',
      '- Keep changes scoped to the ticket; open follow-up tickets for out-of-scope work.',
      '- Every change ships with tests.',
      ''
    ].join('\n'),
    '.claude/settings.json': JSON.stringify({ permissions: { allow: AGENT_ALLOW } }, null, 2) + '\n',
    '.gitignore': 'node_modules/\n.DS_Store\ncoverage/\n.env\n.sf/logs/\n'
  }
}

export interface RepoResult {
  localPath: string
  repo: string // owner/name
  created: boolean
}

export function bootstrapRepo(
  cfg: FactoryConfig,
  run: Runner,
  p: { name: string; slug: string; description: string; url?: string }
): RepoResult {
  const localPath = join(cfg.orca.projectsRoot, p.slug)
  const owner = cfg.github.owner || must(run, 'gh', ['api', 'user', '--jq', '.login']).trim()
  const repo = `${owner}/${p.slug}`
  if (!existsSync(join(localPath, '.git'))) {
    mkdirSync(localPath, { recursive: true })
    for (const [rel, body] of Object.entries(scaffoldFiles(p.name, p.description, p.url))) {
      mkdirSync(join(localPath, rel, '..'), { recursive: true })
      writeFileSync(join(localPath, rel), body)
    }
    must(run, 'git', ['init', '-b', 'main'], { cwd: localPath })
    must(run, 'git', ['add', '-A'], { cwd: localPath })
    must(run, 'git', ['commit', '-m', `Bootstrap ${p.name} (Software Factory)`], { cwd: localPath })
  }
  const exists = run('gh', ['repo', 'view', repo, '--json', 'name']).code === 0
  if (!exists) {
    must(run, 'gh', ['repo', 'create', repo, `--${cfg.github.visibility}`, '--source', localPath, '--remote', 'origin', '--push'])
  } else if (run('git', ['remote', 'get-url', 'origin'], { cwd: localPath }).code !== 0) {
    must(run, 'git', ['remote', 'add', 'origin', `https://github.com/${repo}.git`], { cwd: localPath })
    must(run, 'git', ['push', '-u', 'origin', 'main'], { cwd: localPath })
  }
  return { localPath, repo, created: !exists }
}
