# eval/selfheal.sh

Measures what Argo CD self-heal does to an on-call fix, compared with Retcon's setup (no auto-sync, drift waits for a decision).

## What it measures

The incident: `cartservice` runs with the fleet's 48Mi memory limit and is OOMKilled under a traffic spike. The on-call fix removes the memory limit (the JSON patch from scenario S04).

For each arm in `ARMS` (default `selfheal,keep`, run in the given order; set `ARMS=keep` or `ARMS=selfheal` to run one) the script:

1. Resets `cartservice` to Git with a targeted Argo sync, then sets the load generator to `USERS=80 RATE=10`.
2. Waits (up to 20 min) for a cartservice container to report `OOMKilled`.
3. Sets the Application policy: `selfheal` enables `automated: {prune: false, selfHeal: true}`; `keep` leaves `automated` absent.
4. Applies the fix at `T0`.
5. Polls every 10 s for `OBSERVE_MIN` minutes (default 10): the live memory limit, when it came back, restart count, and new `OOMKilled` terminations (deduplicated by `finishedAt`). Each poll is appended to `results/selfheal-<arm>-samples.csv` (`time,limit,restarts,oomKills`) for plotting.

On exit (also after a failure) it removes `automated`, restores traffic to `USERS=3 RATE=1` and syncs `cartservice` back to Git.

Output: `results/selfheal.json` with `{ runId, measuredAt, cluster, observeMinutes, arms: [{ arm, status, t0, revertedAt, secondsToRevert, oomKillsAfterFix, restartsAfterFix, limitAtEnd, error? }] }`, plus one summary line per arm. `runId` is the start time of the run. The file is rewritten after each arm finishes, merged with the existing file when it has the same `runId` (otherwise replaced), so a later failure never loses a finished arm. `status` is `complete` or `failed`; a failed arm carries the error message in `error` and whatever was measured up to that point.

Scratch files (the Python helper, the counter state) live in `eval/.work/` (git-ignored), not the OS temp dir, and the helper is recreated if it goes missing.

## How to run

```bash
deploy/kind.sh            # cluster with Argo CD app `boutique`, Online Boutique, load generator
eval/selfheal.sh          # about 25 to 70 minutes, depending on how fast the OOM appears
OBSERVE_MIN=5 eval/selfheal.sh   # shorter observation window
```

Needs `kubectl` pointing at the cluster and `python3`. Other overrides (see the top of the script): `ARMS`, `OOM_TIMEOUT_MIN`, `POLL_S`, `OUT` (the samples CSVs are written next to it).

## What it does not claim

- One incident (the cartservice OOM), one cluster (the kind demo cluster), one run per arm.
- No statistics: the timings depend on Argo CD's refresh interval and the repo-server cache, so `secondsToRevert` is an observation, not a distribution.
- It says nothing about other resources, other sync policies, or other Argo CD versions.
