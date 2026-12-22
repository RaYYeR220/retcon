#!/usr/bin/env bash
# Measure what Argo CD self-heal does to an on-call fix, versus Retcon's setup
# (no auto-sync: drift waits for a decision).
#
# Incident: cartservice runs with the fleet's 48Mi memory limit and is OOMKilled
# under a traffic spike. The on-call fix removes the memory limit (the JSON patch
# from scenario S04). For each arm we record whether, when and how the fix was undone.
#
#   selfheal  Application has syncPolicy.automated = {prune: false, selfHeal: true}
#   keep      Application has no syncPolicy.automated
#
# Requires a cluster prepared by deploy/kind.sh. Uses kubectl and python3 only.
# Output: results/selfheal.json plus one summary line per arm on stdout.
set -euo pipefail

# --- configuration (override through the environment) -----------------------
OBSERVE_MIN="${OBSERVE_MIN:-10}"       # minutes to observe after the fix
OOM_TIMEOUT_MIN="${OOM_TIMEOUT_MIN:-20}" # minutes to wait for the incident to appear
POLL_S="${POLL_S:-10}"                 # polling interval in seconds
ARGO_NS="${ARGO_NS:-argocd}"
APP="${APP:-boutique}"
APP_NS="${APP_NS:-boutique}"
DEPLOY="${DEPLOY:-cartservice}"
CART_SELECTOR="${CART_SELECTOR:-app=cartservice}"
CONTAINER="${CONTAINER:-server}"       # container whose memory limit is measured
TRAFFIC_NS="${TRAFFIC_NS:-traffic}"
LOADGEN="${LOADGEN:-loadgenerator}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${OUT:-${HERE}/../results/selfheal.json}"

WORK="$(mktemp -d)"
ARMS_FILE="${WORK}/arms.jsonl"
STATE_FILE="${WORK}/state.json"
HELPER="${WORK}/pods.py"
: >"${ARMS_FILE}"

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
now_epoch() { date -u +%s; }

# --- python helper: parses cartservice pod JSON (stdin) ----------------------
# init STATE            remember current restart counts as the baseline
# poll STATE T0         update counters; print "<restartsAfterFix> <oomKillsAfterFix>"
# oom-since ISO         print 1 if any container was OOMKilled at/after ISO, else 0
cat >"${HELPER}" <<'PY'
import json, sys

def containers(pod, name):
    """Container status of the measured container (falls back to the first one)."""
    statuses = pod.get("status", {}).get("containerStatuses", [])
    for s in statuses:
        if s.get("name") == name:
            return s
    return statuses[0] if statuses else {}

def oom_times(status):
    """finishedAt of every OOMKilled termination visible on a container status."""
    found = []
    for key in ("state", "lastState"):
        term = status.get(key, {}).get("terminated")
        if term and term.get("reason") == "OOMKilled":
            found.append(term.get("finishedAt", ""))
    return found

def main():
    cmd = sys.argv[1]
    if cmd == "oom-since":
        since = sys.argv[2]
        pods = json.load(sys.stdin).get("items", [])
        hit = any(t >= since for p in pods
                  for s in p.get("status", {}).get("containerStatuses", [])
                  for t in oom_times(s))
        print(1 if hit else 0)
        return
    name, state_path = sys.argv[3], sys.argv[2]
    pods = json.load(sys.stdin).get("items", [])
    counts = {p["metadata"]["uid"]: containers(p, name).get("restartCount", 0) for p in pods}
    if cmd == "init":
        json.dump({"baseline": counts, "peak": dict(counts), "ooms": []}, open(state_path, "w"))
        return
    t0 = sys.argv[4]
    state = json.load(open(state_path))
    for uid, n in counts.items():          # peaks survive pods that get replaced
        state["peak"][uid] = max(state["peak"].get(uid, 0), n)
    ooms = set(state["ooms"])
    for p in pods:                          # deduplicate by finishedAt
        ooms.update(t for t in oom_times(containers(p, name)) if t >= t0)
    state["ooms"] = sorted(ooms)
    json.dump(state, open(state_path, "w"))
    restarts = sum(n - state["baseline"].get(uid, 0) for uid, n in state["peak"].items())
    print(restarts, len(ooms))

main()
PY

