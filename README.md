# Software Factory

A GitHub Issues-driven software factory for [Orca](https://orca.build). Start a project in the tickets repo and the
factory creates its GitHub repo and Orca project, plans it into a dependency tree of GitHub issues,
and runs each ticket in its own Orca workspace through a staged agent pipeline. You watch and steer
it from an Action Center web app and an Orca sidebar plugin.

```
Project "started" (issue labelled sf:started)
  └─ sf watch (Orca automation, every 10 min, precheck-gated)
       ├─ private GitHub repo + scaffold + push          (gh)
       ├─ Orca project in the left pane                   (orca repo add)
       └─ planning agent: /sf-plan-project                (opus + advisor)
             └─ sf plan apply → GitHub issues + blocked-by dependencies

Ticket start (Action Center ▶ / plugin / sf start)
  └─ Orca workspace on branch sf/<id>-<slug>, sidebar "🟡 SRI-12 Title · Stage"
       ├─ pane 1: sf agent <ID>     Claude Code, relaunched per model / fresh context
       └─ pane 2: sf conduct <ID>   deterministic conductor, one stage per agent turn

Pipeline: Plan → Implement → Commit & push (draft PR) → Advisor → Simplify → Security review
          → Code review → Adversarial review (Codex / other model) → PR comments (Copilot, resolve all)
          → Sync main → Commit & push → Manual QA (results on the issue) → Merge

Supervisor (sf supervise, its own Orca pane): agent cap, usage throttle, auto-start, auto-repair
Combo testing (sf combo): several features merged onto main in one workspace, tested together
```

## Agent providers and failover

Tickets run on **Claude Code** by default, then **Cursor** and **Codex** in a cycle
(`providers.order`, default `claude → cursor → codex`).

- A provider must also be **signed in**. Codex is checked with `codex login status`, using Orca's
  managed sign-in (`CODEX_HOME`), which agents also launch with. If a ticket's provider becomes
  signed out or uninstalled, the supervisor moves the ticket to the next provider mid-stage.
- `providers.codex.approvals`: with `ask` (the default), Codex asks before running commands, and
  each request waits in the decision panel. With `bypass`, it runs with
  `--dangerously-bypass-approvals-and-sandbox`: fully automatic, but nothing vets its commands.
- **When a ticket starts**, the conductor gives it the provider the last ticket got, as long as it
  is **installed**, under `providers.switchAtPct` (95%) of its usage limits as Orca reports them, and **not rate-limited**.
  The ticket keeps that provider through all its stages: crossing the limit mid-ticket changes
  which provider the *next* ticket gets. The cycle goes `claude → cursor → codex → claude`,
  skipping unusable ones, and does not jump back just because an earlier provider reset.
- Mid-ticket limits are read from Claude's transcript and Codex's session log (with the reset time Codex reports).
- If a running ticket **hits** a rate limit that resets within `providers.switchOnLimitMs`
  (30 min), it waits and then carries on with the same agent. A longer wait moves it mid-stage to
  the next usable provider that has room (`maxPerProvider`); with none, it waits. New tickets start
  on the next usable provider; everything pauses only when no provider can take them.
- A ticket is handed to another provider mid-pipeline when its own is signed out, uninstalled or
  limited for longer than `switchOnLimitMs`: a fresh session starts with a hand-off prompt (the ticket's plan, the branch's
  commits, `sf history`). Non-Claude agents read `skills/sf-stage/SKILL.md` directly and do the
  `/simplify`, `/security-review` and `/code-review` work themselves.
- **Where you see the agent:** the left-pane name (`· codex` when it isn't Claude), each Action
  Center card, the drawer (the agent pill, plus which agent ran each stage), the supervisor's agent
  table and failover-order row (usage and why a provider is unavailable), ticket history (`switch`
  entries), and the plugin card and list.
- `providers.codex.command` `auto` uses the Codex CLI that Orca manages. Cursor needs the
  `cursor-agent` CLI installed. Set `providers.<id>.model` to choose a model (empty = the provider's
  default).

## Handing a ticket to another agent

`sf handoff <ID> claude|codex|cursor` (or **Hand off to …** in the Action Center drawer and the
plugin card) moves a running ticket to another agent, mid-stage if need be. The factory does the
same when an agent is signed out or uninstalled. The workspace and its uncommitted changes stay,
and the new agent starts a fresh session from a handoff note: workspace, stage, plan, commits,
uncommitted files and recent history. The note lives in `~/.software-factory/state/handoff/`,
outside the repo, and is refreshed at every stage. To take over by hand in your own agent session,
run `sf handoff <ID>` and give that agent the file it prints.

## Project page

Each project page in the Action Center shows the dependency tree, the supervisor with the agent
cycle for new tickets, and the project's documents (scope, README, architecture, working rules) as
they are on the base branch. In the Orca plugin each project has its dependency tree and a
**Tree & docs in Orca** link, which opens that page in an Orca browser tab.

## Links

The Action Center runs at **http://127.0.0.1:4777/**. Start it in its own Orca pane, which keeps
running after any terminal session ends:

```bash
sf web start
sf link                         # one link per project
sf link <project> --stage 2     # a dependency-stage lane, highlighted and scrolled into view
sf link <project> --ticket SRI-12   # a ticket, with its drawer open
```

Click a lane title (`STAGE n … 🔗`) or "🔗 Copy link to this ticket" in the drawer to copy a link.
The plugin has **Project panel** and **Stage n lane** links on each project, and **Open in Action
Center** on each ticket.

## Project summary ticket and test recordings

Every project gets a **summary issue** ("<Project>: project summary & test recordings")
the first time it is planned. It is never worked: the factory leaves it out of the dependency tree.

- Each plan and replan (`sf plan apply`) is posted there with its stage tree.
- When a project run finishes, its report is posted there: the run log, then each ticket's stages,
  agents, durations, decisions and PR.
- `sf project record <id> [files…]` uploads test assets (screenshots, logs) to the project repo's
  `sf-recordings` branch, so they never touch `main`, and posts the run report with a link to
  each asset.
- `sf project summary <id>` prints the ticket; `sf project report <id> [--run n]` prints a report.

## Project runs and decisions

- **Start project** sets the project's run to *running*. The supervisor then starts every ticket
  whose **own dependencies are done**, longest chain of dependents first, under the agent cap.
  When all tickets are done the run finishes (*done*, logged). Projects that aren't running are never auto-started.
- Once a run is **done**, **Replan** becomes the main action and **Start project** becomes
  **Redo project**. Redo starts a new run without resetting any ticket, so it only does work when
  a replan has added tickets.
- When a ticket finishes, its conductor closes the agent pane. If all of the workspace's work is on
  GitHub (no uncommitted changes, and HEAD is the PR head or already on the base branch), the
  workspace is removed and the ticket becomes *closed*. Otherwise the workspace is kept, the
  ticket's history says why, and `sf close <ID>` removes it by hand. Turn this off with
  `pipeline.autoClose: false`.
- **Pause** stops new tickets, and running tickets stop at their next stage boundary. **Resume**
  continues from the current stage.
- **Replan** pauses the run and opens `/sf-plan-project <id> replan`. It can add tickets, make them
  depend on existing ones, and cancel unfinished ones (`"cancel"`, with `"replaces"` to move
  dependents to a replacement). A cancelled in-progress ticket is archived (workspace and branch
  kept, agent stopped, PR closed) and its replacement starts fresh. Done work is never touched. The
  planner resumes the run when it's finished. `sf project add <id> <ID...>` adds hand-made tickets.
- **Parallel agents:** every ticket whose dependencies are done can run, up to `supervisor.maxAgents`.
  One agent takes up to `providers.maxPerProvider` (4) of them; the rest start on the next usable
  agent, so Claude and Codex work at the same time.
- **No questions by default:** when an agent stops to ask, the factory tells it to take its own
  recommendation; permission prompts are approved, except destructive ones, real application
  submissions and account creation, which are declined. A stage that still fails after its retries
  moves to an agent that has not tried it. To be asked instead, run `sf interact <project>` (or
  `sf supervisor interact <project>`), or use **Interact** on the project page or plugin;
  `sf interact <project> off` goes back.
- **Design questions (ask level):** three settings, `none` (default: agents decide every design
  choice), `major` (agents stop and ask about major design decisions) and `all` (major and minor).
  Set it per project with `sf ask-level <project> none|major|all`, in the Action Center header, or
  factory-wide with `pipeline.askLevel` in `config.json`. An agent raises a decision with
  `sf ask <ID> --level major|minor --title … --options "A::why|B::why" --recommend n`; when the
  level does not cover it, `sf ask` tells the agent to take its recommendation, otherwise the ticket
  waits in **Needs you**, a panel with the question, its options (recommended one marked) and a note
  box. Answer in the panel, or with `sf answer <ID> <n> [--note …]`; the agent is prompted with your
  decision and records it in the PR.
- **Decisions:** when an agent needs you, the conductor captures what it's asking: the permission
  prompt (command plus numbered options), a choice, or its question. The Action Center lists them
  under *Decisions needed* and the plugin shows them on the ticket card. Option buttons press that
  key in the agent's terminal; a typed answer is submitted as text.
- **History:** every stage start, done or fail (with model and note), retry, needs-input and
  answer is recorded per ticket run (`sf history <ID>`, drawer, plugin), along with a log per
  project run.

## Supervisor

`sf supervisor start` opens it in an Orca pane, and `sf supervisor status` shows its state. The
Action Center shows it on every project page, where you can change the agent cap live.

- **Agent cap:** `supervisor.maxAgents` (default 3, editable live). Ready tickets are started
  automatically, one per tick and `minStartGapMs` apart, so agents don't all hit the API at once.
- **Home page** (http://127.0.0.1:4777): every project with its issue and GitHub links, dependency tree, run
  controls, and a table of what each ticket is doing, at which stage, on which agent. The Action Center tab is the
  per-project view.
- **Agent configuration** (on the home page, or `sf agents`): which agents and in what order, tickets per agent,
  the switch percentage, models, and `strategy`: `cycle` (one agent until it fills) or `spread` (parallel tickets use
  different agents). A ticket that has not started can be given a specific agent (`sf agents pin <ID> codex`).
- **Where things stand:** every tick it rewrites marker files under `~/.software-factory/state/progress/<project>/`:
  `PROJECT.md` (done, running, ready, waiting, by dependency level) and one `<ticket>.md` each. The project page
  shows `PROJECT.md` as **Where it stands**.
- **Rate limits:** it reads Claude usage from Orca (session and weekly %). At
  `sessionPausePct`/`weeklyPausePct` (95/95) it pauses: running stages finish, but conductors don't
  open new stages and nothing new starts. An agent that hits a 429 pauses everything until the
  stated reset time (or `rateLimitCooldownMs`), and is then told to carry on.
- **Repairs:** restarts a dead agent pane (the conversation continues), re-runs a stalled, exited
  or closed conductor, and retries a failed stage with its failure note (`maxRetries`, default 2)
  before handing it to a person. Only one conductor can run per ticket.
- **Memory guard (macOS):** every tick reads memory pressure, free memory and swap (`supervisor.memory`).
  Tests left running by an earlier stage are stopped, and so are the tests and servers of a finished
  ticket. When memory is *high*, nothing new starts. When it is *critical*, the ticket whose tests use the
  most memory is parked: its tests are stopped, its agent is told to wait, and the other tickets carry on.
  Parked tickets resume one at a time, oldest first, when memory is back to normal (or after
  `maxDeferMs` unless it is still critical). At least one ticket always keeps working. Agents, shells and
  anything outside the tickets' workspaces are never touched. `sf supervisor status` shows memory and
  parked tickets.

## Review gates

- **Adversarial review:** `sf adversary <ID>` has a different model than the author review the
  diff. That's Codex when signed in, otherwise the first of `review.adversaryModels` that isn't
  the implementing model. Findings go to `.sf/review/<ID>.md` and a PR comment, and the agent
  fixes them or replies on the PR.
- **PR comments:** `sf pr-copilot <ID>` requests Copilot's review and waits for it.
  `sf pr-threads <ID>` lists unresolved threads, and `sf pr-resolve <ID> <thread> --reply …`
  answers and resolves one. `pr_comments` and `merge` can't be reported done while any thread is
  open.

## Combo testing

`sf combo <project> [IDs…]` creates a `combo-<id>` Orca workspace on latest `origin/main` and merges
each open feature PR into it. It records conflicts and each feature's diff and changed tests in
`.sf/combo/<id>.json`, then starts `/sf-combo-test`. That agent runs the full suite, each feature's
tests, and their interactions, then `sf combo-report` posts the result to every ticket involved.

## Self-healing

Every project run logs to `~/.software-factory/logs/<projectId>/run.log`: run events, supervisor
events (retries, restarts, rate limits, errors) and every stage done or failed. A project can add
its own logs in `.sf/heal.json` (`{"logs": ["~/.my-app/logs"]}`, e.g. Job Applier's step log).

- **Plan healing** (Action Center, plugin, `sf heal plan <id>`; skill `sf-heal`): an agent reads the
  logs, groups failures by root cause and creates fix tickets that depend on the last existing
  stage, so they form a final stage after the current tickets. Works on every project.
- **Work on healing fixes** (`sf heal fix <id>`): runs those tickets as a new run, then purges the
  analysed logs so the next analysis only sees new activity.

## Final QA

When every ticket of a project run is done, the factory opens **`/sf-project-qa`** in the project's
repo (turn it off with `pipeline.finalQa: false`). That agent tests the finished product end to
end as a user would: every flow in the scope and every observable acceptance criterion, plus edge
cases. It uses **dummy data only**, a throwaway Ethereal inbox for email verification codes (with
a local mock site that sends them), and never submits, signs up or sends anything on a real
third-party site. It records screenshots and video of every browser flow, then
`sf project qa-report <id> report.json <files…>` uploads them to the `sf-recordings` branch,
posts a PASS/FAIL scenario table with evidence links to the project's summary ticket, and
attaches the videos. Failures become follow-up tickets.

The Action Center (project header) and the Orca plugin (Projects) show *final QA running / passed
/ failed* with counts, and offer **Test entire project** (again) for a finished project; the CLI is
`sf project qa <id>`.

> 📐 **Architecture, tech stack and flow diagrams:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

## Skills

The factory ships seven Claude Code skills (in `skills/`). `sf install` links them into
`~/.claude/skills`. Agents run them; every change to GitHub Issues, GitHub, Orca or factory state goes
through a deterministic `sf` command, never through the agent improvising.

### Skills in the order a project uses them

```
Project started
  └─ /sf-watch ──► bootstrap (repo, Orca project, summary ticket)
        └─ /sf-project-scope ──► researched scope on the summary ticket
              └─ /sf-plan-project ──► tickets + dependencies in GitHub Issues
                    └─ per ticket, per stage: /sf-stage  (QA stage: /sf-manual-qa)
                          └─ on demand, several features together: /sf-combo-test
                    └─ every ticket done: /sf-project-qa (whole project, screenshots + video)
```

| # | Skill name | Started by | Model / effort | What it does | Output | `sf` commands it uses |
|---|---|---|---|---|---|---|
| 1 | **`sf-watch`** | Orca automation every 10 min (only when `sf watch --check` finds a new project) | default | Picks up projects newly in *started* (labelled `sf:started`) and bootstraps them: private GitHub repo, Orca project in the left pane, then scoping | repo + Orca project | `sf watch` |
| 2 | **`sf-project-scope`** | Bootstrap, or `sf project scope <id>` | **most capable model (Opus 5.5) at high effort** (`scoping.model`, `scoping.effort`) | Reads the author's project description and researches it with the **deep-research** skill (web search fallback): prior art, users, technical options with trade-offs, security and compliance, pitfalls. Writes a detailed scope: summary, users and jobs, goals and non-goals, numbered testable requirements (R1…), technical approach, data and interfaces, risks, milestones with acceptance criteria, and **references** cited inline | `.sf/scope.md` in the repo, posted to the project's **summary issue**; then opens the planner | `sf project scope-post`, `sf project plan` |
| 3 | **`sf-plan-project`** | `sf-project-scope` (or bootstrap with scoping off, or `sf project plan`); `… replan <goal>` from **Replan** | Opus | Plans from the scope: milestones become tickets in order, every requirement R# is covered (cited in the tickets), true dependencies only, small tickets; the advisor reviews the plan. **Replan mode** adds tickets, depends on existing ones, cancels not-started ones, then resumes or starts the run | GitHub issues + blocked-by dependencies; plan posted to the summary ticket | `sf plan validate`, `sf plan apply`, `sf graph`, `sf project resume/start` |
| 4 | **`sf-stage`** | The ticket's conductor, once per stage | per stage (`models`), with provider failover | Runs exactly one pipeline stage of one ticket (table below), reports it with `sf stage`, ends its turn. Commit & push opens the PR; Merge is done by the factory | code, commits, PR | `sf stage`, `sf pr open`, `sf adversary`, `sf pr-copilot`, `sf pr-threads`, `sf pr-resolve` |
| 5 | **`sf-manual-qa`** | `sf-stage <ID> qa` | Sonnet, fresh session | Turns acceptance criteria and edge cases into test cases, actually runs every one (CLI, server, browser), records actual output | PASS/FAIL table on the ticket's the tracker issue | `sf qa-report` |
| 6 | **`sf-combo-test`** | `sf combo <project> [IDs]` | QA model | Tests several features together on latest main: full suite, each feature's tests, their interactions; reports conflicts per feature | summary comment on every ticket in the combination | `sf combo-report` |
| 7 | **`sf-project-qa`** | The run finishing (every ticket done), **Test entire project**, or `sf project qa <id>` | QA model | Manually tests the whole finished project with dummy data: every scenario, a throwaway inbox for codes, no real submissions; records screenshots and video | PASS/FAIL scenario table with evidence on the summary ticket; follow-up tickets for failures | `sf project qa-report` |

Claude Code built-ins the stages use: `/simplify`, `/security-review`, `/code-review`, `/compact`,
and the advisor (or an Opus subagent when no advisor tool is available).

**Where the details land:** the project's **summary issue** collects the scope (with
references), every plan and replan, every run report, and links to the test recordings. The
supervisor and planner work from it, so a new run, a replan or a person picking the project up
starts from the same record.

### What each stage does

| # | Stage | Model (default) | Done when | Context before it |
|---|---|---|---|---|
| 1 | **Plan** | opus | `.sf/tickets/<ID>.md` written | fresh session |
| 2 | **Implement** | sonnet (opus if estimate ≥ 5 or label `complex`) | acceptance criteria met with tests, suite green | |
| 3 | **Commit & push** | haiku | branch pushed, draft PR opened (`--pr` recorded, commented on the issue) | |
| 4 | **Advisor** | opus | advice applied or declined with reasons | `/compact` |
| 5 | **Simplify** | sonnet | `/simplify` fixes applied, tests green | |
| 6 | **Security review** | opus | `/security-review` findings fixed | |
| 7 | **Code review** | opus | `/code-review` findings fixed | `/compact` |
| 8 | **Adversarial review** | sonnet (fixer); reviewer is Codex or a non-author Claude | findings fixed or answered on the PR | |
| 9 | **PR comments** | sonnet | Copilot reviewed; **every** thread fixed, replied to and resolved (gated) | |
| 10 | **Sync main** | sonnet | `origin/main` merged, conflicts resolved, suite green | |
| 11 | **Commit & push** | haiku | branch pushed | |
| 12 | **Manual QA** | sonnet | `/sf-manual-qa` all cases pass, results on the issue | fresh session |
| 13 | **Merge** | haiku | no open threads (gated), PR squash-merged, completion comment, issue closed | |

Models and context policy are set in `~/.software-factory/config.json` (`models`, `complexModel`,
`context.*`).

## Ticket actions

Every action on a ticket, and where you can trigger it. "Auto" means the factory does it without
being asked.

| Action | CLI | Action Center | Orca plugin | Auto |
|---|---|---|---|---|
| Start a ticket (workspace + agent + conductor) | `sf start <ID>` | ▶ on the card / drawer | **Start ticket** | Supervisor, when a slot is free |
| **Start a project run** (stage by stage, next stage when the current one finishes) | `sf project start <id>` | **▶ Start project** (**▶ Redo project** once done) | **Start project** (**Redo project** once done) | |
| Pause / resume a project run | `sf project pause\|resume <id>` | **⏸ Pause** / **▶ Resume** | **Pause** / **Resume** | |
| Replan the remaining work | `sf project replan <id>` | **↻ Replan** | **Replan** | |
| Project run state and log | `sf project run <id>` | run badge, current stage ▶, *Project runs* | project row | |
| Answer an agent's question / permission prompt | `sf answer <ID> <option\|text>` | *Decisions needed* panel, drawer | decision panel | |
| Ticket history (every stage run, retry, question, answer) | `sf history <ID>` | drawer → History | **History** | Recorded automatically |
| Filter tickets by status | `sf status` | | click a status chip | |
| Start every ready ticket | `sf ready <project> --start` | **▶ Start ready** | | Supervisor, for running projects |
| Prompt the agent in its Orca terminal | `sf act <ID> "<prompt>"` | ⚡ on the card / **Send to agent** | **Send prompt** | |
| Continue / re-run the current stage | `sf act <ID>` | ⚡ with empty prompt | **Continue stage** | Supervisor after a rate limit lifts |
| Compact the agent's context | `sf act <ID> /compact` | **Compact** | **Compact** | Before Advisor, Code review, or over the token threshold |
| Fresh context | | | | Before QA (relaunch without `--continue`) |
| Switch model | `sf model <stage>` shows it | drawer lists per-stage models | stage list shows models | Every stage boundary (relaunch with `--model`) |
| Report a stage done / failed | `sf stage <ID> <stage> done\|fail` | | | The agent, at the end of each stage |
| Retry a failed stage | `sf act <ID>` | ⚡ | **Continue stage** | Supervisor, up to `maxRetries` |
| Restart a dead agent or conductor | `sf start <ID> --force` | | | Supervisor |
| Adversarial review | `sf adversary <ID>` | | | Adversarial review stage |
| Copilot review / list / resolve PR comments | `sf pr-copilot`, `sf pr-threads`, `sf pr-resolve` | | | PR comments stage |
| Post manual QA results to the issue | `sf qa-report <ID> <report.json>` | | | QA stage |
| Combined test of several features | `sf combo <project> [IDs]`, `sf combo-report` | | | |
| See status | `sf status [<ID>]`, `sf graph <project>` | dependency tree, drawer | panel, status bar | Sidebar name 🟡/🔴/✅ + board column |
| Close a done ticket's workspace (automatic when all its work is on GitHub) | `sf close <ID>` | ✕ on the card | **Close workspace** | |
| Supervisor: start, status, max agents, auto-start | `sf supervisor start\|status\|set` | supervisor panel | | |
| See which agent runs a ticket | `sf status`, `sf history <ID>` | card, drawer pill, supervisor table | card, list | Left-pane name shows `· codex` / `· cursor` |
| Fail over to another agent provider | config `providers.order` | failover-order row | | Conductor when a ticket starts; supervisor when a provider is signed out |
| Link to a project, lane or ticket | `sf link …`, `sf web start` | lane 🔗, ticket 🔗 | Project panel / Stage lane / Open in Action Center | |

## Status colors

| Status | Sidebar | Meaning |
| --- | --- | --- |
| ready | ⚪ | dependencies done, not started |
| blocked | ⏸ | waiting on dependencies |
| running | 🟡 | agent working on a stage |
| needs input | 🔴 | agent waiting on you: permission prompt, or ended its turn with a question |
| failed | ❌ | a stage reported failure (`sf stage … fail`) |
| done | ✅ | pipeline finished, PR merged, issue closed |

Tickets in the same stage of the dependency tree have no dependencies on each other and can run
in parallel (`sf ready <project> --start`, or **Start ready** in the Action Center; capped by
`pipeline.maxParallel`).

## Tickets: GitHub Issues

All tickets of all projects live in one private repo (`tracker.repo`, default `<owner>/sf-tickets`):
a project is an issue labelled `type:project` (add `sf:started` to start it), each ticket is a
sub-issue of its project (or of a feature issue under it) titled `[SRI-12] Title`, blocked-by uses
GitHub issue dependencies, and state is open/closed plus `sf:running` / `sf:review`. A GitHub
Projects board with lanes Blocked, Ready, Running, Needs you and Done shows them at a glance.
Agents read tickets with `sf issue <ID>` and create them with `sf issue create`. Linear still works
(`tracker.kind: "linear"`).

## Setup

```bash
npm install                        # dev only: typescript + @types/node
node bin/sf.ts install             # links skills into ~/.claude/skills, puts sf in ~/.local/bin
gh auth refresh -h github.com -s project,read:project   # once: lets the factory keep the board in step
gh repo create <github-owner>/sf-tickets --private         # one repo holds every project's issues
sf init --owner <github-owner>     # tickets live in GitHub Issues (default repo <owner>/sf-tickets)
# Coming from Linear? Copy everything over (nothing is deleted in Linear):
#   sf tracker migrate --dry-run && sf tracker migrate
# Still want Linear? sf init --workspace <id> --team SRI --owner <github-owner>
orca plugin install ./plugin       # Orca asks you to approve its access
sf serve                           # Action Center on http://127.0.0.1:4777
```

Requirements: Node ≥ 23.6 (runs TypeScript directly), `gh` signed in (with the `project` scope for the board),
Claude Code.

## Commands

| Command | What it does |
| --- | --- |
| `sf watch [--dry-run\|--check]` | Bootstrap projects newly in *started* status |
| `sf project create <name>` | Create a project (an issue in the tickets repo) |
| `sf project bootstrap <id>` | Repo + GitHub + Orca project + planning agent |
| `sf plan validate\|apply <plan.json>` | Validate / create the plan's tickets and dependencies |
| `sf graph <project>` | Dependency tree by stage, with status |
| `sf ready <project> [--start]` | Tickets whose dependencies are done |
| `sf start <ID> [--force] [--project <id>]` | Workspace + agent + conductor (adopt a project-less issue with `--project`) |
| `sf act <ID> [prompt]` | Prompt the ticket's agent in its Orca terminal (blank = continue stage) |
| `sf stage <ID> <stage> done\|fail` | Called by the agent to report a stage |
| `sf qa-report <ID> <report.json>` | Post QA results to the issue |
| `sf close <ID>` | Remove a done ticket's workspace |
| `sf status [<ID>]`, `sf model <stage>` | Inspect |
| `sf supervise`, `sf supervisor start\|status\|set` | Supervisor loop, pane, status, `--max-agents` / `--auto-start` |
| `sf adversary`, `sf pr-copilot`, `sf pr-threads`, `sf pr-resolve` | Review gates |
| `sf combo`, `sf combo-report` | Combined testing of several features |

### Everyday commands (copy and paste)

```bash
# Projects
sf projects                                  # list factory projects
sf project create "<name>" --description "<max 255 chars>"   # project (an issue in the tickets repo)
sf project start|pause|resume <id>           # run a project stage by stage; pause / continue it
sf project run <id>                          # run state and log (stage, pauses, QA)
sf project replan <id> --goal "<text>"       # pause and revise the remaining plan
sf graph <id>                                # dependency tree by stage
sf ready <id> [--start]                      # tickets whose dependencies are done
sf project add <id> <ID...>                  # add existing tickets to a project's tree

# Agents: which agent runs tickets, in what order, and how many each
sf agents                                    # show the current setting
sf agents --order claude                     # Claude only
sf agents --order claude,codex               # Claude first, Codex when Claude is limited or full
sf agents --order cursor,codex,claude --per-agent 4 --switch-at 95   # order, tickets per agent, usage % to switch
sf agents --strategy cycle|spread            # cycle through agents, or spread tickets across them
sf agents pin <ID> claude|codex|cursor|auto  # choose the agent for one ticket
sf handoff <ID> codex                        # move a running ticket to another agent

# Supervisor
sf supervisor status                         # agents in use, usage, recent events
sf supervisor set --max-agents 8 --auto-start on

# Final QA of a finished project (also the "Test entire project" button in the Action Center and plugin)
sf project qa <id>                           # open the QA agent: tests everything with dummy data, files bug tickets, loops
sf config                                    # effective config (pipeline.finalQa, pipeline.finalQaMaxRounds, ...)

# Self-healing (logs -> fix tickets), also the "Plan healing" and "Work on healing fixes" buttons
sf heal plan <id>                            # agent reads the project's logs, creates fix tickets as a final stage
sf heal fix <id>                             # run the fix tickets, then purge the analysed logs
sf heal logs <id>                            # print the log files (<home>/logs/<id>/run.log)
sf heal purge <id>                           # delete the logs without fixing

# One ticket
sf status [<ID>]    sf history <ID>    sf act <ID> "<prompt>"    sf answer <ID> <option|text>
```

## Models, context and compaction

`~/.software-factory/config.json` (merged over defaults in `src/config.ts`):

- `prompts`: the prompt of every stage, with its default shown (`sf config`, or `sf prompts [stage]`,
  which marks changed ones). Change `prompts.<stage>` in `config.json` and your text is added to
  that stage's prompt, with the instruction to follow it over the defaults where they differ. The
  full guidance stays in `skills/sf-stage/SKILL.md`.
- `models`: model per stage. Defaults: opus for plan, advisor, security and code review; sonnet
  for implement, simplify, sync and QA; haiku for commit/push and merge. `complexModel` replaces
  the implement model when a ticket's estimate ≥ `complexEstimate` or it is labelled `complex`.
- Agents run in Claude's `auto` permission mode: routine actions are approved by its safety check,
  risky ones still ask (🔴). Set `agent.permissionMode` to `acceptEdits` to be asked more.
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
| `src/` | Deterministic core: adapters (`github-issues`, `linear`, `orca`, `github`, `exec`), `graph`, `pipeline`, `plan`, `state`, `factory` verbs, `conductor`, `agent` loop, `server`, `cli` |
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

- **Agents think, scripts act.** Agents plan and write code. Every mutation of GitHub Issues, GitHub,
  Orca or factory state goes through a deterministic `sf` verb with tests.
- State lives in `~/.software-factory/state/{projects,tickets}/*.json`, with atomic writes under
  per-file locks, shared by the conductor, the agent, the Action Center and the plugin.
- Red/green comes from Orca's own agent state (`worktree ps` `programStatus` for permission
  prompts) combined with the factory's stage record. A turn that ends without `sf stage … done`
  is treated as a question.
- The Action Center binds to 127.0.0.1 and refuses cross-origin or non-JSON mutations.
- Ticket and comment text from GitHub Issues is untrusted input to every agent and to the UI.
