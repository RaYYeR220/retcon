# Retcon

**At night, GitOps undoes the fix that saved production. Retcon decides which side is right — and only lets SonarQube-approved changes into Git.**

At 21:04 a traffic spike hits the shop and `cartservice` starts getting OOM-killed: Git says 48Mi, and under load it needs more. The on-call engineer removes the memory limit and goes back to bed. With Argo CD self-heal on, we measured the limit coming back **11 seconds** later — followed by **8 more OOM kills in the next hour**. Left in place, the same fix gave **0 OOM kills in the hour after it** ([`results/selfheal.json`](results/selfheal.json), [`eval/`](eval/)). But left in place, nobody ever writes it into Git, and the next sync wipes it.

Retcon is a night shift of agents for that gap. Every five minutes it compares the cluster with the GitOps repository, works out who changed what, and decides for each difference:

| Verdict | When | What Retcon does |
|---|---|---|
| **KEEP** | the live change fixed something (evidence before and after) | the coding agent writes it into Git → pull request → SonarQube Cloud quality gate → merge → targeted sync → health check |
| **KEEP_CLEAN** | the fix is real but unsafe as written (no limit, `:latest`) | the same, but the agent keeps the intent and makes it safe; if SonarQube rejects it, its findings go back to the agent for another round |
| **REVERT** | debug leftovers, secrets in env, privileged containers, host paths | puts exactly those fields back to Git, nothing else |
| **IGNORE** | a controller owns the field (autoscaler replicas) | notes it once, with first and last seen |
| **ESCALATE** | the evidence does not settle it | leaves it alone and puts it under *Needs you* in the morning report |

