# Night shift report — 2026-12-21

Shift 00:14 → 08:00 · 7.8 h · longest stretch without a restart 4.7 h (03:15 → 08:00) · 94 checks · 1 restart (03:15, nothing in flight) · $0.06 of $8.00

3 cases need you. The crew looked at 9 cases over 7.8 hours: kept 0 in Git, put back 3, ignored 3, escalated 3. The process restarted 1 time and carried on. It spent $0.06 of $8.00.

## What went wrong

- Deployment/cartservice escalated: the coding agent could not finish (permission_fail)
- Deployment/emailservice escalated: No OOMKilled or crash terminations before or after the change; health history is empty. Scale-up 1→3 at 01:54:38 has no evidence of fixing a problem. New pods then failed readiness and liveness probes (01:54:47-50), which may indicate a live issue. The change time and operator are unknown. A person should confirm who scaled, why, and whether the probe timeouts are load-related.
- Deployment/netshoot escalated: Deployment netshoot exists in the cluster but not in Git; a person decides
- process restarted at 03:15 (it stopped at 03:11)

## Needs you

- **Deployment/cartservice**: the coding agent could not finish (permission_fail).
  - What to check: the coding agent's run (permission_fail); nothing was written to Git, so the live Deployment still differs from it
- **Deployment/emailservice**: No OOMKilled or crash terminations before or after the change; health history is empty. Scale-up 1→3 at 01:54:38 has no evidence of fixing a problem. New pods then failed readiness and liveness probes (01:54:47-50), which may indicate a live issue. The change time and operator are unknown. A person should confirm who scaled, why, and whether the probe timeouts are load-related.
  - What to check: the live Deployment against Git
- **Deployment/netshoot**: Deployment netshoot exists in the cluster but not in Git; a person decides.
  - What to check: the live Deployment against Git

## Put back (reverted to Git)

- **Deployment/shippingservice**: live change put back to Git. Why: allowPrivilegeEscalation: true on container server; privileged: true on container server
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)
- **Deployment/paymentservice**: live change put back to Git. Why: env STRIPE_API_KEY holds a literal secret
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)
- **Deployment/adservice**: live change put back to Git. Why: hostPath on volume hostlogs
  - verify: healthy (converged to Git; healthy; restarts 0 → 0)

## Ignored

- Deployment/frontend — owned by kube-controller-manager: seen 78 times, 01:35–08:03

## Restarts

- 03:11 process stopped. 03:15 picked up again; nothing was in flight.

## Cost

- Coder: 1 run (0 ok), 33589 input and 286 output tokens, $0.05.
- Budget: $0.06 of $8.00 used.
