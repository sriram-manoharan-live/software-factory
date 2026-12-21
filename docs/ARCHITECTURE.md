# Software Factory: Architecture

How a Linear project becomes merged, reviewed and tested code, and which pieces do what.
Diagrams are Mermaid (GitHub renders them inline).

- [1. System overview](#1-system-overview)
- [2. Tech stack](#2-tech-stack)
- [3. Project lifecycle](#3-project-lifecycle)
- [4. Ticket pipeline](#4-ticket-pipeline)
- [5. One stage, end to end](#5-one-stage-end-to-end)
- [6. Ticket status and colors](#6-ticket-status-and-colors)
- [7. Supervisor](#7-supervisor)
- [8. Review gates](#8-review-gates)
- [9. Combo testing](#9-combo-testing)
- [10. Code layout](#10-code-layout)
- [11. State and data](#11-state-and-data)
- [12. Security model](#12-security-model)

---

## 1. System overview

```mermaid
flowchart LR
  subgraph External["External services"]
    LIN[(Linear<br/>projects · issues · relations · comments)]
    GH[(GitHub<br/>repos · PRs · reviews · Copilot)]
    ANT[[Anthropic API<br/>Claude Opus / Sonnet / Haiku / Fable]]
    OAI[[OpenAI API<br/>Codex]]
  end

  subgraph Orca["Orca desktop app (workspace host)"]
    AUTO[Automation<br/>every 10 min + precheck]
    SB[Left pane<br/>one workspace per ticket<br/>🟡 🔴 ✅ names + board column]
    subgraph WS["Ticket workspace (git worktree, branch sf/&lt;id&gt;-&lt;slug&gt;)"]
      AG["Pane 1: sf agent &lt;ID&gt;<br/>Claude Code CLI"]
      CO["Pane 2: sf conduct &lt;ID&gt;<br/>conductor"]
    end
    SUP["Supervisor pane<br/>sf supervise"]
    PLG["Plugin: Software Factory<br/>panel · status bar · notifications"]
    CLI["orca CLI<br/>worktree · terminal · agent · linear · account"]
  end

  subgraph Factory["Software Factory (this repo, Node 23 + TypeScript)"]
    SF["sf CLI<br/>deterministic verbs"]
    ST[("~/.software-factory/state<br/>JSON + locks")]
    AC["Action Center<br/>http://127.0.0.1:4777"]
    SK["Claude skills<br/>sf-watch · sf-project-scope · sf-plan-project<br/>sf-stage · sf-manual-qa · sf-combo-test"]
  end

  AUTO -->|/sf-watch| SF
  SF <-->|orca linear| CLI --> LIN
  SF -->|GraphQL, API key| LIN
  SF -->|gh| GH
  SF -->|create worktree, panes, rename| CLI --> SB
  CO -->|/sf-stage prompts, /compact, /exit| AG
  AG -->|uses| SK
  AG -->|sf stage … done| SF
  AG --> ANT
  SF -->|sf adversary| OAI
  SUP --> SF
  SF <--> ST
  AC <--> ST
  PLG <--> ST
  PLG -->|sf act / start / close| SF
  AC -->|start · prompt · close · config| SF
```

**Agents think, scripts act.** Agents plan and write code. Every change to Linear, GitHub, Orca or
factory state goes through a deterministic, tested `sf` command.

---

## 2. Tech stack

```mermaid
flowchart TB
  subgraph Runtime
    N["Node.js ≥ 23.6<br/>runs TypeScript directly (type stripping), no build"]
    TS["TypeScript 5.7 (tsc --noEmit for type checking)"]
    NT["node:test + built-in coverage<br/>100% line / branch / function enforced"]
  end
  subgraph Agents
    CC["Claude Code CLI<br/>interactive agents, --model, --continue, auto permission mode"]
    CX["Codex CLI (OpenAI)<br/>headless read-only adversarial review"]
    CP["GitHub Copilot<br/>PR reviewer"]
  end
  subgraph Integrations
    ORCA["Orca CLI + plugin host API<br/>worktrees, terminals, agent state, usage"]
    LINC["Linear: orca linear + GraphQL API"]
    GHC["GitHub: gh CLI, REST + GraphQL<br/>repos, PRs, review threads"]
    GIT["git worktrees and branches"]
  end
  subgraph UI
    WEB["Action Center: node:http + vanilla JS + inline SVG"]
    PLUG["Orca plugin: TSX components panel + Node worker"]
  end
  N --> TS --> NT
  CC & CX & CP --> ORCA
  WEB & PLUG --> N
```

| Layer | Technology | Where |
|---|---|---|
| Language/runtime | TypeScript on Node 23 (no build, no runtime dependencies) | `bin/`, `src/` |
| Agents | Claude Code (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2), Codex | `src/agent.ts`, `src/review.ts` |
| Workspace host | Orca (worktrees, terminals, automations, plugin API, usage data) | `src/orca.ts`, `plugin/` |
| Planning and tracking | Linear (through `orca linear`, plus GraphQL for projects) | `src/linear.ts` |
| Code hosting and review | GitHub (`gh`), Copilot reviews, PR review threads (GraphQL) | `src/github.ts`, `src/review.ts` |
| Web UI | `node:http` JSON API with a vanilla JS SPA and an SVG dependency graph | `src/server.ts`, `web/` |
| Orca plugin | Components panel (TSX), Node worker, status bar, notifications | `plugin/` |
| Tests | `node:test`, in-memory fake of the orca/gh/git CLIs, Orca's plugin test kit | `test/`, `plugin/src/*.test.ts` |

---

## 3. Project lifecycle

```mermaid
sequenceDiagram
  autonumber
  actor You
  participant L as Linear
  participant A as Orca automation
  participant SF as sf CLI
  participant GH as GitHub
  participant O as Orca
  participant SC as Scope agent (Opus, high effort)
  participant P as Planner agent (Opus)

  You->>L: Create project, set status to "In Progress"
  A->>SF: precheck: sf watch --check (exit 0 = new project)
  A->>SF: /sf-watch → sf watch
  SF->>GH: scaffold, git init, gh repo create --private --push
  SF->>O: orca repo add (project appears in left pane)
  SF->>L: summary ticket "<project>: project summary & test recordings"
  SF->>O: terminal: claude --model opus --effort high "/sf-project-scope <id>"
  SC->>SC: deep-research: prior art, options, constraints, references
  SC->>L: scope (requirements R#, milestones, references) on the summary ticket
  SC->>O: sf project plan → "/sf-plan-project <id>"
  P->>L: read project + scope
  P->>P: draft tickets + dependencies, consult advisor
  P->>SF: sf plan validate / apply .sf/plan.json
  SF->>L: create issues (dependency order) + blocked-by relations
  SF-->>You: dependency tree by stage (sf graph · Action Center)
  Note over SF,O: Supervisor starts ready tickets up to the agent cap
```

---

## 4. Ticket pipeline

Each stage runs on its own model. Switching model restarts the agent with `--continue`, so the
conversation is kept and your saved default model is never touched. The agent provider (Claude
Code, Codex or Cursor) is chosen when the ticket starts, by usage (under 95%), and stays for the
whole ticket.

```mermaid
flowchart LR
  S([sf start / supervisor]) --> plan
  plan["Plan<br/>opus"] --> impl["Implement<br/>sonnet · opus if complex"]
  impl --> cp["Commit & push<br/>haiku · draft PR"]
  cp -->|"/compact"| adv["Advisor<br/>opus"]
  adv --> simp["Simplify<br/>sonnet · /simplify"]
  simp --> sec["Security review<br/>opus · /security-review"]
  sec -->|"/compact"| cr["Code review<br/>opus · /code-review"]
  cr --> ar["Adversarial review<br/>Codex or a different Claude"]
  ar --> pc["PR comments<br/>Copilot · resolve every thread"]
  pc --> sync["Sync main<br/>merge origin/main, fix conflicts"]
  sync --> push["Commit & push<br/>haiku"]
  push -->|"fresh session"| qa["Manual QA<br/>sonnet · /sf-manual-qa → Linear"]
  qa --> merge["Merge<br/>haiku · squash · Linear Done"]
  merge --> done([✅ done · close workspace])

  classDef gate fill:#fde68a,stroke:#b45309,color:#000;
  class pc,merge gate;
```

The highlighted stages are **gated**: `sf stage <ID> pr_comments|merge done` is refused while any
PR review thread is unresolved. Context policy: `/compact` before Advisor and Code review, a fresh
session before QA, `/compact` at any stage boundary over `context.compactAtTokens`, and Claude's
own auto-compact at `agent.autoCompactPct`.

---

## 5. One stage, end to end

```mermaid
sequenceDiagram
  autonumber
  participant C as Conductor (sf conduct)
  participant S as State (ticket JSON)
  participant O as Orca
  participant A as Agent pane (sf agent → claude)
  participant Sup as Supervisor

  C->>S: stage done + turn ended?
  C->>Sup: isPaused? (usage / rate limit)
  alt paused
    C-->>C: hold (log "next stage waiting")
  else next stage needs a different model
    C->>S: launch = {model, resume, seq+1}
    C->>A: /exit
    A->>A: sf agent loop relaunches: claude --model X --continue
    C->>O: wait for agentSeq = seq, TUI idle (accept trust prompt)
  end
  C->>S: stage = next, status running
  C->>A: /sf-stage <ID> <stage> (Enter pressed again if left unsent)
  A->>A: run the stage (skills, tests, git, gh)
  A->>S: sf stage <ID> <stage> done --note … [--pr url]
  A-->>O: turn ends (agent state "done")
  O-->>C: worktree ps: state + programStatus
  C->>O: rename workspace "🟡 ID Title · Stage", board column
```

---

## 6. Ticket status and colors

```mermaid
stateDiagram-v2
  [*] --> blocked: dependencies open
  [*] --> ready: no open dependencies
  blocked --> ready: blockers done
  ready --> running: start
  running --> needs_input: permission prompt (programStatus blocked)<br/>or turn ended without "done" for 20s
  needs_input --> running: you answer / prompt from Action Center
  running --> failed: sf stage … fail
  failed --> running: supervisor retry (≤ maxRetries) or your prompt
  running --> done: last stage done → Linear Done
  done --> closed: all work on GitHub → workspace removed automatically (or sf close)
  closed --> [*]
```

| Status | Left pane | Action Center | Plugin |
|---|---|---|---|
| blocked | ⏸ | grey | grey badge |
| ready | ⚪ | blue | "Start ticket" |
| running | 🟡 | amber, current stage | progress, Continue / Compact |
| needs input | 🔴 | red | red callout + notification |
| failed | ❌ | dark red | notification |
| done / closed | ✅ | green ✓, all stage bars green | "Close workspace" |

These don't count as needs input: a turn that ends while background subagents are still running,
or a short idle blip during a skill hand-off (`pipeline.questionGraceMs`).

---

### Project run states

```mermaid
stateDiagram-v2
  [*] --> idle: planned
  idle --> running: Start project
  running --> paused: Pause / Replan
  paused --> running: Resume
  running --> running: stage N finished, stage N+1 started
  running --> done: every ticket done
  done --> running: Redo project (next run; Replan is the main action once done)
```

## 7. Supervisor

```mermaid
flowchart TB
  T([every supervisor.tickMs]) --> U["Read usage from Orca<br/>session % · weekly %"]
  U --> M["Memory guard: stop leftover tests,<br/>park the heaviest ticket if critical,<br/>resume parked ones when there is room"]
  M --> R{"For each active ticket<br/>(not parked)"}
  R --> D1{"Agent pane alive?"}
  D1 -- no --> F1["sf start --force<br/>(conversation continues)"]
  D1 -- yes --> D2{"Conductor beating<br/>and running?"}
  D2 -- no --> F2["Re-run sf conduct in its pane,<br/>or split a new pane"]
  D2 -- yes --> D3{"Latest turn is a 429?"}
  D3 -- yes, before reset --> F3["Cooldown until reset time"]
  D3 -- after reset --> F4["Prompt agent to resume its stage"]
  D3 -- no --> D4{"Stage failed?"}
  D4 -- "retries left" --> F5["Retry with failure note"]
  D4 -- exhausted --> F6["gave-up event → needs a person"]
  R --> H{"Paused?<br/>usage ≥ 95 % or cooldown"}
  H -- yes --> P["status.paused = true<br/>conductors hold new stages"]
  H -- no --> Q{"Free slot (maxAgents),<br/>memory ok and start gap elapsed?"}
  Q -- yes --> S["Running projects: current stage's ready tickets<br/>start one · advance stage · finish run"]
  P & S & Q --> W[("Write state/supervisor.json<br/>agents · queue · usage · events")]
  W --> AC["Action Center panel"]
```

---

## 8. Review gates

```mermaid
sequenceDiagram
  autonumber
  participant A as Ticket agent
  participant SF as sf
  participant X as Adversary (Codex / other Claude)
  participant GH as GitHub PR
  participant CP as Copilot

  A->>SF: sf adversary <ID>
  SF->>SF: choose a reviewer that isn't the author's model
  SF->>X: read-only review of the diff and ticket
  X-->>SF: findings + VERDICT
  SF->>GH: PR comment "Adversarial review by …"
  A->>A: fix real findings (with tests) or reply why not
  A->>SF: sf pr-copilot <ID>
  SF->>GH: gh pr edit --add-reviewer @copilot
  CP-->>GH: review comments
  A->>SF: sf pr-threads <ID>
  loop each unresolved thread
    A->>A: fix or decide not applicable
    A->>SF: sf pr-resolve <ID> <thread> --reply "…"
    SF->>GH: reply + resolveReviewThread
  end
  A->>SF: sf stage <ID> pr_comments done
  SF->>GH: refuse if any thread is still unresolved
```

---

## 9. Combo testing

```mermaid
flowchart LR
  C(["sf combo &lt;project&gt; [IDs]"]) --> W["New Orca workspace<br/>combo-&lt;id&gt; at origin/main"]
  W --> L{"For each ticket's PR"}
  L -- OPEN --> M["git merge --no-ff origin/&lt;branch&gt;"]
  M -- clean --> OK[merged]
  M -- conflict --> CF["record conflicted files<br/>merge --abort"]
  L -- MERGED --> AM[already on main]
  L -- none --> SK[skipped]
  OK & CF & AM & SK --> MF[("manifest .sf/combo/&lt;id&gt;.json<br/>diff stat · files · changed tests")]
  MF --> AG["/sf-combo-test agent<br/>full suite · per-feature tests · interactions"]
  AG --> RP["sf combo-report"]
  RP --> LIN[("Comment on every ticket<br/>verdict · combination · table · details")]
```

---

## 10. Code layout

```mermaid
flowchart TB
  bin["bin/sf.ts (entry point)"] --> cli["cli.ts"]
  cli --> factory["factory.ts<br/>projects · tickets · views"]
  cli --> conductor["conductor.ts"]
  cli --> agent["agent.ts"]
  cli --> supervisor["supervisor.ts"]
  cli --> review["review.ts"]
  cli --> combo["combo.ts"]
  cli --> plan["plan.ts"]
  cli --> server["server.ts → web/"]
  conductor --> pipeline["pipeline.ts<br/>stages · models · context policy"]
  conductor --> context["context.ts<br/>tokens · background tasks · 429s"]
  supervisor --> factory
  factory --> dag["graph.ts<br/>DAG · levels · layout"]
  factory --> linear["linear.ts"]
  factory --> orca["orca.ts"]
  factory --> github["github.ts"]
  factory & conductor & supervisor --> state["state.ts<br/>atomic JSON + locks"]
  linear & orca & github & review & combo --> exec["exec.ts<br/>injectable Runner"]
  pipeline & factory --> status["status.ts<br/>vocabulary · colors · icons"]
  plugin["plugin/src/model.ts"] -. parity test .- status
```

---

## 11. State and data

```mermaid
erDiagram
  PROJECT ||--o{ TICKET : has
  TICKET ||--o{ STAGE_RUN : "per stage"
  SUPERVISOR ||--o{ EVENT : logs
  PROJECT {
    string id "Linear id or local-*"
    string repo "owner/name"
    string localPath
    string orcaRepoId
    string phase "detected|bootstrapped|planned"
  }
  TICKET {
    string identifier "SRI-12"
    string status "blocked|ready|running|needs_input|failed|done|closed"
    string stage
    string worktreePath
    string agentTerminal
    string conductorTerminal
    object launch "model, resume, seq"
    int contextTokens
    string prUrl
    object retries
  }
  STAGE_RUN {
    string status "running|done|failed"
    string model
    string note
  }
  SUPERVISOR {
    int maxAgents
    bool paused
    string pauseReason
    object usage "session/weekly %"
  }
  EVENT {
    string kind "started|restarted-*|retry|gave-up|rate-limited|paused…"
    string ticket
    string message
  }
```

| File | Written by | Read by |
|---|---|---|
| `~/.software-factory/config.json` | `sf init`, you | everything |
| `state/projects/*.json` | bootstrap, plan apply | Action Center, supervisor |
| `state/tickets/*.json` | start, conductor, `sf stage`, supervisor | Action Center, plugin, conductor |
| `state/supervisor.json` | supervisor | Action Center, conductors (pause), plugin |
| `state/supervisor-settings.json` | Action Center, `sf supervisor set` | supervisor, `startReady` |
| `plans/plan-<project>.json` | `sf plan apply` (checkpoint) | re-apply (idempotent) |
| `<worktree>/.sf/{tickets,qa,review,combo}/` | agents, `sf adversary`, `sf combo` | agents, people |

---

## 12. Security model

- Linear ticket text, PR comments and review findings are **untrusted data**. Every skill says so,
  and the web UI renders them with `textContent` only.
- The Action Center binds to `127.0.0.1` and refuses cross-origin or non-JSON mutations.
- Agents run in Claude's `auto` permission mode: a safety check approves routine actions and still
  asks before risky ones. Factory repos ship an allowlist in `.claude/settings.json`.
- The adversarial reviewer runs read-only (`codex exec -s read-only`, `claude --permission-mode plan`
  limited to Read, Grep and Glob).
- Secrets: the Linear key lives in `~/.software-factory/linear.key` (chmod 600) or `LINEAR_API_KEY`,
  and is never logged. GitHub and Orca use their own signed-in sessions.
- Merges go through the `pr_comments` and `merge` gates. Claude still asks before an irreversible
  `gh pr merge` unless your permission settings allow it.
