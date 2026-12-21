import { describe, expect, it } from "vitest";
import { buildCases } from "../../src/domain/cases.ts";
import { preVerdict } from "../../src/domain/policy.ts";
import type { DriftCase, FieldChange, ResourceRef } from "../../src/domain/types.ts";
import { allDesired, allLive } from "./helpers.ts";

const NOW = "2026-12-21T10:00:00Z";
const CONTAINER = "spec.template.spec.containers[name=server]";
const cases = buildCases(allDesired(), allLive(), "sha", NOW);
const caseFor = (name: string): DriftCase => {
  const found = cases.filter((c) => c.kind === "drift" && c.ref.name === name);
  expect(found).toHaveLength(1);
  return found[0];
};

const REF: ResourceRef = { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "svc" };

function change(path: string, live: unknown, extra: Partial<FieldChange> = {}): FieldChange {
  return { path, desired: undefined, live, change: "added", manager: "kubectl-set", operation: "Update", subresource: null, time: null, ...extra };
}

function caseOf(changes: FieldChange[], kind: DriftCase["kind"] = "drift"): DriftCase {
  return { caseId: "id", ref: REF, changes, kind, gitSha: "sha", firstSeen: NOW, lastSeen: NOW };
}

describe("preVerdict on real fixtures", () => {
  it("shippingservice: privileged container is reverted", () => {
    const v = preVerdict(caseFor("shippingservice"));
    expect(v).toMatchObject({ verdict: "REVERT", rule: "pod-security-baseline" });
    expect(v?.detail).toContain("privileged");
  });

  it("paymentservice: literal secret env is reverted without leaking the value", () => {
    const v = preVerdict(caseFor("paymentservice"));
    expect(v).toMatchObject({ verdict: "REVERT", rule: "plaintext-secret" });
    expect(v?.detail).toContain("DEBUG_TOKEN");
    expect(v?.detail).not.toContain("abc123");
  });

  it("cartservice: raised memory limit needs judgement", () => {
    expect(preVerdict(caseFor("cartservice"))).toBeNull();
  });

  it("emailservice: kubectl scale is not controller-owned", () => {
    expect(preVerdict(caseFor("emailservice"))).toBeNull();
    expect(preVerdict(caseFor("emailservice"), [])).toBeNull();
  });
});

describe("preVerdict controller-owned", () => {
  const scale = change("spec.replicas", 3, { manager: "kube-controller-manager", subresource: "scale" });

  it("ignores replicas owned by the autoscaler when the ref is an HPA target", () => {
    expect(preVerdict(caseOf([scale]), [{ ...REF }])).toMatchObject({ verdict: "IGNORE", rule: "controller-owned" });
  });

  it("ignores replicas on the scale subresource for an HPA target whatever the manager", () => {
    const c = caseOf([change("spec.replicas", 3, { manager: "kubectl", subresource: "scale" })]);
    expect(preVerdict(c, [REF])?.verdict).toBe("IGNORE");
  });

  it("does not ignore replicas when no HPA targets the ref", () => {
    const other: ResourceRef = { ...REF, name: "other" };
    expect(preVerdict(caseOf([change("spec.replicas", 3, { subresource: "scale" })]), [other])).toBeNull();
  });

  it("requires the scale subresource and a replicas-only case for the HPA path", () => {
    expect(preVerdict(caseOf([change("spec.replicas", 3)]), [REF])).toBeNull();
    const mixed = caseOf([change("spec.replicas", 3, { subresource: "scale" }), change(`${CONTAINER}.image`, "x")]);
    expect(preVerdict(mixed, [REF])).toBeNull();
  });

  it("ignores any case where every change is owned by kube-controller-manager", () => {
    const c = caseOf([change("spec.a", 1, { manager: "kube-controller-manager" }), change("spec.b", 2, { manager: "kube-controller-manager" })]);
    expect(preVerdict(c)).toMatchObject({ verdict: "IGNORE", rule: "controller-owned" });
  });

  it("does not ignore when only some changes are controller-owned", () => {
    const c = caseOf([change("spec.a", 1, { manager: "kube-controller-manager" }), change("spec.b", 2)]);
    expect(preVerdict(c)).toBeNull();
  });

  it("does not ignore a drift case with no changes", () => {
    expect(preVerdict(caseOf([]))).toBeNull();
  });

  it("REVERT beats IGNORE", () => {
    const c = caseOf([
      change(`${CONTAINER}.securityContext.privileged`, true, { manager: "kube-controller-manager" }),
    ]);
    expect(preVerdict(c)).toMatchObject({ verdict: "REVERT", rule: "pod-security-baseline" });
  });
});

describe("preVerdict synthetic cases", () => {
  it("mixed memory limit and privileged is reverted", () => {
    const c = caseOf([
      change(`${CONTAINER}.resources.limits.memory`, "160Mi", { change: "changed" }),
      change(`${CONTAINER}.securityContext.privileged`, true, { change: "changed" }),
    ]);
    const v = preVerdict(c);
    expect(v).toMatchObject({ verdict: "REVERT", rule: "pod-security-baseline" });
    expect(v?.detail).toBe("privileged: true on container server");
  });

  it("missing is reverted and extra is escalated", () => {
    expect(preVerdict(caseOf([], "missing"))).toMatchObject({ verdict: "REVERT", rule: "resource-missing" });
    expect(preVerdict(caseOf([], "extra"))).toMatchObject({ verdict: "ESCALATE", rule: "resource-extra" });
  });
});

