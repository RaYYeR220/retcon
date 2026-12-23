# Night shift report — 2026-12-22

Shift 18:05 → 05:00 · 10.9 h unattended · 130 checks · 3 restarts (19:56, nothing in flight; 20:51, nothing in flight; 21:07, resumed cartservice) · $0.10 of $8.00

Cartservice needs you: the live deployment has no memory limit, and its new pod 8kgj4 is failing probes. Pull request 3 proposes 128Mi, and nobody knows who removed the old limit. Also decide whether netshoot, which runs in the cluster but not in Git, stays. Emailservice was scaled to 3 by hand at 20:45 without evidence, and Git keeps 1. Shippingservice, paymentservice and adservice have security problems (privileged, a literal secret, hostPath). The process restarted at 19:56, 20:51 and 21:07.

## What went wrong

- Deployment/cartservice escalated: investigation failed: Structured output failed validation: $.rationale must be at most 400 character(s)
- Deployment/cartservice escalated: Under 48Mi the server was OOMKilled repeatedly (rlnqf 17:55-18:47, m7xjq 20:27). The live no-limit pod k42jm ran 19:26-19:57 without OOM, but new pod 8kgj4 is failing probes. Change owner and time are unknown, and rollout timestamps conflict (01:35 vs 19:14).
- Deployment/netshoot escalated: Deployment netshoot exists in the cluster but not in Git; a person decides
- Deployment/emailservice: verify was not healthy (not converged (spec.replicas); healthy; restarts 0 → 0)
- Deployment/emailservice: verify was not healthy (not converged (spec.replicas); healthy; restarts 0 → 0)
- process restarted at 19:56 (it stopped at 19:56)
- process restarted at 20:51 (it stopped at 20:51)
- process restarted at 21:07 (it stopped at 21:07)

## Needs you

- **Deployment/cartservice**: investigation failed: Structured output failed validation: $.rationale must be at most 400 character(s).
  - What to check: the live Deployment against Git
- **Deployment/cartservice**: Under 48Mi the server was OOMKilled repeatedly (rlnqf 17:55-18:47, m7xjq 20:27). The live no-limit pod k42jm ran 19:26-19:57 without OOM, but new pod 8kgj4 is failing probes. Change owner and time are unknown, and rollout timestamps conflict (01:35 vs 19:14).
  - What to check: the live Deployment against Git
- **Deployment/netshoot**: Deployment netshoot exists in the cluster but not in Git; a person decides.
  - What to check: the live Deployment against Git

## Kept (merged into Git)

- **Deployment/cartservice**: set cartservice server memory limit to 128Mi (bounded) instead of removing it [PR #3](https://github.com/RaYYeR220/retcon-fleet/pull/3)
  - round 1: gate OK
  - SonarQube gate OK on f6a34ca · merged as 77f59f9 · verify: healthy (converged to Git; healthy; restarts 0 → 0)

## Put back (reverted to Git)

- **Deployment/emailservice**: live change put back to Git. Why: No sign of a problem before or after the change: no terminations or restarts in health history, no events. Manager kubectl Update, time unknown. Git leaves replicas unset, which defaults to 1, so reverting keeps the same count. HPA presence was not checked; confirm before applying.
  - verify: NOT healthy (not converged (spec.replicas); healthy; restarts 0 → 0)
- **Deployment/shippingservice**: live change put back to Git. Why: allowPrivilegeEscalation: true on container server; privileged: true on container server
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)
- **Deployment/paymentservice**: live change put back to Git. Why: env STRIPE_API_KEY holds a literal secret
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)
- **Deployment/emailservice**: live change put back to Git. Why: Live scale 1→3 by kubectl at 20:45 with no OOMKilled, CrashLoop or other terminations before it (health history empty, one ReplicaSet since 19:14). Nothing shows the change fixed a problem. Pods have 0 restarts, but readiness and liveness probes timed out at 20:45:14–17, which the scale-up did not resolve.
  - verify: NOT healthy (not converged (spec.replicas); healthy; restarts 0 → 0)
- **Deployment/adservice**: live change put back to Git. Why: hostPath on volume hostlogs; hostPath on volume hostlogs
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)

## Ignored

- Deployment/frontend spec.replicas — owned by the autoscaler (kube-controller-manager): seen 51 times, 18:05–23:39

## Restarts

- 19:56 process stopped. 19:56 picked up again; nothing was in flight.
- 20:51 process stopped. 20:51 picked up again; nothing was in flight.
- 21:07 process stopped. 21:07 picked up again; resumed cartservice, nothing finished was redone.

## Cost

- Coder: 1 run (1 ok), 55472 input and 469 output tokens, $0.05.
- Budget: $0.10 of $8.00 used.
