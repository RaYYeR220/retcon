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
# Output: results/selfheal.json (rewritten after EACH arm, with runId and per-arm
# status complete|failed), results/selfheal-<arm>-samples.csv (one row per poll),
# plus one summary line per arm on stdout.
# ARMS=selfheal,keep (default) chooses which arms run, and in which order.
set -Eeuo pipefail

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
ARMS="${ARMS:-selfheal,keep}"          # arms to run, in order (comma separated)

# Scratch files live under the repository (git-ignored), not in the OS temp dir,
# which can be cleaned while a long run is in progress.
WORK="${HERE}/.work"
STATE_FILE="${WORK}/state.json"
HELPER="${WORK}/pods.py"
RUN_ID="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "${WORK}"

# Progress of the arm in flight, used to record a failed arm.
CURRENT_ARM=""
LAST_ERROR=""
ARM_T0=""
ARM_REVERTED=""
ARM_SECS=""
ARM_OOMS=""
ARM_RESTARTS=""
ARM_LIMIT=""

log() { printf '==> %s\n' "$*" >&2; }
die() { LAST_ERROR="$*"; printf 'error: %s\n' "$*" >&2; exit 1; }
now_iso() { date -u +%Y-%m-%dT%H:%M:%SZ; }
now_epoch() { date -u +%s; }

# --- python helper: parses cartservice pod JSON (stdin) ----------------------
# init STATE            remember current restart counts as the baseline
# poll STATE T0         update counters; print "<restartsAfterFix> <oomKillsAfterFix>"
# oom-since ISO         print 1 if any container was OOMKilled at/after ISO, else 0
write_helper() {
  mkdir -p "${WORK}"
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
}

# Runs the helper, recreating it first if something removed it.
pyhelper() {
  [ -s "${HELPER}" ] || write_helper
  python3 "${HELPER}" "$@"
}
write_helper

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
  until [ "$(cart_pods_json | pyhelper oom-since "${since}")" = "1" ]; do
    [ "$(now_epoch)" -lt "${deadline}" ] || die "no OOMKilled within ${OOM_TIMEOUT_MIN} min; the incident never happened"
    sleep "${POLL_S}"
  done
}

