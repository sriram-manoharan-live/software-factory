# Software Factory

A Linear-driven software factory for [Orca](https://orca.build). Start a project in Linear and the
factory creates its GitHub repo and Orca project, plans it into a dependency tree of Linear tickets,
and runs each ticket in its own Orca workspace through a staged agent pipeline. You watch and steer
it from an Action Center web app and an Orca sidebar plugin.

```
Linear project "started"
  └─ sf watch (Orca automation, every 10 min, precheck-gated)
       ├─ private GitHub repo + scaffold + push          (gh)
       ├─ Orca project in the left pane                   (orca repo add)
       └─ planning agent: /sf-plan-project                (opus + advisor)
             └─ sf plan apply → Linear tickets + blocked-by relations

Ticket start (Action Center ▶ / plugin / sf start)
  └─ Orca workspace on branch sf/<id>-<slug>, sidebar "🟡 SRI-12 Title · Stage"
       ├─ pane 1: sf agent <ID>     Claude Code, relaunched per model / fresh context
       └─ pane 2: sf conduct <ID>   deterministic conductor, one stage per agent turn

Pipeline: Plan → Implement → Commit & push (draft PR) → Advisor → Simplify → Security review
          → Code review → Sync main → Commit & push → Manual QA (results on Linear) → Merge
```

## Status colors

| Status | Sidebar | Meaning |
| --- | --- | --- |
| ready | ⚪ | dependencies done, not started |
| blocked | ⏸ | waiting on dependencies |
| running | 🟡 | agent working on a stage |
| needs input | 🔴 | agent waiting on you: permission prompt, or ended its turn with a question |
| failed | ❌ | a stage reported failure (`sf stage … fail`) |
| done | ✅ | pipeline finished, PR merged, Linear ticket Done |

Tickets in the same stage of the dependency tree have no dependencies on each other and can run
in parallel (`sf ready <project> --start`, or **Start ready** in the Action Center; capped by
`pipeline.maxParallel`).

## Setup

```bash
npm install                        # dev only: typescript + @types/node
node bin/sf.ts install             # links skills into ~/.claude/skills, puts sf in ~/.local/bin
sf init --workspace <linearWorkspaceId> --team SRI --owner <github-owner>
# Linear API key (only needed to create projects and read project status):
pbpaste > ~/.software-factory/linear.key && chmod 600 ~/.software-factory/linear.key
orca plugin install ./plugin       # Orca asks you to approve its access
sf serve                           # Action Center on http://127.0.0.1:4777
```

Requirements: Node ≥ 23.6 (runs TypeScript directly), Orca with Linear connected, `gh` signed in,
Claude Code.

## Commands

| Command | What it does |
| --- | --- |
| `sf watch [--dry-run\|--check]` | Bootstrap Linear projects newly in *started* status |
| `sf project create <name>` | Create a Linear project (API key) |
| `sf project bootstrap <id>` | Repo + GitHub + Orca project + planning agent |
| `sf plan validate\|apply <plan.json>` | Validate / create the plan's tickets and dependencies |
| `sf graph <project>` | Dependency tree by stage, with status |
| `sf ready <project> [--start]` | Tickets whose dependencies are done |
| `sf start <ID> [--force] [--project <id>]` | Workspace + agent + conductor (adopt a project-less issue with `--project`) |
| `sf act <ID> [prompt]` | Prompt the ticket's agent in its Orca terminal (blank = continue stage) |
| `sf stage <ID> <stage> done\|fail` | Called by the agent to report a stage |
| `sf qa-report <ID> <report.json>` | Post QA results to the Linear ticket |
| `sf close <ID>` | Remove a done ticket's workspace |
| `sf status [<ID>]`, `sf model <stage>` | Inspect |

## Models, context and compaction

`~/.software-factory/config.json` (merged over defaults in `src/config.ts`):

- `models`: model per stage. Defaults: opus for plan, advisor, security and code review; sonnet
  for implement, simplify, sync and QA; haiku for commit/push and merge. `complexModel` replaces
  the implement model when a ticket's estimate ≥ `complexEstimate` or it is labelled `complex`.
- Model switches **relaunch** the agent with `--model … --continue`. The conversation carries
  over, and your saved default model is never changed. (Claude's `/model` would overwrite it.)
- `context.compactBefore` (default advisor, code review): `/compact` with a focused summary.
  `context.clearBefore` (default QA): a fresh session, so QA judges the work with fresh eyes.
  Any stage boundary with more than `context.compactAtTokens` in context compacts first.
- `agent.autoCompactPct` sets `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` for every agent.
- The plugin and Action Center show each ticket's context usage. Past the plugin's
  `compactWarnPct` setting you get a reminder (a notification and a panel callout) with a
  **Compact** button.

## Layout

| Path | |
| --- | --- |
| `src/` | Deterministic core: adapters (`linear`, `orca`, `github`, `exec`), `graph`, `pipeline`, `plan`, `state`, `factory` verbs, `conductor`, `agent` loop, `server`, `cli` |
| `web/` | Action Center UI (vanilla JS, renders untrusted ticket text with `textContent` only) |
| `skills/` | `sf-plan-project`, `sf-stage`, `sf-manual-qa`, `sf-watch` |
| `plugin/` | Orca plugin: sidebar panel, worker, status bar item, notifications |
| `docs/factory-plan.json` | This project's own plan, for `sf plan apply` |
| `test/` | Node test suite over an in-memory fake of the orca/gh/git CLIs |

## Testing

```bash
npm test               # 100% line, branch and function coverage enforced
npm run typecheck
orca plugin test ./plugin --json
```

## Design notes

- **Agents think, scripts act.** Agents plan and write code. Every mutation of Linear, GitHub,
  Orca or factory state goes through a deterministic `sf` verb with tests.
- State lives in `~/.software-factory/state/{projects,tickets}/*.json`, with atomic writes under
  per-file locks, shared by the conductor, the agent, the Action Center and the plugin.
- Red/green comes from Orca's own agent state (`worktree ps` `programStatus` for permission
  prompts) combined with the factory's stage record. A turn that ends without `sf stage … done`
  is treated as a question.
- The Action Center binds to 127.0.0.1 and refuses cross-origin or non-JSON mutations.
- Ticket and comment text from Linear is untrusted input to every agent and to the UI.
