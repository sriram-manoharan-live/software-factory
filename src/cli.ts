// `sf` command dispatcher. Every verb is deterministic; agents call these instead of improvising.
import { pinAgent, setAgentSettings } from './agentsettings.ts'
import { setInteract } from './autonomy.ts'
import { promptTable } from './prompts.ts'
import { GitHubIssues } from './github-issues.ts'
import { Linear } from './linear.ts'
import { migrateToGitHub } from './migrate.ts'
import { answerDesign, askDesign, askLevelByName, parseOptions, setAskLevel } from './design.ts'
import { handoff, handoffPath, writeHandoffNote } from './handoff.ts'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { configPath, STAGE_IDS, type FactoryConfig, type StageId } from './config.ts'
import { agentLoop, type Interactive } from './agent.ts'
import { comboSummary, launchComboAgent, manifestPath, postComboReport, prepareCombo, type ComboManifest, type ComboReport } from './combo.ts'
import { mergePr, openPr } from './prflow.ts'
import { copilotGate, resolveThread, runAdversary, ticketThreads } from './review.ts'
import { setSettings, settings, startSupervisorPane, supervise, type SupervisorStatus } from './supervisor.ts'
import { sleepMs } from './exec.ts'
import { conduct } from './conductor.ts'
import { pauseProject, replanProject, resumeProject, runOf, startProject } from './projectrun.ts'
import { projectReport } from './report.ts'
import { afterRun, launchPreprod, preprodDone, setLean } from './preprod.ts'
import { healingPlanned, logFiles, planHealing, purgeLogs, recordInteraction, workOnHealing } from './heal.ts'
import { launchProjectQa, parseQaReport, postProjectQa } from './projectqa.ts'
import { ensureSummaryTicket, postToSummary, recordRun } from './summary.ts'
import { postScope, startPlanning, startScoping } from './scope.ts'
import { actionCenterLink, startWebPane, actOnTicket, answerTicket, adoptPlanTickets, archiveTicket, bootstrapProject, linkProject, closeTicket, detectNewProjects, markPlanned, postQaReport, projectView, reportStage, startReady, startTicket, type Deps } from './factory.ts'
import { applyPlan, validatePlan } from './plan.ts'
import { modelFor, STAGES } from './pipeline.ts'
import { STATUS_ICON } from './status.ts'

export interface Io {
  out: (s: string) => void
  err: (s: string) => void
  env: NodeJS.ProcessEnv
}

export interface Parsed {
  pos: string[]
  flags: Record<string, string | true>
}

export function parseArgs(argv: string[]): Parsed {
  const pos: string[] = []
  const flags: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) flags[a.slice(2, eq)] = a.slice(eq + 1)
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[a.slice(2)] = argv[++i]
      else flags[a.slice(2)] = true
    } else pos.push(a)
  }
  return { pos, flags }
}