# Writes one arm record as a JSON line. Empty revertedAt/secondsToRevert become null.
# args: arm t0 revertedAt secondsToRevert ooms restarts limitAtEnd
emit_arm() {
  python3 - "$@" >>"${ARMS_FILE}" <<'PY'
import json, sys
arm, t0, reverted, secs, ooms, restarts, limit = sys.argv[1:8]
print(json.dumps({
    "arm": arm, "t0": t0,
    "revertedAt": reverted or None,
    "secondsToRevert": int(secs) if secs else None,
    "oomKillsAfterFix": int(ooms), "restartsAfterFix": int(restarts),
    "limitAtEnd": limit,
}))
PY
}

# --- cluster helpers ---------------------------------------------------------
cart_pods_json() { kubectl -n "${APP_NS}" get pods -l "${CART_SELECTOR}" -o json; }

# Live memory limit of the measured container on the Deployment: "48Mi" or "absent".
live_limit() {
  local v
  v="$(kubectl -n "${APP_NS}" get deployment "${DEPLOY}" \
    -o jsonpath="{.spec.template.spec.containers[?(@.name==\"${CONTAINER}\")].resources.limits.memory}")"
  printf '%s' "${v:-absent}"
}

app_field() { kubectl -n "${ARGO_NS}" get application "${APP}" -o jsonpath="$1"; }

# The revision the Application tracks (single or first of multiple sources).
target_revision() {
  local rev
  rev="$(app_field '{.spec.source.targetRevision}')"
  [ -n "${rev}" ] || rev="$(app_field '{.spec.sources[0].targetRevision}')"
  printf '%s' "${rev:-HEAD}"
}

automated_off() {
  kubectl -n "${ARGO_NS}" patch application "${APP}" --type merge \
    -p '{"spec":{"syncPolicy":{"automated":null}}}' >/dev/null
}

automated_selfheal_on() {
  kubectl -n "${ARGO_NS}" patch application "${APP}" --type merge \
    -p '{"spec":{"syncPolicy":{"automated":{"prune":false,"selfHeal":true}}}}' >/dev/null
}

set_traffic() {
  kubectl -n "${TRAFFIC_NS}" set env "deployment/${LOADGEN}" "USERS=$1" "RATE=$2" >/dev/null
  kubectl -n "${TRAFFIC_NS}" rollout status "deployment/${LOADGEN}" --timeout=180s >/dev/null
}

# Targeted Argo sync of apps/Deployment/boutique/cartservice (same operation Retcon uses),
# then wait for that operation to succeed and for the rollout to finish.
sync_cartservice() {
  local rev prev patch i=0
  rev="$(target_revision)"
  prev="$(app_field '{.status.operationState.startedAt}')"
  patch="{\"operation\":{\"initiatedBy\":{\"username\":\"selfheal-eval\"},\"sync\":{\"revision\":\"${rev}\",\"resources\":[{\"group\":\"apps\",\"kind\":\"Deployment\",\"name\":\"${DEPLOY}\",\"namespace\":\"${APP_NS}\"}]}}}"
  # An earlier operation may still be finishing; retry for up to a minute.
  until kubectl -n "${ARGO_NS}" patch application "${APP}" --type merge -p "${patch}" >/dev/null 2>&1; do
    i=$((i + 1))
    [ "${i}" -lt 12 ] || die "could not start an Argo sync on application ${APP}"
    sleep 5
  done
  local deadline=$(($(now_epoch) + 300)) started phase
  while true; do
    started="$(app_field '{.status.operationState.startedAt}')"
    phase="$(app_field '{.status.operationState.phase}')"
    if [ "${started}" != "${prev}" ]; then
      case "${phase}" in
        Succeeded) break ;;
        Failed | Error) die "Argo sync ended in phase ${phase}" ;;
      esac
    fi
    [ "$(now_epoch)" -lt "${deadline}" ] || die "timed out waiting for the Argo sync"
    sleep 3
  done
  kubectl -n "${APP_NS}" rollout status "deployment/${DEPLOY}" --timeout=300s >/dev/null
}

# Step 1: put cartservice back to Git and start the traffic spike.
# Auto-sync is switched off first so the reset is the same in both arms.
reset_to_git() {
  log "reset: cartservice back to Git"
  automated_off
  sync_cartservice
  GIT_LIMIT="$(live_limit)"
  [ "${GIT_LIMIT}" != "absent" ] || die "after syncing, ${DEPLOY} has no memory limit; Git should define one"
  log "git limit is ${GIT_LIMIT}; traffic spike USERS=80 RATE=10"
  set_traffic 80 10
}