On the night of 22 December that went the whole way: the crew kept the on-call fix as a bounded 128Mi limit, Tirion wrote it, and [pull request #3](https://github.com/RaYYeR220/retcon-fleet/pull/3) merged only after the SonarQube Cloud gate passed — while the crew process was killed with SIGKILL in the middle of waiting for that gate, and came back without redoing a single finished step.

In the morning you get one page: what went wrong first, then what needs you, then what was kept, put back and ignored — with the quality gate printed next to the commit it applies to, and a timeline of the night.

**Try it in your browser: [retcon-demo-983650425028.europe-west1.run.app](https://retcon-demo-983650425028.europe-west1.run.app)** — [a 20-minute session of the same incident](runs/demo-2026-12-23/README.md) (a put-back, then the cartservice fix kept through [PR #6](https://github.com/RaYYeR220/retcon-fleet/pull/6)), replayed with the real workflow engine. Press *Pull the plug* whenever you like: the crew process is killed with SIGKILL, restarts, and carries on from its last checkpoint without repeating anything it already did.

## The nights

| Night | Unattended | What happened | Log |
|---|---|---|---|
| 22–23 Dec | 20:58 → 05:00 (8 h 02 min) | cartservice kept as a bounded 128Mi limit: Tirion's edit → [PR #3](https://github.com/RaYYeR220/retcon-fleet/pull/3) → SonarQube gate OK → merged → healthy; **SIGKILL at 21:07:29 while waiting for the gate → back at 21:07:58, resumed at the gate, 3 finished steps replayed, nothing repeated**; 5 put back (privileged container, secret in env, host path, two manual scales), autoscaler ignored ×49, a stray `netshoot` left for a person. Two deploy restarts before 20:58 are described in the notes. | [`runs/2026-12-22/`](runs/2026-12-22/) · [notes](runs/2026-12-22/README.md) · [report](runs/2026-12-22/report.md) |
| 21–22 Dec | 00:14 → 08:00 (7 h 45 min) | 3 put back (privileged container, secret in env, host path), autoscaler noise ignored ×77, 3 left for a person, SIGKILL at 03:15:01 → back at 03:15:24 | [`runs/2026-12-21/`](runs/2026-12-21/) |

## How it works

```
       kind cluster ── Argo CD (manual sync) ── Online Boutique        GitHub: retcon-fleet
             ▲   ▲                                                    (PR only · required checks: sonar, validate)
  kubectl    │   │  surgical revert / targeted sync                          ▲  PR, merge --match-head-commit
 (on-call)   │   │                                                           │
             │   └──────────────── Retcon crew on Omega ─────────────────────┘
             │      Watchman → Investigator → Surgeon (Tirion) → Gatekeeper (SonarQube) → Reconciler → Night Editor
     on-call stand-in
```

- **Omega runs the crew.** Each drift case is an Omega graph workflow — `investigate → codify ⇄ quality gate (up to 3 rounds) → merge → verify → record` — checkpointed to SQLite after every step, with Omega's tool journal, so a killed process resumes a case from its last finished step and never repeats an external effect. The Watchman hands cases to case workers through an Omega mailbox (claim, lease, acknowledge with evidence); the watch ticks are scheduled with Omega's durable task schedules, so a tick that already ran is never run again after a restart.
- **Tirion is the only thing that edits the fleet repository.** Retcon gives it the intent, the exact live values and the rules (keep limits, never privileged, pin images). When the quality gate fails, its findings come back to Tirion as a refutation with the rule keys and lines.
- **SonarQube Cloud analyses every pull request's Kubernetes manifests.** The fleet repository refuses merges unless the `sonar` check passes, and Retcon merges with `--match-head-commit` after reading the analysis of that exact commit — not even Retcon can land a change the gate rejects. The Gatekeeper reads the gate, the pull request's issues and the rule descriptions through the **SonarQube MCP Server**, with Omega's MCP client (three read-only tools on an allowlist; the Web API as fallback), and a failed rule's description goes back to Tirion with its finding.
- **Who changed what** comes from `managedFields` (`kubectl-set`, `kubectl-patch`, `kube-controller-manager`…). A removed field has no owner, so its time comes from the newest ReplicaSet and the evidence from Retcon's own health history (it samples pods and their memory use every minute, because the pod that was OOM-killed disappears with the rollout). The bounded limit in PR #3 came from that history: peak 62.4Mi, twice that rounded up to a power of two.
- **Every external call goes through a port** (cluster, git host, SonarQube, coding agent, clock) and is recorded during a night. That recording is what the browser demo replays.

## Run it

```bash
npm ci
npm test                                   # the suite (vitest, coverage)
node src/cli.ts replay fixtures/night-demo-2026-12-23/calls.jsonl --pace-work 10   # replay the recorded demo session, no credentials
node src/cli.ts demo --port 8080           # the browser demo with the plug button
```

The real thing: `bash deploy/kind.sh` (kind + metrics-server + Argo CD + the fleet + traffic), copy `deploy/tirion-settings.toml` to Tirion's user settings, set `NOUS_API_KEY`, `SONAR_TOKEN` and `GH_TOKEN` (write access to the fleet repository only), then `node src/cli.ts night --until 07:00` and, in another terminal, `node src/cli.ts oncall`. A systemd unit is in `deploy/retcon-night.service`; `deploy/plug.sh` pulls the plug at a chosen moment.

## Honest limits

- **The first two attempts at the cartservice fix failed.** On the night of 22 December the Investigator escalated it twice: first its answer broke the output schema, then, on a small model, it asked for usage numbers it did not have. Both were fixed during the night, with two deploy restarts before the unattended stretch began; the third episode was kept and merged. The night's notes list every change and when it was made.
- **Evidence can vanish.** If someone changes a Deployment within a minute of an OOM kill, the rollout deletes the killed pod before Retcon's 60-second health sampler sees it. Retcon then has no evidence and escalates rather than guess. That happened in the first attempt to record the browser-demo session (05:51 on 23 December). The on-call stand-in now waits 120 s after the kill, about the time it takes a person to get paged and log in.
- **The demo's replay is close, not exact.** A read that the crew makes repeatedly (the same `kubectl get pods`) is served in recorded order, and the demo paces work faster than the real session. So the replayed cartservice verify line can say `unhealthy` where [the recording](runs/demo-2026-12-23/night-demo-2026-12-23.log) says `healthy`, and after a plug pull the last tick can show the commit from before the merge. The cases, effects and the restart itself are replayed exactly.
- **The people are a stand-in.** Nobody was awake to make drift, so `retcon oncall` runs the `kubectl` commands an on-call engineer would, at fixed times, taken from public write-ups — each scenario in `scenarios/` cites its source. The cluster, Argo CD, the autoscaler, the traffic, the OOM kills and every pull request are real.
- **The cartservice incident is set up.** The fleet sizes cartservice at 48Mi from its idle footprint ([that commit](https://github.com/RaYYeR220/retcon-fleet/commits/main)); that is what makes it run out of memory under the spike.
- **One cluster, one shop.** The self-heal comparison is one incident, observed for an hour per arm.
- **SonarQube Cloud Free** has no in-agent (Vortex) analysis, so the gate runs on the pull request, not inside the coding agent's loop.
- **`managedFields` names tools, not people.** "by kubectl-patch" means someone used `kubectl patch`; who did needs the API audit log.
- **Windows.** The crew runs on Linux. Omega's file locks fail with `EPERM` on Windows (a rename onto an existing lock file), so the night does not run there ([future-agi/omega#766](https://github.com/future-agi/omega/issues/766)).

## Built with

Tirion (every line of code in this repository) · Omega · SonarQube Cloud · Argo CD · kind · Online Boutique (Google, Apache-2.0) · models through Nous Portal.

## License

MIT
