# Review Retcon in five minutes

| Check | Where | What you will see |
|---|---|---|
| **Pull the plug yourself** | [retcon-demo-983650425028.europe-west1.run.app](https://retcon-demo-983650425028.europe-west1.run.app) · [the recorded session](runs/demo-2026-12-23/README.md) | Start the recorded session, press *Pull the plug* while a case is in flight. The best moment is while it waits for SonarQube on PR #6. The crew process is killed with SIGKILL, restarts in 2 s, and the page says where it resumed, how many finished steps came from the journal, and `0 external effects repeated`. The first request after a quiet spell cold-starts the container (a few seconds). |
| **A 6+ hour unattended night** | [`runs/2026-12-22/night-2026-12-22.log`](runs/2026-12-22/night-2026-12-22.log) · [notes](runs/2026-12-22/README.md) | Untouched from 20:58:28 to 05:00:00 (8 h 02 min), every tick and decision with local timestamps; the notes say exactly what was changed before 20:58 and why. The first night, [`runs/2026-12-21/`](runs/2026-12-21/), ran 00:14:33 → 08:00:00. |
| **The plug pulled in the middle of a real case** | same log, 21:07 | `21:07:16 PR #3 @ f6a34ca: waiting for SonarQube analysis` → SIGKILL at 21:07:29 (systemd: `status=9/KILL`) → `21:07:58 process restarted; picking up` · `case 4161e9cf267edf6c-e3 was in flight; resuming it first` · `resumed at gate_1 (3 finished steps replayed)` → `21:08:21 gate OK` → `21:08:26 merged PR #3`. |
| **No finished work repeated** | [`runs/2026-12-22/effects.jsonl`](runs/2026-12-22/effects.jsonl) | 155 external effects, one line each with its idempotency key; no key appears twice. Case `-e3` has exactly one `codify`, `pr`, `merge`, `sync` and `outcome` line, across the kill. |
| **Tirion changes the fleet, SonarQube decides the merge** | [retcon-fleet PR #3](https://github.com/RaYYeR220/retcon-fleet/pull/3) · [ruleset](https://github.com/RaYYeR220/retcon-fleet/rules) · [Tirion's prompt and session](runs/2026-12-22/tirion/) | The night's on-call fix, kept as a bounded 128Mi limit: Tirion's edit; the `sonar` and `validate` checks; the merge with `--match-head-commit`; then a targeted Argo CD sync of that one Deployment. Merges into `main` are impossible without both checks passing. |
| **SonarQube issues found and fixed in Retcon itself** | [SonarQube Cloud: retcon](https://sonarcloud.io/summary/overall?id=RaYYeR220_retcon) · commits *Fix the issues SonarQube Cloud found on main* and *Fix the SonarQube Cloud issues on main: …* | 12 issues on 21 December (S2871, S6959, S8786, S7737, S7773) 7 more on 22 December in the report and demo code (S2871, S8786, S5332) and 1 on 23 December (S3516), all fixed by Tirion; gate passing, 0 open issues, 94.0 % coverage on 5,678 lines. |
| **Built with Tirion** | this repository's history · [`AGENTS.md`](AGENTS.md) · [`deploy/tirion-settings.toml`](deploy/tirion-settings.toml) | 46 Tirion sessions wrote the code ($31.31 of model spend, 93 % of input tokens served from cache). During the nights Tirion is also the Surgeon: every change to the fleet is its edit. |
| **What self-heal does to an on-call fix** | [`results/selfheal.json`](results/selfheal.json) · [`eval/`](eval/) | Same cluster, same incident: self-heal undid the fix in 11 s, then 8 OOM kills in the next hour; left in place, 0. |
| **The morning report** | [`runs/2026-12-22/report.html`](runs/2026-12-22/report.html) · [`report.md`](runs/2026-12-22/report.md) · as posted at 05:00: [issue #4](https://github.com/RaYYeR220/retcon-fleet/issues/4) | What went wrong first, needs-you items, then kept / put back / ignored, numbers checked against the night's records. The 05:00 original had two faults (stale escalations under *Needs you*, "unattended" across restarts); both are kept as `report-0500.*` and explained in the notes. |
| **Tests** | `npm ci && npm test` | 504 tests. |

## The roles, in the code

| Role | File | Omega primitive |
|---|---|---|
| Watchman | `src/crew/watchman.ts`, `src/crew/night.ts` | durable task schedules (`runDueOmegaDurableTaskSchedules`), agent mailbox (`FileAgentMailboxStore`) |
| Investigator | `src/crew/investigator.ts`, `src/crew/evidence-tools.ts` | `agent()` with read-only tools and structured output, spend-budgeted model provider |
| Surgeon | `src/crew/surgeon.ts`, `src/adapters/tirion.ts` | tool node; Tirion runs headless as the worker |
| Gatekeeper | `src/crew/gatekeeper.ts`, `src/adapters/sonar-mcp.ts` | `McpHttpClient` to the SonarQube MCP Server (gate, PR issues, rule docs; allowlisted read-only tools); `makeVerifiedHandoff` + `buildReconciliationPrompt` turn a failed gate into the next round's prompt |
| Reconciler | `src/crew/reconciler.ts` | tool nodes, idempotent |
| Night Editor | `src/crew/editor.ts`, `src/report/` | `agent()`; every number re-checked against the night's records |
| The case itself | `src/crew/case-workflow.ts` | graph workflow + `SqliteWorkflowRunStore` checkpointer + tool journal |
