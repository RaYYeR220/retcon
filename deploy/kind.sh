#!/usr/bin/env bash
# Create the local demo cluster: kind + metrics-server + Argo CD + the boutique app + the traffic generator.
set -euo pipefail

CLUSTER="${CLUSTER:-retcon}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARGOCD_MANIFEST="https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml"
METRICS_MANIFEST="https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml"
BOUTIQUE_APP="https://raw.githubusercontent.com/RaYYeR220/retcon-fleet/main/argocd/boutique.yaml"
SYNC_TIMEOUT_S=600

log() { printf '==> %s\n' "$*"; }

log "kind cluster '${CLUSTER}'"
if kind get clusters | grep -qx "${CLUSTER}"; then
  echo "cluster ${CLUSTER} already exists, skipping"
else
  kind create cluster --name "${CLUSTER}"
fi
kubectl config use-context "kind-${CLUSTER}" >/dev/null

log "metrics-server"
kubectl apply -f "${METRICS_MANIFEST}"
if ! kubectl -n kube-system get deployment metrics-server -o jsonpath='{.spec.template.spec.containers[0].args}' | grep -q -- '--kubelet-insecure-tls'; then
  kubectl -n kube-system patch deployment metrics-server --type=json \
    -p '[{"op":"add","path":"/spec/template/spec/containers/0/args/-","value":"--kubelet-insecure-tls"}]'
fi
kubectl -n kube-system rollout status deployment/metrics-server --timeout=180s

log "Argo CD"
kubectl get namespace argocd >/dev/null 2>&1 || kubectl create namespace argocd
kubectl apply -n argocd --server-side --force-conflicts -f "${ARGOCD_MANIFEST}"
kubectl -n argocd rollout status deployment/argocd-server --timeout=300s
kubectl -n argocd rollout status deployment/argocd-repo-server --timeout=300s

log "boutique Application"
kubectl apply -f "${BOUTIQUE_APP}"
# The Application has no automated sync, so trigger one full initial sync (no `resources` = everything).
kubectl -n argocd patch application boutique --type merge \
  -p '{"operation":{"initiatedBy":{"username":"retcon"},"sync":{"revision":"HEAD"}}}'
deadline=$((SECONDS + SYNC_TIMEOUT_S))
while true; do
  state="$(kubectl get application boutique -n argocd -o jsonpath='{.status.sync.status}/{.status.health.status}' 2>/dev/null || true)"
  if [ "${state}" = "Synced/Healthy" ]; then
    break
  fi
  if [ "${SECONDS}" -ge "${deadline}" ]; then
    echo "timed out after ${SYNC_TIMEOUT_S}s waiting for the boutique Application (last state: ${state:-unknown})" >&2
    exit 1
  fi
  sleep 10
done

log "traffic generator"
kubectl apply -f "${HERE}/traffic.yaml"

log "summary"
echo "cluster:     kind-${CLUSTER}"
echo "application: boutique ${state}"
kubectl get pods -n boutique --no-headers | wc -l | xargs echo "boutique pods:"
kubectl get pods -n traffic --no-headers
echo "tirion settings: copy ${HERE}/tirion-settings.toml to ~/.tirion/config/user-settings.toml (Linux) or %LOCALAPPDATA%\\Tirion\\config\\user-settings.toml (Windows)"
