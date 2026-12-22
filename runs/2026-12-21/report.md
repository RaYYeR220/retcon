# Night shift report — 2026-12-21

Deployment/emailservice needs you first. Someone scaled it manually to 3 at 01:54:38, and new pods then failed probes at 01:54:47-50. Decide whether to keep 3 or revert to Git's default of 1, and find out who scaled it. Also decide on Deployment/cartservice, where the quality gate failed after 1 round, and on Deployment/netshoot, which runs in the cluster but not in Git. Shippingservice, paymentservice and adservice were put back for security problems. The process restarted at 03:15.

## What went wrong

- Deployment/cartservice escalated: the quality gate did not pass after 1 round
- Deployment/emailservice escalated: No OOMKilled or crash terminations before or after the change; health history is empty. Scale-up 1→3 at 01:54:38 has no evidence of fixing a problem. New pods then failed readiness and liveness probes (01:54:47-50), which may indicate a live issue. The change time and operator are unknown. A person should confirm who scaled, why, and whether the probe timeouts are load-related.
- Deployment/netshoot escalated: Deployment netshoot exists in the cluster but not in Git; a person decides
- round 1: gate NONE
- process restarted at 03:15 (it stopped at 03:15)

## Needs you

- **Deployment/cartservice**: the quality gate did not pass after 1 round.
  - Check: the live Deployment against Git
- **Deployment/emailservice**: No OOMKilled or crash terminations before or after the change; health history is empty. Scale-up 1→3 at 01:54:38 has no evidence of fixing a problem. New pods then failed readiness and liveness probes (01:54:47-50), which may indicate a live issue. The change time and operator are unknown. A person should confirm who scaled, why, and whether the probe timeouts are load-related..
  - Check: the live Deployment against Git
- **Deployment/netshoot**: Deployment netshoot exists in the cluster but not in Git; a person decides.
  - Check: the live Deployment against Git

## Put back (reverted to Git)

- **Deployment/shippingservice**: live change put back to Git. Why: allowPrivilegeEscalation: true on container server; privileged: true on container server
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)
- **Deployment/paymentservice**: live change put back to Git. Why: env STRIPE_API_KEY holds a literal secret
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)
- **Deployment/adservice**: live change put back to Git. Why: hostPath on volume hostlogs; hostPath on volume hostlogs
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)

## Ignored

- Deployment/frontend (every change is owned by kube-controller-manager): seen 11 times, 01:35–02:25
- Deployment/frontend (every change is owned by kube-controller-manager): seen 53 times, 02:30–07:58
- Deployment/frontend (every change is owned by kube-controller-manager): seen 13 times, 04:47–05:47

## Restarts

- 03:15 process stopped. 03:15 picked up again; nothing was in flight.

## Cost

- Coder: 1 run (0 ok), 33589 input and 286 output tokens, $0.05.
- Budget: $0.06 of $8.00 used.