export const USAGE = `sf — Software Factory

Setup
  sf install [--bin-dir <dir>] [--skills-dir <dir>]   Link skills into Claude Code, put sf on PATH
  sf init --owner <gh-owner> [--repo <owner/name>]   Tickets live in GitHub Issues (default repo <owner>/sf-tickets)
  sf init --workspace <id> --team <KEY> [--owner <gh-owner>]   Use Linear instead
  sf config                         Print the effective config (including the default prompt of every stage)
  sf prompts [stage]                Show each stage's prompt; custom ones are marked (set prompts.<stage> in config.json)

Projects
  sf projects                       List factory projects
  sf watch [--dry-run|--check]      Bootstrap projects newly started (issue labelled sf:started)
  sf project create <name> [--description <text>]   Create a project (an issue in the tickets repo)
  sf project bootstrap <projectId>  Repo + GitHub + Orca project + planning agent
  sf project link <local-id> <projectId>   Move a factory-only project into a tracker project
  sf project start|pause|resume <id>  Run the project stage by stage (supervisor starts each stage's tickets)
  sf project replan <id> [--goal <text>]  Pause and open the planner to revise the remaining work
  sf project run <id> [--json]      Run state and log
  sf project report <id> [--run <n>] [--post <ISSUE>] [--append <file.md>]   Markdown record of a run
  sf project summary <id>           The project's summary ticket (created when it is planned)
  sf project scope <id>             Research and write a detailed, referenced scope (skill sf-project-scope)
  sf project scope-post <id> <file> Post a scope to the summary ticket
  sf project plan <id>              Open the planner (skill sf-plan-project)
  sf project record <id> [files...] [--run <n>]   Upload test assets and post the run report to the summary ticket
  sf project qa <id>                Open the final QA agent (skill sf-project-qa); starts by itself when a run finishes
  sf project qa-report <id> <report.json> [files...]   Post final QA results with screenshots/video to the summary ticket
  sf plan validate <plan.json>
  sf plan apply <plan.json>         Create the plan's tickets and dependencies
  sf graph <projectId> [--json]     Dependency tree by stage
  sf ready <projectId> [--start]    Tickets whose dependencies are done

Tickets
  sf start <ID> [--force] [--project <id>]  Workspace + agent + conductor in Orca
  sf stage <ID> <stage> done|fail [--note <text>] [--pr <url>]
  sf handoff <ID> [claude|codex|cursor]  Move a ticket to another agent (no agent: just write the note)
  sf project add <id> <ID...>       Add existing tickets to a project's dependency tree
  sf agents [--strategy cycle|spread] [--order claude,codex] [--per-agent <n>] [--switch-at <pct>]
  sf agents pin <ID> claude|codex|cursor|auto   Choose the agent a ticket starts on
  sf interact <project> [on|off]    Make a project's agents wait for your answers (default: they decide)
  sf act <ID> [prompt...]           Prompt the ticket's agent in its Orca terminal
  sf answer <ID> <option|text> [--note <text>]   Answer what a waiting agent asked (option key or free text; --note adds a remark to a design choice)
  sf ask-level <project> [none|major|all]   Which design decisions agents stop to ask you (default none: they decide)
  sf ask <ID> --level major|minor --title <t> --options "A::why|B::why" [--context <c>] [--recommend <n>]   (agents) Raise a design decision
  sf history <ID> [--json]          Every stage run, retry, question and answer for a ticket
  sf conduct <ID>                   Drive the ticket through the pipeline (runs in its Orca pane)
  sf agent <ID>                     Run the ticket's agent, relaunching on model/context switches
  sf preprod start <id>             Pre-prod ready phase now: pauses the run, reviews + simplify on the whole repo (skill sf-preprod)
  sf preprod done <id> [--note <t>] Called by the pre-prod agent when finished
  sf preprod lean <id> on|off       Lean tickets (no per-ticket reviews); reviews run once in pre-prod at the end of the run
  sf heal plan <id>                 Self-healing: analyse the project's logs, create fix tickets as a final stage (skill sf-heal)
  sf heal fix <id>                  Work on the healing tickets (runs them), then purge the analysed logs
  sf heal logs <id>                 Print the project's log files
  sf heal done <id> [ID...] [--note <text>]   Called by the planner: the fix tickets it created (none = nothing to fix)
  sf heal purge <id>                Delete the project's logs
  sf issue <ID> [--json]            Show a ticket with its comments and blockers (what agents read)
  sf issue create --title <t> [--body <text>] [--project <id>] [--estimate <n>] [--labels a,b]   Create a ticket
  sf tracker migrate [--dry-run]    Copy every project and ticket from Linear into GitHub Issues (nothing is deleted in Linear)
  sf qa-report <ID> <report.json>   Post QA results to the ticket
  sf close <ID>                     Remove a done ticket's workspace
  sf status [<ID>]                  Ticket status
  sf model <stage> [--ticket <ID>]  Model the pipeline uses for a stage

Supervisor
  sf supervise                      Run the supervisor loop (in its Orca pane)
  sf supervisor start|status        Open it in Orca / show agents, limits, events
  sf supervisor set [--max-agents <n>] [--auto-start on|off]

Pull requests
  sf pr open <ID>                   Push the ticket's branch (off main) and open its PR to main
  sf pr merge <ID>                  Merge it into main (the conductor does this when the pipeline passes)

Reviews
  sf adversary <ID>                 Review by a different model (Codex or another Claude); posted on the PR
  sf pr-copilot <ID>                Request Copilot's review and wait for it
  sf pr-threads <ID> [--json]       Unresolved PR review threads
  sf pr-resolve <ID> <threadId> [--reply <text>]

Combo testing
  sf combo <projectId> [IDs...] [--no-agent]    Merge features onto main in a new workspace, test together
  sf combo-report <manifest.json> <report.json> Post the combined test summary to each ticket

Action Center
  sf serve [--port <n>]             Web app on http://127.0.0.1:4777
  sf web start                      Run it in its own Orca pane (stays up)
  sf link [project] [--stage <n>] [--ticket <ID>]   Deep links to a project, a stage lane or a ticket
`

const need = (v: string | undefined, what: string): string => {
  if (!v) throw new Error(`missing ${what}\n\n${USAGE}`)
  return v
}

const asStage = (s: string | undefined): StageId => {
  if (!s || !(STAGE_IDS as readonly string[]).includes(s)) throw new Error(`stage must be one of: ${STAGE_IDS.join(', ')}`)
  return s as StageId
}

const readJson = (p: string): unknown => JSON.parse(readFileSync(p, 'utf8'))

export interface CliHooks {
  /** Start the Action Center HTTP server (bin/sf.ts binds a real port; tests record the call). */
  listen: (d: Deps, port: number) => void
  /** Run the agent attached to this terminal (bin/sf.ts inherits stdio; tests record the call). */
  spawn: Interactive
  sleep?: (ms: number) => void
  /** Kill this process if `file`'s beat goes stale (bin/sf.ts runs a watchdog thread; tests record it). */
  watchdog?: (file: string, staleMs: number) => void
  /** The GitHub Issues tracker `sf tracker migrate` copies into (tests pass one on a fake GitHub). */
  target?: GitHubIssues
}

/** `interact <project…> [on|off]`: have a project's agents wait for you, or run on their own. */
function interactCommand(d: Deps, words: string[], print: (s: string) => void): number {
  const last = words.at(-1)
  const on = last !== 'off'
  const name = (last === 'on' || last === 'off' ? words.slice(0, -1) : words).join(' ')
  if (!name) throw new Error('missing project name')
  const p = setInteract(d, name, on)
  print(`${p.name}: ${on ? 'interact on; agents wait for your answers' : 'interact off; agents decide for themselves'}`)
  return 0
}

