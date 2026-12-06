---
name: sf-watch
description: Software Factory project watcher. Use when invoked as `/sf-watch` (an Orca automation runs it on a schedule) or when asked to pick up newly started Linear projects. Runs `sf watch`, which creates the GitHub repo, the Orca project and the planning agent for each new project.
---

# Pick up newly started Linear projects

1. Run `sf watch --dry-run` and show what it would bootstrap.
2. Run `sf watch`. For each project it prints the repo and local path; it also opens a
   "Plan: <name>" terminal in Orca running `/sf-plan-project`.
3. If it fails (for example the Linear API key is missing), report the exact error and the fix
   it names. Do not retry in a loop.
