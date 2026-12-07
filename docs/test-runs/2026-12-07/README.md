# Live test run — 2026-12-07 · SF Smoke Test, run 2

What was tested live (Orca, Linear, GitHub, Claude Code):

| # | Step | Evidence |
|---|---|---|
| 0 | Project done after run 1 | `00-before-replan.png` |
| 1 | **Replan with a goal** through the Action Center API: the planner (Opus) added SRI-23 (stage 1) and SRI-24 (stage 2, blocked by SRI-23) and started run 2 | `01-after-replan-stage2-lane.png` |
| 2 | **Pause** while SRI-23 was mid-pipeline: Plan finished, the next stage was held | `02-paused-ticket-held.png` |
| 3 | **Resume**: Implement started 5 s later on Sonnet (relaunch) | run log 09:23:00 → history 09:23:05 |
| 4 | Plugin panel during the run (agent, stages, context) | `03-plugin-panel-running.png` |
| 5 | SRI-23 PR #4 opened by `sf pr open` and **merged into main by the factory**; supervisor opened **stage 2** and started SRI-24 on its own | `04-stage2-started.png` |
| 6 | SRI-24 through all 13 stages, merged; **run 2 finished** by itself; report auto-posted to the summary ticket SRI-25 | `05-run2-finished.png`, `06-SRI-24-history.png`, `07-plugin-panel-done.png` |

The full recording (run log, per-ticket stage tables, supervisor events, links to these images)
is on the project's Linear summary ticket **SRI-25**, posted with
`sf project record local-sf-smoke docs/test-runs/2026-12-07/*.png --run 2`; the images were
uploaded to the `sf-recordings` branch of sriram-manoharan-live/sf-smoke-test.
