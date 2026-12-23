# Night of 22–23 December 2026

The second night on the GCE VM (kind cluster, Argo CD with manual sync, Online Boutique, load generator), this time with write access to the fleet repository, so a KEEP case could go all the way to a merged pull request. Started with `systemctl start retcon-night` (`retcon night --until 05:00`) at **18:05:00 CET** and the on-call stand-in (`retcon oncall`, `schedules/night.yaml`); the end of the night is **05:00:00**.

**Unattended: 20:58:28 → 05:00:00 (8 h 02 min).** Before that, the night was touched twice to deploy fixes, as described under *What went wrong*. Nothing was changed on the VM after 20:58:28 until the night ended.

| File | What it is |
|---|---|
| `night-2026-12-22.log` | The human log, local time. |
| `night-2026-12-22.jsonl` | The same log with ISO timestamps and data. |
| `outcomes.jsonl` | One line per case: verdict, final action, evidence, rounds, pull request, merge commit. |
| `effects.jsonl` | One line per external effect, keyed by its idempotency key. No key appears twice. |
| `health.jsonl` | Pod terminations and memory use the crew observed (it samples every 60 s). |
| `oncall.jsonl` | Every command the on-call stand-in ran, with its exit code. |
| `report-0500.md` / `report-0500.html` | The morning report exactly as the Night Editor wrote it at 05:00 (also posted as [retcon-fleet issue #4](https://github.com/RaYYeR220/retcon-fleet/issues/4)). |
| `report.md` / `report.html` | The same night's report rendered again from these records after two report bugs were fixed (see below). |
| `tirion/` | The coding agent's prompt, result and session export for the one change it made tonight. |
| `trace.jsonl` | Omega's workflow trace for the case workflows. |

## The pull-the-plug test, during a real case

- 21:04:24 `cartservice` is OOM-killed under the traffic spike; the on-call stand-in removes its memory limit.
- 21:06:50 the Watchman opens case `4161e9cf267edf6c-e3`; 21:07:01 the Investigator decides **KEEP_CLEAN**: keep the extra memory, but bounded — 128Mi, twice the observed peak of 62.4Mi rounded up to a power of two, and more than twice the old 48Mi.
- 21:07:15 Tirion edits `apps/boutique/cartservice.yaml`; Retcon opens [retcon-fleet PR #3](https://github.com/RaYYeR220/retcon-fleet/pull/3) at `f6a34ca`.
- 21:07:16 the Gatekeeper starts waiting for the SonarQube Cloud analysis of `f6a34ca`.
- **21:07:29 the process is killed with SIGKILL** (`deploy/plug.sh`, armed before the night to fire 12 s after the line `waiting for SonarQube`).
- 21:07:58 systemd has restarted it: `process restarted; picking up` · `case 4161e9cf267edf6c-e3 was in flight; resuming it first` · `resumed at gate_1 (3 finished steps replayed)`. The investigation, Tirion's edit and the pull request were not redone.
- 21:08:21 quality gate OK and `validate` passed on `f6a34ca`; 21:08:26 merged with `--match-head-commit` → `77f59f9`; 21:08:37 targeted Argo CD sync of `cartservice` only; 21:10:38 converged to Git, healthy, no restarts.
- `effects.jsonl` has exactly one line each for `codify:4161e9cf267edf6c-e3:r1`, `pr:4161e9cf267edf6c-e3`, `merge:…`, `sync:…` and `outcome:…`.

## What happened

130 checks, 15 cases: 1 kept (merged), 5 put back, 6 ignored, 3 escalated, two of which were later superseded by the kept episode. $0.10 of model spend against an $8 cap. 155 external effects in `effects.jsonl`, no key twice. 05:00:00 `shift over`; 05:00:08 the report was posted.

- 18:05 `emailservice` had `replicas: 1` set by hand (left over from resetting the cluster before the night) → put back to Git.
- 18:25 privileged debug container on `shippingservice` → put back to Git in the same second.
- 18:55 a literal `STRIPE_API_KEY` in `paymentservice`'s env → put back.
- 19:25 onwards: the frontend autoscaler changed `replicas` → ignored each time (owned by `kube-controller-manager`).
- 19:30 and 20:31 `cartservice`'s limit removed after real OOM kills → escalated twice (see below); 21:06 the third time → KEEP_CLEAN, PR #3, merged.
- 20:45 a manual `kubectl scale` of `emailservice` → put back.
- 21:27 a stray `netshoot` Deployment → left for a person.
- 22:07 a `hostPath` volume on `adservice` → volume and mount put back to Git.

## What went wrong, and what we changed during the night

- **19:31:16** the Investigator's first answer on `cartservice` failed schema validation (`$.rationale must be at most 400 characters`), so the case escalated — fail closed, nothing changed. We also found that a drift which comes back after it was resolved was never handed to a case worker again. Fixed in `7f446b1` (long fields are clamped, a recurring drift is a new episode `<case>-e2`, a Deployment's absent `replicas` equals 1). **19:56:36 the night was restarted to deploy it** (`systemctl restart retcon-night`); at 19:56:40 we put `cartservice` back to its Git limit by hand, as a person handling the escalation would, and re-ran the incident (`retcon oncall --schedule` with the spike and S04 only).
- **20:32:12** the second episode escalated too: the Investigator (then on `anthropic/claude-haiku-5.5`) asked for real usage numbers before choosing a limit and treated the unknown author of the removal as a blocker. Fixed in `c1c820b` (memory usage from `metrics.k8s.io` in the health samples, a `get_usage` evidence tool, and an explicit on-call memory policy in the Investigator's instructions), and the Investigator's model changed to `anthropic/claude-sonnet-5.5`. **20:51:58 the night was restarted again to deploy it**; 20:52 `cartservice` back to its Git limit by hand; **20:58:28 the incident re-run started** — the last time anything was touched.
- Both restarts appear in the log as `process restarted; picking up`; they were deploys, not tests. The plug pull at 21:07:29 is the test.

## The morning report, corrected

The report written at 05:00 (`report-0500.md`) has two faults, both kept as they were:

- It listed both superseded cartservice escalations under *Needs you*. Its opening paragraph also said cartservice had no memory limit and a pod failing probes. By then the third episode had merged PR #3 and the service was healthy.
- Its header said "10.9 h unattended" for a night that restarted three times.

Since then:

- **Superseded episodes.** A case that recurs is grouped by its base id. Only the last episode decides *Needs you* and *Kept*. Earlier escalations stay under *What went wrong*, marked `later: KEEP_CLEAN (PR #3)`.
- **The opening paragraph** is checked against the sections and replaced by a plain summary if it says something needs you that does not.
- **The header** gives the longest stretch without a restart instead.
- **The `spec.replicas` verify** no longer reports a defaulted replica count as not converged.

`report.md` is that same night re-rendered from the files in this folder with `retcon report --night 2026-12-22 --no-publish`.