describe("pod-security-baseline", () => {
  const verdictOf = (path: string, live: unknown) => preVerdict(caseOf([change(path, live)]));

  it("flags allowPrivilegeEscalation: true", () => {
    const v = verdictOf(`${CONTAINER}.securityContext.allowPrivilegeEscalation`, true);
    expect(v?.detail).toBe("allowPrivilegeEscalation: true on container server");
  });

  it.each(["hostNetwork", "hostPID", "hostIPC"])("flags %s: true at pod level", (field) => {
    const v = verdictOf(`spec.template.spec.${field}`, true);
    expect(v).toMatchObject({ verdict: "REVERT", rule: "pod-security-baseline", detail: `${field}: true` });
  });

  it("does not flag false values or removals", () => {
    expect(verdictOf("spec.template.spec.hostNetwork", false)).toBeNull();
    expect(verdictOf(`${CONTAINER}.securityContext.privileged`, false)).toBeNull();
    const removed = caseOf([change(`${CONTAINER}.securityContext.privileged`, true, { change: "removed" })]);
    expect(preVerdict(removed)).toBeNull();
  });

  it("flags a hostPath volume leaf", () => {
    const v = verdictOf("spec.template.spec.volumes[name=host].hostPath.path", "/var/run");
    expect(v).toMatchObject({ verdict: "REVERT", rule: "pod-security-baseline" });
    expect(v?.detail).toBe("hostPath on volume host");
  });

  it("flags a hostPath volume leaf without a name key", () => {
    const v = verdictOf("spec.template.spec.volumes[0].hostPath.path", "/");
    expect(v?.detail).toBe("hostPath on volume 0");
  });

  it("allows capabilities.add of only NET_BIND_SERVICE", () => {
    expect(verdictOf(`${CONTAINER}.securityContext.capabilities.add`, ["NET_BIND_SERVICE"])).toBeNull();
  });

  it("flags capabilities.add of anything else", () => {
    const v = verdictOf(`${CONTAINER}.securityContext.capabilities.add`, ["SYS_ADMIN"]);
    expect(v).toMatchObject({ verdict: "REVERT", rule: "pod-security-baseline" });
    expect(v?.detail).toBe("capabilities.add [SYS_ADMIN] on container server");
    expect(verdictOf(`${CONTAINER}.securityContext.capabilities.add`, ["NET_BIND_SERVICE", "NET_RAW"])?.verdict).toBe("REVERT");
  });

  it("ignores non-array capabilities values and paths outside the pod template", () => {
    expect(verdictOf(`${CONTAINER}.securityContext.capabilities.add`, "SYS_ADMIN")).toBeNull();
    expect(verdictOf("spec.hostNetwork", true)).toBeNull();
  });

  it("names pod-level fields without a container and covers init containers", () => {
    const v = verdictOf("spec.template.spec.initContainers[name=init].securityContext.privileged", true);
    expect(v?.detail).toBe("privileged: true on container init");
    expect(verdictOf("spec.template.spec.containers[0].securityContext.privileged", true)?.detail).toBe("privileged: true on container 0");
    expect(verdictOf("spec.template.spec.securityContext.privileged", true)?.detail).toBe("privileged: true");
  });

  it("joins several findings", () => {
    const c = caseOf([change("spec.template.spec.hostPID", true), change("spec.template.spec.hostIPC", true)]);
    expect(preVerdict(c)?.detail).toBe("hostPID: true; hostIPC: true");
  });
});

describe("plaintext-secret", () => {
  const env = (name: string) => `${CONTAINER}.env[name=${name}].value`;
  const verdictOf = (path: string, live: unknown, kind: FieldChange["change"] = "added") =>
    preVerdict(caseOf([change(path, live, { change: kind })]));

  it.each(["DB_PASSWORD", "api_key", "APIKEY", "PRIVATE_KEY", "privatekey", "AWS_SECRET_ACCESS_KEY", "DB_PASSWD", "CREDENTIAL", "GH_CREDENTIALS"])(
    "flags %s",
    (name) => {
      expect(verdictOf(env(name), "hunter2")).toMatchObject({ verdict: "REVERT", rule: "plaintext-secret", detail: `env ${name} holds a literal secret` });
    },
  );

  it("flags changed values too", () => {
    expect(verdictOf(env("MY_TOKEN"), "x", "changed")?.rule).toBe("plaintext-secret");
  });

  it("ignores harmless names, removed values and non-string values", () => {
    expect(verdictOf(env("LOG_LEVEL"), "debug")).toBeNull();
    expect(verdictOf(env("MY_TOKEN"), "x", "removed")).toBeNull();
    expect(verdictOf(env("MY_TOKEN"), { secretKeyRef: {} })).toBeNull();
    expect(verdictOf(`${CONTAINER}.env[name=MY_TOKEN].valueFrom.secretKeyRef.name`, "s")).toBeNull();
  });

  it("never includes the secret value in detail", () => {
    expect(verdictOf(env("MY_TOKEN"), "s3cr3t-value")?.detail).not.toContain("s3cr3t-value");
  });
});