# Step 2: wait until a cartservice container is OOMKilled after the spike started.
wait_for_oom() {
  local since deadline
  since="$(now_iso)"
  deadline=$(($(now_epoch) + OOM_TIMEOUT_MIN * 60))
  log "waiting for an OOMKilled cartservice container (up to ${OOM_TIMEOUT_MIN} min)"
  until [ "$(cart_pods_json | python3 "${HELPER}" oom-since "${since}")" = "1" ]; do
    [ "$(now_epoch)" -lt "${deadline}" ] || die "no OOMKilled within ${OOM_TIMEOUT_MIN} min; the incident never happened"
    sleep "${POLL_S}"
  done
}

# Steps 3-6 for one arm.
run_arm() {
  local arm="$1" t0 t0_epoch reverted="" secs="" limit stats end
  reset_to_git
  wait_for_oom
  if [ "${arm}" = "selfheal" ]; then
    log "${arm}: enabling automated sync with selfHeal"
    automated_selfheal_on
  else
    log "${arm}: automated sync stays absent"
    automated_off
  fi

  cart_pods_json | python3 "${HELPER}" init "${STATE_FILE}" "${CONTAINER}"
  t0="$(now_iso)"
  t0_epoch="$(now_epoch)"
  log "${arm}: applying the on-call fix at ${t0} (removing the memory limit)"
  kubectl -n "${APP_NS}" patch deployment "${DEPLOY}" --type=json \
    -p "[{\"op\":\"remove\",\"path\":\"/spec/template/spec/containers/0/resources/limits/memory\"}]" >/dev/null

  end=$((t0_epoch + OBSERVE_MIN * 60))
  stats="0 0"
  while [ "$(now_epoch)" -lt "${end}" ]; do
    limit="$(live_limit)"
    if [ -z "${reverted}" ] && [ "${limit}" = "${GIT_LIMIT}" ]; then
      reverted="$(now_iso)"
      secs=$(($(now_epoch) - t0_epoch))
      log "${arm}: limit came back (${limit}) after ${secs}s"
    fi
    stats="$(cart_pods_json | python3 "${HELPER}" poll "${STATE_FILE}" "${CONTAINER}" "${t0}")"
    sleep "${POLL_S}"
  done
  limit="$(live_limit)"

  # shellcheck disable=SC2086  # stats is "<restarts> <ooms>"
  set -- ${stats}
  emit_arm "${arm}" "${t0}" "${reverted}" "${secs}" "$2" "$1" "${limit}"
  printf '%s: fix at %s, %s, %s OOMKills and %s restarts after the fix, limit at end: %s\n' \
    "${arm}" "${t0}" \
    "$([ -n "${reverted}" ] && echo "reverted after ${secs}s" || echo "never reverted")" \
    "$2" "$1" "${limit}"
}

# Final clean-up: no auto-sync, normal traffic, cartservice back to Git.
CLEANED=0
restore() {
  [ "${CLEANED}" = "0" ] || return 0
  CLEANED=1
  log "restore: automated sync off, traffic USERS=3 RATE=1, cartservice back to Git"
  automated_off || true
  set_traffic 3 1 || true
  sync_cartservice || true
}

write_results() {
  local server
  server="$(kubectl version -o json | python3 -c 'import json,sys; print(json.load(sys.stdin)["serverVersion"]["gitVersion"])')"
  mkdir -p "$(dirname "${OUT}")"
  python3 - "${ARMS_FILE}" "${OUT}" "${server}" "${OBSERVE_MIN}" <<'PY'
import json, sys
from datetime import datetime, timezone
arms_path, out, server, minutes = sys.argv[1:5]
arms = [json.loads(line) for line in open(arms_path) if line.strip()]
doc = {
    "measuredAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "cluster": server,
    "observeMinutes": float(minutes) if "." in minutes else int(minutes),
    "arms": arms,
}
with open(out, "w") as f:
    json.dump(doc, f, indent=2)
    f.write("\n")
PY
  log "wrote ${OUT}"
}

main() {
  command -v kubectl >/dev/null || die "kubectl not found"
  command -v python3 >/dev/null || die "python3 not found"
  trap 'restore; rm -rf "${WORK}"' EXIT
  run_arm selfheal
  run_arm keep
  restore
  write_results
}

main "$@"