# Steps 3-6 for one arm.
run_arm() {
  local arm="$1" t0_epoch limit stats end samples
  CURRENT_ARM="${arm}" LAST_ERROR=""
  ARM_T0="" ARM_REVERTED="" ARM_SECS="" ARM_OOMS="" ARM_RESTARTS="" ARM_LIMIT=""
  samples="$(dirname "${OUT}")/selfheal-${arm}-samples.csv"
  mkdir -p "$(dirname "${OUT}")"
  printf 'time,limit,restarts,oomKills\n' >"${samples}"
  reset_to_git
  wait_for_oom
  if [ "${arm}" = "selfheal" ]; then
    log "${arm}: enabling automated sync with selfHeal"
    automated_selfheal_on
  else
    log "${arm}: automated sync stays absent"
    automated_off
  fi

  cart_pods_json | pyhelper init "${STATE_FILE}" "${CONTAINER}"
  ARM_T0="$(now_iso)"
  t0_epoch="$(now_epoch)"
  log "${arm}: applying the on-call fix at ${ARM_T0} (removing the memory limit)"
  kubectl -n "${APP_NS}" patch deployment "${DEPLOY}" --type=json \
    -p "[{\"op\":\"remove\",\"path\":\"/spec/template/spec/containers/0/resources/limits/memory\"}]" >/dev/null

  end=$((t0_epoch + OBSERVE_MIN * 60))
  stats="0 0"
  while [ "$(now_epoch)" -lt "${end}" ]; do
    limit="$(live_limit)"
    if [ -z "${ARM_REVERTED}" ] && [ "${limit}" = "${GIT_LIMIT}" ]; then
      ARM_REVERTED="$(now_iso)"
      ARM_SECS=$(($(now_epoch) - t0_epoch))
      log "${arm}: limit came back (${limit}) after ${ARM_SECS}s"
    fi
    stats="$(cart_pods_json | pyhelper poll "${STATE_FILE}" "${CONTAINER}" "${ARM_T0}")"
    # shellcheck disable=SC2086  # stats is "<restarts> <ooms>"
    set -- ${stats}
    ARM_RESTARTS="$1" ARM_OOMS="$2" ARM_LIMIT="${limit}"
    printf '%s,%s,%s,%s\n' "$(now_iso)" "${limit}" "$1" "$2" >>"${samples}"
    sleep "${POLL_S}"
  done
  ARM_LIMIT="$(live_limit)"

  write_results "${arm}" complete ""
  CURRENT_ARM=""
  printf '%s: fix at %s, %s, %s OOMKills and %s restarts after the fix, limit at end: %s\n' \
    "${arm}" "${ARM_T0}" \
    "$([ -n "${ARM_REVERTED}" ] && echo "reverted after ${ARM_SECS}s" || echo "never reverted")" \
    "${ARM_OOMS}" "${ARM_RESTARTS}" "${ARM_LIMIT}"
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

# Merges one arm record into ${OUT} (kept if it belongs to this run id, else replaced).
# args: arm status error
write_results() {
  local server
  server="$(kubectl version -o json 2>/dev/null |
    python3 -c 'import json,sys; print(json.load(sys.stdin)["serverVersion"]["gitVersion"])' 2>/dev/null)" ||
    server="unknown"
  mkdir -p "$(dirname "${OUT}")"
  python3 - "${OUT}" "${RUN_ID}" "${server}" "${OBSERVE_MIN}" "$@" \
    "${ARM_T0}" "${ARM_REVERTED}" "${ARM_SECS}" "${ARM_OOMS}" "${ARM_RESTARTS}" "${ARM_LIMIT}" <<'PY'
import json, os, sys
from datetime import datetime, timezone
out, run_id, server, minutes, arm, status, error = sys.argv[1:8]
t0, reverted, secs, ooms, restarts, limit = sys.argv[8:14]

def num(v):
    return int(v) if v else None

record = {
    "arm": arm, "status": status, "t0": t0 or None,
    "revertedAt": reverted or None,
    "secondsToRevert": num(secs),
    "oomKillsAfterFix": num(ooms), "restartsAfterFix": num(restarts),
    "limitAtEnd": limit or None,
}
if status == "failed":
    record["error"] = error
doc = {}
if os.path.exists(out):
    try:
        doc = json.load(open(out))
    except ValueError:
        doc = {}
if doc.get("runId") != run_id:
    doc = {"runId": run_id, "arms": []}
doc["measuredAt"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
doc["cluster"] = server
doc["observeMinutes"] = float(minutes) if "." in minutes else int(minutes)
doc["arms"] = [a for a in doc.get("arms", []) if a.get("arm") != arm] + [record]
tmp = out + ".tmp"
with open(tmp, "w") as f:
    json.dump(doc, f, indent=2)
    f.write("\n")
os.replace(tmp, out)
PY
  log "wrote ${OUT} (${1}: ${2})"
}

# EXIT trap: record the arm in flight as failed, then put the cluster back.
on_exit() {
  local code=$?
  if [ -n "${CURRENT_ARM}" ]; then
    write_results "${CURRENT_ARM}" failed "${LAST_ERROR:-exited with status ${code}}" || true
  fi
  restore
}

validate_arms() {
  local arm
  IFS=',' read -r -a ARM_LIST <<<"${ARMS}"
  [ "${#ARM_LIST[@]}" -gt 0 ] || die "ARMS is empty"
  for arm in "${ARM_LIST[@]}"; do
    case "${arm}" in
      selfheal | keep) ;;
      *) die "unknown arm '${arm}' in ARMS (use selfheal and/or keep)" ;;
    esac
  done
}

main() {
  local arm
  command -v kubectl >/dev/null || die "kubectl not found"
  command -v python3 >/dev/null || die "python3 not found"
  validate_arms
  trap 'LAST_ERROR="${LAST_ERROR:-command failed: ${BASH_COMMAND} (line ${LINENO})}"' ERR
  trap on_exit EXIT
  for arm in "${ARM_LIST[@]}"; do
    run_arm "${arm}"
  done
  restore
}

main "$@"
