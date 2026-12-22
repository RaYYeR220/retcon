# Review Retcon in five minutes

| Check | Where | What you will see |
|---|---|---|
| **Pull the plug yourself** | [retcon-demo-983650425028.europe-west1.run.app](https://retcon-demo-983650425028.europe-west1.run.app) | Start the recorded night, press *Pull the plug* while a case is in flight. The crew process is killed with SIGKILL, restarts in 2 s, and the page says where it resumed, how many finished steps came from the journal, and `0 external effects repeated`. The first request after a quiet spell cold-starts the container (a few seconds). |
| **A 6+ hour unattended night** | [`runs/2026-12-21/night-2026-12-21.log`](runs/2026-12-21/night-2026-12-21.log) · [notes](runs/2026-12-21/README.md) | 00:14:33 → 08:00:00, every tick and decision with local timestamps. |
| **The plug pulled during the real night** | same log, 03:15 | `03:15:01` SIGKILL (systemd: `status=9/KILL`) → `03:15:24 process restarted; picking up`. |
| **No finished work repeated** | [`runs/2026-12-21/effects.jsonl`](runs/2026-12-21/effects.jsonl) | One line per external effect with its idempotency key; no key appears twice. |
| **Tirion changes the fleet, SonarQube decides the merge** | [retcon-fleet PR #2](https://github.com/RaYYeR220/retcon-fleet/pull/2) · [ruleset](https://github.com/RaYYeR220/retcon-fleet/rules) | Tirion's edit; the `sonar` and `validate` checks; the merge with `--match-head-commit`; then a targeted Argo CD sync of that one Deployment. Merges into `main` are impossible without both checks passing. |
| **SonarQube issues found and fixed in Retcon itself** | [SonarQube Cloud: retcon](https://sonarcloud.io/summary/overall?id=RaYYeR220_retcon) · commit *Fix the issues SonarQube Cloud found on main* | 12 issues (S2871, S6959, S8786, S7737, S7773) found on `main`, fixed by Tirion; gate passing, 0 open issues, 94.6 % coverage on 4,142 lines. |
| **Built with Tirion** | this repository's history · [`AGENTS.md`](AGENTS.md) · [`deploy/tirion-settings.toml`](deploy/tirion-settings.toml) | 33 Tirion sessions wrote the code ($24.91 of model spend, 93 % of input tokens served from cache). |
| **What self-heal does to an on-call fix** | [`results/selfheal.json`](results/selfheal.json) · [`eval/`](eval/) | Same cluster, same incident: self-heal undid the fix in 11 s, then 8 OOM kills in the next hour; left in place, 0. |
| **The morning report** | [`runs/2026-12-21/report.md`](runs/2026-12-21/report.md) · [`report.html`](runs/2026-12-21/report.html) | What went wrong first, needs-you items, then kept / put back / ignored, numbers checked against the night's records. |
| **Tests** | `npm ci && npm test` | 458 tests, ~98 % line coverage. |

## The roles, in the code

| Role | File | Omega primitive |
|---|---|---|
| Watchman | `src/crew/watchman.ts`, `src/crew/night.ts` | durable task schedules (`runDueOmegaDurableTaskSchedules`), agent mailbox (`FileAgentMailboxStore`) |
| Investigator | `src/crew/investigator.ts`, `src/crew/evidence-tools.ts` | `agent()` with read-only tools and structured output, spend-budgeted model provider |
| Surgeon | `src/crew/surgeon.ts`, `src/adapters/tirion.ts` | tool node; Tirion runs headless as the worker |
| Gatekeeper | `src/crew/gatekeeper.ts` | `makeVerifiedHandoff` + `buildReconciliationPrompt` turn a failed gate into the next round's prompt |
| Reconciler | `src/crew/reconciler.ts` | tool nodes, idempotent |
| Night Editor | `src/crew/editor.ts`, `src/report/` | `agent()`; every number re-checked against the night's records |
| The case itself | `src/crew/case-workflow.ts` | graph workflow + `SqliteWorkflowRunStore` checkpointer + tool journal |
