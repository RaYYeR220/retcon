# Night of 21–22 December 2026

The first full night on the GCE VM (kind cluster, Argo CD, Online Boutique, load generator), unattended from **00:14:33 to 08:00:00 CET** — 7 h 45 min. Started with `systemctl start retcon-night` (`retcon night --until 08:00`) and the on-call stand-in (`retcon oncall`).

| File | What it is |
|---|---|
| `night-2026-12-21.log` | The human log, local time. |
| `night-2026-12-21.jsonl` | The same log with ISO timestamps and data. |
| `outcomes.jsonl` | One line per case: verdict, final action, evidence, rounds. |
| `effects.jsonl` | One line per external effect, keyed by its idempotency key. No key appears twice. |
| `health.jsonl` | Pod terminations the crew observed (it samples every 60 s). |
| `oncall.jsonl` | Every command the on-call stand-in ran, with its exit code. |
| `report.md` / `report.html` | The morning report as written at 08:00. |
| `trace.jsonl` | Omega's workflow trace for the case workflows. |
| `tirion/*.result.json` | The coding agent's result files. |

## What happened

- 00:34 privileged debug container on `shippingservice` → put back to Git in 9 s.
- 01:04 a literal API key in `paymentservice`'s env → put back.
- 01:35, 02:30, 04:47 the frontend autoscaler changed `replicas` → ignored (77 sightings, one line in the report).
- 01:40 `cartservice`'s memory limit was removed after real OOM kills under a traffic spike → the investigator chose KEEP_CLEAN from the health history; the coding agent's run ended `permission_fail` (it asked to run `kubectl kustomize`, which its sandbox treats as a network command, and the night ran it with `fail-on-ask`), so the case was left for a person.
- 02:56 a manual `kubectl scale` of `emailservice` → left for a person.
- 03:15:01 **the process was killed with SIGKILL** (a scheduled plug pull); systemd restarted it and at 03:15:24 it logged `process restarted; picking up`. Nothing was in flight at that moment.
- 03:36 a stray `netshoot` Deployment → left for a person.
- 04:16 a `hostPath` volume on `adservice` → volume and mount put back to Git.

## What this night changed

- **No GitHub write token was configured**, so no pull request could have been opened even if the coding agent had finished.
- The coding agent now runs with `--prompt-permission-mode allow-and-record`: a denied command is recorded and the run continues; the fleet's `validate` check renders every pull request anyway.
- At 08:00:16 publishing the report to GitHub failed (no token), the process exited non-zero, and systemd started a new night at 08:00:40, which was stopped by hand at 08:08. Since then a failed publish never fails the night, and `retcon night` refuses to start between its end time and 18:00.