export async function runCli(argv: string[], d: Deps, io: Io, hooks: CliHooks): Promise<number> {
  const { pos, flags } = parseArgs(argv)
  const [cmd, sub, ...rest] = pos
  const json = flags.json === true
  const print = (v: unknown) => io.out(typeof v === 'string' ? v : JSON.stringify(v, null, 2))

  switch (cmd) {
    case undefined:
    case 'help':
      io.out(USAGE)
      return 0

    case 'init': {
      const path = configPath(io.env)
      const cur: Partial<FactoryConfig> = existsSync(path) ? (readJson(path) as Partial<FactoryConfig>) : {}
      const linear = typeof flags.workspace === 'string'
      const next = {
        ...cur,
        tracker: { ...cur.tracker, kind: linear ? 'linear' : 'github', ...(typeof flags.repo === 'string' ? { repo: flags.repo } : {}) },
        ...(linear ? { linear: { ...cur.linear, workspaceId: flags.workspace, teamKey: need(flags.team as string, '--team') } } : {}),
        github: { ...cur.github, ...(typeof flags.owner === 'string' ? { owner: flags.owner } : {}) }
      }
      if (!linear && !next.github.owner) throw new Error('missing --owner (your GitHub user or organisation)')
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, JSON.stringify(next, null, 2) + '\n')
      print(`wrote ${path}`)
      return 0
    }

    case 'config':
      print(d.cfg)
      return 0

    case 'install': {
      const skillsDir = typeof flags['skills-dir'] === 'string' ? flags['skills-dir'] : join(need(io.env.HOME, 'HOME'), '.claude', 'skills')
      const binDir = typeof flags['bin-dir'] === 'string' ? flags['bin-dir'] : join(need(io.env.HOME, 'HOME'), '.local', 'bin')
      print(install(d.factoryRoot, skillsDir, binDir).join('\n'))
      return 0
    }

    case 'projects':
      for (const p of d.store.listProjects()) print(`${p.phase.padEnd(12)} ${p.name}  ${p.repo ?? ''}  (${p.id})`)
      return 0

    case 'watch': {
      const fresh = await detectNewProjects(d)
      // --check: for automation prechecks; exit 0 only when there is something to bootstrap.
      if (flags.check) {
        print(fresh.length ? `new: ${fresh.map((p) => p.name).join(', ')}` : 'no new started projects')
        return fresh.length ? 0 : 1
      }
      if (!fresh.length) print('no new started projects')
      for (const p of fresh) {
        if (flags['dry-run']) print(`would bootstrap ${p.name} (${p.id})`)
        else {
          const rec = bootstrapProject(d, p)
          print(`bootstrapped ${rec.name} → ${rec.repo} (${rec.localPath}); planning agent started`)
        }
      }
      return 0
    }

    case 'project': {
      if (sub === 'create') {
        const name = need(rest.join(' '), 'project name')
        const p = await d.linear.createProject(name, typeof flags.description === 'string' ? flags.description : '')
        print(json ? p : `created project ${p.name} (${p.id}) ${p.url ?? ''}`)
        return 0
      }
      if (sub === 'start' || sub === 'pause' || sub === 'resume') {
        const id = need(rest[0], 'projectId')
        const p = sub === 'start' ? startProject(d, id) : sub === 'pause' ? pauseProject(d, id) : resumeProject(d, id)
        print(`${p.name}: ${runOf(p).state} (run ${runOf(p).runs})`)
        return 0
      }
      if (sub === 'add') {
        const id = need(rest[0], 'projectId')
        const tickets = rest.slice(1)
        if (!d.store.getProject(id)) throw new Error(`unknown project: ${id}`)
        if (!tickets.length) throw new Error('missing ticket id(s)')
        // Tracker projects list their own tickets; only factory-only ones need them recorded.
        for (const t of tickets) if (!id.startsWith('local-')) d.linear.setProject(t, id)
        if (id.startsWith('local-')) adoptPlanTickets(d, id, tickets)
        print(`${tickets.join(', ')} added to ${id}'s dependency tree`)
        return 0
      }
      if (sub === 'replan') {
        const r = replanProject(d, need(rest[0], 'projectId'), typeof flags.goal === 'string' ? flags.goal : undefined)
        print(`${r.project.name}: planner opened in Orca terminal ${r.terminal}; resume with sf project resume ${r.project.id}`)
        return 0
      }
      if (sub === 'scope') {
        print(`scoping agent (${d.cfg.scoping.model}, effort ${d.cfg.scoping.effort}) opened in Orca terminal ${startScoping(d, need(rest[0], 'projectId'))}`)
        return 0
      }
      if (sub === 'scope-post') {
        const r = postScope(d, need(rest[0], 'projectId'), need(rest[1], 'scope.md'))
        print(`scope posted to ${r.ticket}${r.parts > 1 ? ` in ${r.parts} parts` : ''}`)
        return 0
      }
      if (sub === 'plan') {
        print(`planner opened in Orca terminal ${startPlanning(d, need(rest[0], 'projectId'))}`)
        return 0
      }
      if (sub === 'summary') {
        print(ensureSummaryTicket(d, need(rest[0], 'projectId')))
        return 0
      }
      if (sub === 'record') {
        const id = need(rest[0], 'projectId')
        const r = recordRun(d, id, rest.slice(1), typeof flags.run === 'string' ? Number(flags.run) : undefined)
        print(`recorded on ${r.ticket}${r.assets.length ? `\n${r.assets.map((a) => `  ${a.url}`).join('\n')}` : ''}`)
        return 0
      }
      if (sub === 'qa') {
        print(`final QA agent opened in Orca terminal ${launchProjectQa(d, need(rest[0], 'projectId'))}`)
        return 0
      }
      if (sub === 'qa-report') {
        const id = need(rest[0], 'projectId')
        const report = parseQaReport(JSON.parse(readFileSync(need(rest[1], 'report.json'), 'utf8')))
        const qa = postProjectQa(d, id, report, rest.slice(2))
        print(`final QA ${qa.state}: ${qa.passed} passed, ${qa.failed} failed; posted to ${qa.ticket}${qa.assets?.length ? `\n${qa.assets.map((a) => `  ${a.url}`).join('\n')}` : ''}`)
        return qa.state === 'passed' ? 0 : 2
      }
      if (sub === 'report') {
        const id = need(rest[0], 'projectId')
        const extra = typeof flags.append === 'string' ? [readFileSync(flags.append, 'utf8').trim()] : []
        const md = projectReport(d, id, typeof flags.run === 'string' ? Number(flags.run) : undefined, extra)
        if (typeof flags.post === 'string') {
          d.linear.comment(flags.post, md)
          print(`posted run report to ${flags.post}`)
        } else print(md)
        return 0
      }
      if (sub === 'run') {
        const p = d.store.getProject(need(rest[0], 'projectId'))
        if (!p) throw new Error(`unknown project: ${rest[0]}`)
        const run = runOf(p)
        if (json) return print(run), 0
        print(`${p.name}: ${run.state} · run ${run.runs}${run.level != null ? ` · stage ${run.level + 1}` : ''}`)
        for (const e of run.log.slice(-15)) print(`  ${new Date(e.at).toISOString().slice(0, 19)} ${e.kind.padEnd(8)} ${e.message}`)
        return 0
      }
      if (sub === 'link') {
        const rec = linkProject(d, need(rest[0], 'local project id'), need(rest[1], 'project id'))
        print(`linked ${rec.name} → project ${rec.id}`)
        return 0
      }
      if (sub === 'bootstrap') {
        const id = need(rest[0], 'projectId')
        const p = (await d.linear.listProjects()).find((x) => x.id === id)
        if (!p) throw new Error(`project ${id} not found`)
        const rec = bootstrapProject(d, p, { launchPlanner: flags['no-planner'] !== true })
        print(json ? rec : `bootstrapped ${rec.name} → ${rec.repo} at ${rec.localPath}`)
        return 0
      }
      throw new Error(`unknown: sf project ${sub ?? ''}\n\n${USAGE}`)
    }

    case 'plan': {
      const plan = validatePlan(readJson(need(rest[0], 'plan.json')))
      if (sub === 'validate') {
        print(`plan ok: ${plan.tickets.length} tickets`)
        return 0
      }
      if (sub === 'apply') {
        // Finished work is never redone or dropped: refuse before changing anything.
        const finished = (plan.cancel ?? []).filter((id) => d.store.getTicket(id)?.status === 'done' || d.linear.getIssue(id).stateType === 'completed')
        if (finished.length) throw new Error(`cannot cancel finished ticket(s): ${finished.join(', ')}`)
        const before = plan.replaces && d.store.getProject(plan.projectId) ? projectView(d, plan.projectId).tickets : []
        const applied = applyPlan(plan, d.linear, join(d.cfg.home, 'plans'))
        for (const id of plan.cancel ?? []) archiveTicket(d, id)
        // Tickets that waited on a replaced one now wait on its replacement.
        for (const [old, key] of Object.entries(plan.replaces ?? {})) {
          for (const t of before.filter((x) => x.blockedBy.includes(old) && !['done', 'closed'].includes(x.status) && !plan.cancel!.includes(x.id))) {
            if (!d.linear.blockedBy(t.id).includes(applied.keys[key])) d.linear.addBlockedBy(t.id, applied.keys[key])
          }
        }
        if (plan.projectId.startsWith('local-')) adoptPlanTickets(d, plan.projectId, Object.values(applied.keys))
        if (d.store.getProject(plan.projectId)) {
          markPlanned(d, plan.projectId)
          // Every project gets a summary ticket when it is planned; each plan/replan is recorded there.
          const tree = projectView(d, plan.projectId).levels.map((ids, i) => `- Stage ${i + 1}: ${ids.join(', ')}`)
          const created = Object.entries(applied.keys).map(([k, v]) => `${v} (${k})`).join(', ')
          postToSummary(d, plan.projectId, [`## Plan applied`, '', plan.summary, '', `Tickets: ${created}${applied.canceled?.length ? ` · canceled: ${applied.canceled.join(', ')}` : ''}`, '', '### Stages', '', ...tree].join('\n'))
        }
        print(json ? applied : Object.entries(applied.keys).map(([k, v]) => `${v}  ${k}`).join('\n'))
        return 0
      }
      throw new Error(`unknown: sf plan ${sub}`)
    }

    case 'graph': {
      const v = projectView(d, need(sub, 'projectId'))
      if (json) return print(v), 0
      v.levels.forEach((ids, i) => {
        print(`Stage ${i + 1} (${ids.length} parallel)`)
        for (const id of ids) {
          const t = v.tickets.find((x) => x.id === id)!
          print(`  ${STATUS_ICON[t.status]} ${id} ${t.title}${t.blockedBy.length ? `  ← ${t.blockedBy.join(', ')}` : ''}${t.stageLabel ? `  [${t.stageLabel}]` : ''}`)
        }
      })
      return 0
    }

    case 'ready': {
      const id = need(sub, 'projectId')
      if (flags.start) print(`started: ${startReady(d, id).join(', ') || 'none'}`)
      else print(projectView(d, id).ready.join('\n') || 'none ready')
      return 0
    }

    case 'start': {
      const r = startTicket(d, need(sub, 'ticket id'), { force: flags.force === true, project: typeof flags.project === 'string' ? flags.project : undefined })
      print(json ? r : `${r.identifier} started in ${r.worktreePath}`)
      return 0
    }

    case 'stage': {
      const id = need(sub, 'ticket id')
      const stage = asStage(rest[0])
      const outcome = rest[1]
      if (outcome !== 'done' && outcome !== 'fail') throw new Error('outcome must be done or fail')
      // Review gate: every PR comment must be resolved before these stages can pass.
      if (outcome === 'done' && (stage === 'pr_comments' || stage === 'merge')) {
        const open = ticketThreads(d, id)
        if (open.length) throw new Error(`${open.length} unresolved PR review thread(s); fix and resolve them first (sf pr-threads ${id})`)
      }
      const r = reportStage(d, id, stage, outcome, typeof flags.note === 'string' ? flags.note : undefined, typeof flags.pr === 'string' ? flags.pr : undefined)
      print(`${id} ${stage} ${outcome} (status ${r.status})`)
      return 0
    }

    case 'issue': {
      if (sub === 'create') {
        const i = d.linear.createIssue({
          title: need(typeof flags.title === 'string' ? flags.title : undefined, '--title'),
          body: typeof flags.body === 'string' ? flags.body : '',
          project: typeof flags.project === 'string' ? flags.project : undefined,
          estimate: typeof flags.estimate === 'string' ? Number(flags.estimate) : undefined,
          labels: typeof flags.labels === 'string' ? flags.labels.split(',') : undefined
        })
        print(json ? i : `${i.identifier} ${i.url}`)
        return 0
      }
      const s = d.linear.show(need(sub, 'ticket id'))
      if (json) return print(s), 0
      print(`${s.issue.identifier} ${s.issue.title} [${s.issue.stateName}]\n${s.issue.url}\nblocked by: ${s.relations.map((r) => r.related).join(', ') || 'nothing'}\n\n${s.issue.description ?? ''}`)
      for (const c of s.comments) print(`\n--- ${c.author} ${c.at}\n${c.body}`)
      return 0
    }

    case 'tracker': {
      if (sub !== 'migrate') throw new Error('usage: sf tracker migrate [--dry-run]')
      const r = await migrateToGitHub(d, new Linear(d.cfg, d.run), hooks.target ?? new GitHubIssues(d.cfg, d.run), { dryRun: flags['dry-run'] === true, log: io.err, sleep: hooks.sleep ?? sleepMs })
      print(json ? r : `${flags['dry-run'] === true ? 'would create' : 'created'} ${r.created.length}, already there ${r.skipped.length}, blocked-by links ${r.relations}, reserved numbers ${r.padded}, failed ${r.failed.length}`)
      for (const f of r.failed) print(`failed ${f.id}: ${f.error}`)
      return r.failed.length ? 1 : 0
    }

    case 'prompts': {
      const rows = promptTable(d.cfg).filter((r) => !sub || r.stage === sub)
      if (!rows.length) throw new Error(`unknown stage: ${sub}`)
      for (const r of rows) print(`${r.stage}${r.custom ? '  (custom)' : ''}\n  ${r.prompt}`)
      return 0
    }

    case 'ask-level': {
      const name = need(sub, 'project')
      if (!rest[0]) return print(`${name}: design questions ${askLevelByName(d, name)}`), 0
      print(`${name}: design questions ${setAskLevel(d, name, rest[0]).askLevel}`)
      return 0
    }

    case 'ask': {
      const id = need(sub, 'ticket id')
      const level = flags.level
      if (level !== 'major' && level !== 'minor') throw new Error('--level must be major or minor')
      const r = askDesign(d, id, {
        level,
        title: need(typeof flags.title === 'string' ? flags.title : undefined, '--title'),
        context: typeof flags.context === 'string' ? flags.context : undefined,
        options: parseOptions(need(typeof flags.options === 'string' ? flags.options : undefined, '--options')),
        recommend: typeof flags.recommend === 'string' ? Number(flags.recommend) : undefined
      })
      print(r.message)
      return 0
    }

    case 'answer': {
      const id = need(sub, 'ticket id')
      if (d.store.getTicket(id)?.question?.kind === 'design') {
        const r = answerDesign(d, id, rest[0] ?? '', typeof flags.note === 'string' ? flags.note : undefined)
        print(`${id} ← ${r.history?.at(-1)?.note}`)
        return 0
      }
      const r = answerTicket(d, id, need(rest.join(' ') || undefined, 'answer'))
      print(`${id} ← ${r.history?.at(-1)?.note}`)
      return 0
    }

    case 'history': {
      const t = d.store.getTicket(need(sub, 'ticket id'))
      if (!t) throw new Error(`unknown ticket: ${sub}`)
      if (json) return print(t.history ?? []), 0
      for (const h of t.history ?? []) print(`${new Date(h.at).toISOString().slice(0, 19)} run ${h.run} ${(h.stage ?? '-').padEnd(18)} ${h.event.padEnd(11)} ${h.model ?? ''}${h.note ? `  ${h.note}` : ''}`)
      if (t.question) print(`waiting: ${t.question.prompt.split('\n')[0]}${t.question.options.length ? `  [${t.question.options.map((o) => `${o.key}=${o.label}`).join(', ')}]` : ''}`)
      return 0
    }

    case 'act': {
      const r = actOnTicket(d, need(sub, 'ticket id'), rest.join(' ') || undefined)
      print(r.started ? `${sub} started` : `${sub} ← ${r.prompt}`)
      return 0
    }

    case 'agents': {
      const patch = {
        ...(typeof flags.strategy === 'string' ? { strategy: flags.strategy } : {}),
        ...(typeof flags.order === 'string' ? { order: flags.order.split(',') } : {}),
        ...(typeof flags['per-agent'] === 'string' ? { maxPerProvider: flags['per-agent'] } : {}),
        ...(typeof flags['switch-at'] === 'string' ? { switchAtPct: flags['switch-at'] } : {})
      }
      if (sub === 'pin') pinAgent(d, need(rest[0], 'ticket'), rest[1] && rest[1] !== 'auto' ? rest[1] : null)
      const now = setAgentSettings(d, patch)
      io.out(`strategy: ${now.strategy} · agents: ${now.order.join(' → ')} · ${now.maxPerProvider} per agent · switch at ${now.switchAtPct}%`)
      for (const [t, a] of Object.entries(now.pins)) io.out(`${t} → ${a}`)
      return 0
    }
    case 'interact': {
      return interactCommand(d, [sub, ...rest].filter(Boolean) as string[], io.out)
    }

    case 'handoff': {
      const id = need(sub, 'ticket id')
      if (!rest[0]) {
        const t = d.store.getTicket(id)
        if (!t) throw new Error(`unknown ticket: ${id}`)
        print(writeHandoffNote(d, t))
        return 0
      }
      const r = handoff(d, id, rest[0])
      print(`${id} → ${rest[0]} (${r.stage ?? 'not started'}); note: ${handoffPath(d, id)}`)
      return 0
    }

    case 'agent': {
      const id = need(sub, 'ticket id')
      const n = agentLoop(d, id, hooks.spawn, io.out)
      io.out(`${id}: agent exited after ${n} launch${n === 1 ? '' : 'es'}`)
      return 0
    }

    case 'conduct': {
      const id = need(sub, 'ticket id')
      io.out(`conductor for ${id}: pipeline ${STAGES.map((s) => s.label).join(' → ')}`)
      const final = conduct(d, id, { log: (l) => io.out(`[${new Date().toISOString().slice(11, 19)}] ${l}`) })
      io.out(`conductor for ${id} exited: ${final}`)
      return 0
    }

    case 'preprod': {
      const id = need(rest[0], 'projectId')
      if (sub === 'start') print(`pre-prod ready agent opened in Orca terminal ${launchPreprod(d, id, true)}`)
      else if (sub === 'done') {
        preprodDone(d, id, typeof flags.note === 'string' ? flags.note : undefined)
        print('pre-prod ready phase recorded as done')
      } else if (sub === 'lean') print(`lean pipeline ${setLean(d, id, rest[1] !== 'off').lean ? 'on' : 'off'}`)
      else throw new Error('usage: sf preprod start|done|lean <projectId>')
      return 0
    }
    case 'heal': {
      const [id, ...ids] = rest
      const pid = need(id, 'projectId')
      if (sub === 'plan') print(`healing planner opened in Orca terminal ${planHealing(d, pid)}`)
      else if (sub === 'fix') {
        const r = workOnHealing(d, pid)
        print(`fixing healing tickets (run ${r.project.run?.runs}); purged ${r.purged} log file(s)`)
      } else if (sub === 'logs') print(logFiles(d, pid).join('\n') || 'no logs yet')
      else if (sub === 'done') {
        const h = healingPlanned(d, pid, ids, typeof flags.note === 'string' ? flags.note : undefined)
        print(h.state === 'clean' ? 'nothing to fix' : `healing planned: ${h.tickets!.join(', ')}`)
        if (d.store.getProject(pid)?.lean) afterRun(d, pid) // lean: fix tickets run, then final QA
      } else if (sub === 'purge') print(`purged ${purgeLogs(d, pid)} log file(s)`)
      else if (sub === 'record') {
        // QA and test runs report what broke while using the product: `sf heal record <id> --kind ui-step --message ...`
        if (typeof flags.message !== 'string') throw new Error('usage: sf heal record <projectId> --message <text> [--kind ui-step] [--source qa] [--route /x] [--action ...]')
        const source = flags.source === 'client' || flags.source === 'server' || flags.source === 'test' ? flags.source : 'qa'
        const file = recordInteraction(d, pid, {
          source,
          kind: typeof flags.kind === 'string' ? flags.kind : 'ui-step',
          message: flags.message,
          ...(typeof flags.route === 'string' ? { route: flags.route } : {}),
          ...(typeof flags.action === 'string' ? { action: flags.action } : {})
        })
        print(file ? `recorded in ${file}` : 'project has no local repo; nothing recorded')
      } else throw new Error('usage: sf heal plan|fix|logs|done|purge|record <projectId>')
      return 0
    }
    case 'qa-report': {
      const id = need(sub, 'ticket id')
      const r = readJson(need(rest[0], 'report.json')) as { passed: number; failed: number; summary: string; details: string }
      if (typeof r.passed !== 'number' || typeof r.failed !== 'number' || typeof r.summary !== 'string') throw new Error('report needs passed, failed, summary, details')
      postQaReport(d, id, { ...r, details: String(r.details ?? '') })
      print(`posted QA report to ${id}`)
      return r.failed === 0 ? 0 : 2
    }

    case 'close':
      print(`${closeTicket(d, need(sub, 'ticket id')).identifier} closed`)
      return 0

    case 'status': {
      const ts = sub ? [d.store.getTicket(sub)].filter((t) => t !== null) : d.store.listTickets()
      if (sub && !ts.length) throw new Error(`unknown ticket: ${sub}`)
      if (json) return print(ts), 0
      for (const t of ts) print(`${STATUS_ICON[t.status]} ${t.identifier.padEnd(9)} ${t.status.padEnd(11)} ${t.stage ?? '-'}  ${t.title}`)
      return 0
    }

    case 'model': {
      const stage = asStage(sub)
      const t = typeof flags.ticket === 'string' ? d.store.getTicket(flags.ticket) : null
      print(modelFor(stage, t ?? {}, d.cfg))
      return 0
    }

    case 'supervise':
      io.out(`supervisor: max ${settings(d).maxAgents} agents, tick ${d.cfg.supervisor.tickMs / 1000}s`)
      // A tick wedged in a child process call can block forever; its pane loop restarts it.
      hooks.watchdog?.(join(d.store.root, 'supervisor.json'), Math.max(15 * 60_000, 20 * d.cfg.supervisor.tickMs))
      supervise(d, { log: (l) => io.out(`[${new Date().toISOString().slice(11, 19)}] ${l}`), maxTicks: typeof flags.ticks === 'string' ? Number(flags.ticks) : undefined, sleep: hooks.sleep })
      return 0

    case 'supervisor': {
      if (sub === 'interact') return interactCommand(d, rest, io.out)
      if (sub === 'start') {
        print(`supervisor started in Orca terminal ${startSupervisorPane(d)}`)
        return 0
      }
      if (sub === 'set') {
        const s = setSettings(d, {
          ...(typeof flags['max-agents'] === 'string' ? { maxAgents: Number(flags['max-agents']) } : {}),
          ...(typeof flags['auto-start'] === 'string' ? { autoStart: flags['auto-start'] === 'on' } : {})
        })
        print(`max agents ${s.maxAgents}, auto-start ${s.autoStart ? 'on' : 'off'}`)
        return 0
      }
      if (sub === 'status') {
        const s = d.store.getDoc<SupervisorStatus>('supervisor')
        if (json) return print(s), 0
        if (!s) return print('supervisor has not run yet (sf supervisor start)'), 0
        print(`beat ${new Date(s.beat).toISOString()} · agents ${s.active}/${s.maxAgents} · queue ${s.queue.join(', ') || 'empty'}${s.paused ? ` · PAUSED: ${s.pauseReason}` : ''}`)
        if (s.usage) print(`usage: session ${s.usage.sessionPct ?? '?'}% · weekly ${s.usage.weeklyPct ?? '?'}%`)
        if (s.memory) print(`memory: ${s.memory.level} · ${s.memory.freePct}% free · swap ${s.memory.swapPct}% of RAM${s.deferred?.length ? ` · parked: ${s.deferred.join(', ')}` : ''}`)
        for (const a of s.agents) print(`  ${a.id.padEnd(9)} ${a.status.padEnd(11)} ${(a.stageLabel ?? '-').padEnd(18)} ${a.model ?? '-'}${a.retries ? ` · ${a.retries} retries` : ''}`)
        for (const e of s.events.slice(0, 10)) print(`  ${new Date(e.at).toISOString().slice(11, 19)} ${e.kind} ${e.message}`)
        return 0
      }
      throw new Error(`unknown: sf supervisor ${sub ?? ''}`)
    }

    case 'adversary': {
      const r = runAdversary(d, need(sub, 'ticket id'))
      print(`${r.adversary.agent === 'codex' ? 'Codex' : r.adversary.model}: ${r.verdict} — findings in ${r.file} (also on the PR)`)
      return 0
    }

    case 'pr': {
      const id = need(rest[0], 'ticket id')
      if (sub === 'open') {
        const r = openPr(d, id)
        print(json ? r : `${r.created ? 'opened' : 'updated'} ${r.url} (${r.branch} → ${d.cfg.github.baseBranch}); merges automatically ${r.autoMerge === 'github' ? 'via GitHub auto-merge' : 'by the factory'} when the pipeline passes`)
        return 0
      }
      if (sub === 'merge') {
        const r = mergePr(d, id, hooks.sleep ?? sleepMs)
        print(`${r.already ? 'already merged' : 'merged'}: ${r.url}`)
        return 0
      }
      throw new Error(`unknown: sf pr ${sub}`)
    }

    case 'pr-copilot':
      print(`copilot review: ${copilotGate(d, need(sub, 'ticket id'), hooks.sleep ?? sleepMs)}`)
      return 0

    case 'pr-threads': {
      const threads = ticketThreads(d, need(sub, 'ticket id'))
      if (json) return print(threads), 0
      if (!threads.length) print('no unresolved review threads')
      for (const t of threads) print(`${t.id}  ${t.author}  ${t.path ?? ''}${t.line ? `:${t.line}` : ''}${t.outdated ? ' (outdated)' : ''}
    ${t.body.split('\n')[0].slice(0, 160)}`)
      return 0
    }

    case 'pr-resolve': {
      need(sub, 'ticket id')
      const thread = need(rest[0], 'thread id')
      resolveThread(d.run, thread, typeof flags.reply === 'string' ? flags.reply : undefined)
      print(`resolved ${thread}`)
      return 0
    }

    case 'combo': {
      const m = prepareCombo(d, need(sub, 'projectId'), rest, new Date(d.store.now()).toISOString().replace(/[-:T.]/g, '').slice(0, 17))
      print(`combo ${m.id} on ${m.branch} in ${m.worktreePath}\n${comboSummary(m)}`)
      if (!flags['no-agent']) print(`test agent started in Orca terminal ${launchComboAgent(d, m)}`)
      else print(`manifest: ${manifestPath(m)}`)
      return 0
    }

    case 'combo-report': {
      const m = readJson(need(sub, 'manifest.json')) as ComboManifest
      const r = readJson(need(rest[0], 'report.json')) as ComboReport
      if (typeof r.passed !== 'number' || typeof r.failed !== 'number' || typeof r.summary !== 'string') throw new Error('report needs passed, failed, summary, details')
      print(`posted combo results to ${postComboReport(d, m, { ...r, details: String(r.details ?? '') }).join(', ')}`)
      return r.failed === 0 ? 0 : 2
    }

    case 'web': {
      if (sub === 'start') {
        const term = startWebPane(d)
        print(`Action Center running in Orca terminal ${term}\n${actionCenterLink(d)}`)
        return 0
      }
      throw new Error(`unknown: sf web ${sub ?? ''}`)
    }

    case 'link': {
      // sf link [project] [--stage <n>] [--ticket <ID>]; with no project, one link per project
      if (!sub) {
        print(actionCenterLink(d))
        for (const p of d.store.listProjects()) print(`${p.name}: ${actionCenterLink(d, p.id)}`)
        return 0
      }
      const stage = typeof flags.stage === 'string' ? Number(flags.stage) : undefined
      print(actionCenterLink(d, sub, { stage, ticket: typeof flags.ticket === 'string' ? flags.ticket : undefined }))
      return 0
    }

    case 'serve': {
      const port = typeof flags.port === 'string' ? Number(flags.port) : d.cfg.server.port
      hooks.listen(d, port)
      return 0
    }

    default:
      io.err(`unknown command: ${cmd}\n\n${USAGE}`)
      return 64
  }
}

