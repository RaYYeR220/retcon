# The session behind the browser demo (23 December 2026)

The browser demo replays this session's recording (`fixtures/night-demo-2026-12-23/calls.jsonl`). It was recorded on the same VM cluster the morning after the night of 22 December, from 06:34:49 to 06:55:13 CET, with `retcon night --night demo-2026-12-23` and `retcon oncall --schedule schedules/demo-capture.yaml`. It is not one of the unattended nights.

Two things were set up first. On 22 December PR #3 had raised cartservice's limit to 128Mi, so [retcon-fleet PR #5](https://github.com/RaYYeR220/retcon-fleet/pull/5) put it back to 48Mi to reproduce the incident. Through the same gate, Tirion made that edit. Argo CD then synced the fleet, and the stray `netshoot` Deployment from the night was deleted.

## What happened

- 06:39:58 privileged debug container on `shippingservice` → put back to Git; verified healthy at 06:41:59.
- 06:43:35 `cartservice` OOM-killed under the traffic spike. 120 s later the on-call stand-in removed its memory limit.
- 06:50:08 case `4161e9cf267edf6c`; 06:50:18 **KEEP_CLEAN**, bounded at 128Mi.
- 06:50:34 Tirion's edit opened [PR #6](https://github.com/RaYYeR220/retcon-fleet/pull/6) at `ce09dbf`. 06:51:37 gate OK and `validate` passed. 06:51:43 merged → `600d0a7`.
- 06:53:55 converged to Git and healthy; 06:55:13 the case resolved. The recording ends there.

## The two attempts before it

- **06:08–06:30.** The Investigator chose KEEP_CLEAN, but the Surgeon could not create its worktree. A stale `git worktree` registration from the night of 21 December, under the same case id, blocked it. The case failed without opening a pull request. Fixed in `3e192c8`: stale registrations are pruned before a worktree is added.
- **05:36–05:55.** The on-call stand-in removed the limit about 20 s after the OOM kill. The rollout deleted the killed pod before the 60 s health sampler saw it, so there was no evidence, and the Investigator escalated. That is the right call, but not the incident we meant to record. Since `67c7519`, the stand-in waits 120 s after the kill, roughly the time it takes a person to get paged and log in.

Neither attempt is part of the recording.
