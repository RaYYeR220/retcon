import { joinReasons } from "./reasons.ts";
import type { DriftCase, FieldChange, ResourceRef, Verdict } from "./types.ts";

export type RuleVerdict = {
  verdict: Verdict;
  rule: "controller-owned" | "plaintext-secret" | "pod-security-baseline" | "resource-missing" | "resource-extra";
  detail: string;
};

const POD = "spec\\.template\\.spec";
const CONTAINER = "(?:(?:init|ephemeral)?[cC]ontainers\\[(?:name=)?([^\\]]+)\\]\\.)?";
const POD_FLAG = new RegExp(`^${POD}\\.(hostNetwork|hostPID|hostIPC)$`);
const CONTEXT_FLAG = new RegExp(`^${POD}\\.${CONTAINER}securityContext\\.(privileged|allowPrivilegeEscalation)$`);
const CAPABILITIES_ADD = new RegExp(`^${POD}\\.${CONTAINER}securityContext\\.capabilities\\.add$`);
const HOST_PATH = new RegExp(`^${POD}\\.volumes\\[(?:name=)?([^\\]]+)\\]\\.hostPath\\.`);
export const ENV_VALUE = /\.env\[name=([^\]]+)\]\.value$/;
export const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)/i;
const ALLOWED_CAPABILITIES = ["NET_BIND_SERVICE"];
const CONTROLLER = "kube-controller-manager";

const introduces = (c: FieldChange): boolean => c.change !== "removed";
const onContainer = (name: string | undefined): string => (name === undefined ? "" : ` on container ${name}`);

function podFlag(c: FieldChange): string | null {
  const m = POD_FLAG.exec(c.path);
  return m && c.live === true ? `${m[1]}: true` : null;
}

function contextFlag(c: FieldChange): string | null {
  const m = CONTEXT_FLAG.exec(c.path);
  return m && c.live === true ? `${m[2]}: true${onContainer(m[1])}` : null;
}

function hostPath(c: FieldChange): string | null {
  const m = HOST_PATH.exec(c.path);
  return m ? `hostPath on volume ${m[1]}` : null;
}

function addedCapabilities(c: FieldChange): string | null {
  const m = CAPABILITIES_ADD.exec(c.path);
  if (!m || !Array.isArray(c.live)) return null;
  const extra = c.live.filter((cap) => !ALLOWED_CAPABILITIES.includes(String(cap)));
  return extra.length > 0 ? `capabilities.add [${extra.join(", ")}]${onContainer(m[1])}` : null;
}

const SECURITY_CHECKS = [podFlag, contextFlag, hostPath, addedCapabilities];

function securityFinding(c: FieldChange): string | null {
  if (!introduces(c)) return null;
  for (const check of SECURITY_CHECKS) {
    const found = check(c);
    if (found !== null) return found;
  }
  return null;
}

function podSecurityBaseline(c: DriftCase): RuleVerdict | null {
  const findings = c.changes.map(securityFinding).filter((f): f is string => f !== null);
  if (findings.length === 0) return null;
  return { verdict: "REVERT", rule: "pod-security-baseline", detail: joinReasons(findings) };
}

function secretEnvName(c: FieldChange): string | null {
  const m = ENV_VALUE.exec(c.path);
  if (!m || !introduces(c) || typeof c.live !== "string") return null;
  return SECRET_NAME.test(m[1]) ? m[1] : null;
}

function plaintextSecret(c: DriftCase): RuleVerdict | null {
  const names = c.changes.map(secretEnvName).filter((n): n is string => n !== null);
  if (names.length === 0) return null;
  return { verdict: "REVERT", rule: "plaintext-secret", detail: joinReasons(names.map((n) => `env ${n} holds a literal secret`)) };
}

function resourceMissing(c: DriftCase): RuleVerdict | null {
  if (c.kind !== "missing") return null;
  return { verdict: "REVERT", rule: "resource-missing", detail: `${c.ref.kind} ${c.ref.name} is in Git but not in the cluster; restore it from Git` };
}

function resourceExtra(c: DriftCase): RuleVerdict | null {
  if (c.kind !== "extra") return null;
  return { verdict: "ESCALATE", rule: "resource-extra", detail: `${c.ref.kind} ${c.ref.name} exists in the cluster but not in Git; a person decides` };
}

function sameRef(a: ResourceRef, b: ResourceRef): boolean {
  return a.apiVersion === b.apiVersion && a.kind === b.kind && a.namespace === b.namespace && a.name === b.name;
}

const isScaleReplicas = (c: FieldChange): boolean => c.path === "spec.replicas" && c.subresource === "scale";

function controllerOwned(c: DriftCase, hpaTargets: ResourceRef[]): RuleVerdict | null {
  if (c.kind !== "drift" || c.changes.length === 0) return null;
  if (c.changes.every((ch) => ch.manager === CONTROLLER)) {
    return { verdict: "IGNORE", rule: "controller-owned", detail: `every change is owned by ${CONTROLLER}` };
  }
  if (c.changes.every(isScaleReplicas) && hpaTargets.some((t) => sameRef(t, c.ref))) {
    return { verdict: "IGNORE", rule: "controller-owned", detail: "spec.replicas is owned by the autoscaler" };
  }
  return null;
}

/** REVERT rules come first, so a REVERT always beats an IGNORE; the first match wins. */
export function preVerdict(c: DriftCase, hpaTargets: ResourceRef[] = []): RuleVerdict | null {
  return podSecurityBaseline(c) ?? plaintextSecret(c) ?? resourceMissing(c) ?? resourceExtra(c) ?? controllerOwned(c, hpaTargets);
}