/** Symlink each skill into skillsDir (replacing only our own links) and write an `sf` wrapper. */
export function install(factoryRoot: string, skillsDir: string, binDir: string): string[] {
  const done: string[] = []
  mkdirSync(skillsDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  for (const name of readdirSync(join(factoryRoot, 'skills'))) {
    const target = join(skillsDir, name)
    if (existsSync(target) || isLink(target)) {
      if (!isLink(target)) throw new Error(`${target} exists and is not a Software Factory link; remove it first`)
      unlinkSync(target)
    }
    symlinkSync(join(factoryRoot, 'skills', name), target)
    done.push(`skill ${name} → ${target}`)
  }
  const wrapper = join(binDir, 'sf')
  // Absolute node, and Orca's CLI dir on PATH, so sf works from plugin workers and automations too.
  writeFileSync(
    wrapper,
    `#!/bin/sh\nPATH="${ORCA_BIN_DIRS}:$PATH"\nexport PATH\nexec ${JSON.stringify(process.execPath)} --no-warnings=ExperimentalWarning ${JSON.stringify(join(factoryRoot, 'bin', 'sf.ts'))} "$@"\n`
  )
  chmodSync(wrapper, 0o755)
  done.push(`sf → ${wrapper}`)
  return done
}

const ORCA_BIN_DIRS = '/Applications/Orca.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin'

const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink()
  } catch {
    return false
  }
}

