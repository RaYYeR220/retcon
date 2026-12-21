import { describe, expect, it } from "vitest";
import { buildCases, caseIdOf, parseDesired, refOf, WATCHED_KINDS } from "../../src/domain/cases.ts";
import { allDesired, allLive } from "./helpers.ts";

const NOW = "2026-12-21T10:00:00Z";
const nameOf = (o: any) => o.metadata.name;

describe("parseDesired", () => {
  it("parses multi-document YAML, skips empty docs and defaults the namespace", () => {
    const docs = parseDesired("---\nkind: A\nmetadata:\n  name: a\n---\n---\nkind: B\nmetadata:\n  name: b\n  namespace: other\n") as any[];
    expect(docs.map((d) => d.metadata.namespace)).toEqual(["boutique", "other"]);
  });

  it("accepts a custom default namespace and creates metadata when absent", () => {
    const docs = parseDesired("kind: A\n", "ns") as any[];
    expect(docs[0].metadata.namespace).toBe("ns");
  });
});

describe("refOf and caseIdOf", () => {
  it("builds a ref with empty namespace default", () => {
    expect(refOf({ apiVersion: "v1", kind: "Namespace", metadata: { name: "x" } })).toEqual({ apiVersion: "v1", kind: "Namespace", namespace: "", name: "x" });
  });

  it("is deterministic, order independent and sensitive to manager and values", () => {
    const ref = refOf({ apiVersion: "v1", kind: "Service", metadata: { name: "x", namespace: "n" } });
    const c = (path: string, live: unknown) => ({ path, desired: 1, live, change: "changed" as const, manager: "m", operation: "Update", subresource: null, time: null });
    const a = [c("spec.a", 1), c("spec.b", 2)];
    const id = caseIdOf(ref, "m", a);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(caseIdOf(ref, "m", [...a].reverse())).toBe(id);
    expect(caseIdOf(ref, "other", a)).not.toBe(id);
    expect(caseIdOf(ref, null, a)).not.toBe(id);
    expect(caseIdOf(ref, "m", [c("spec.a", 9), c("spec.b", 2)])).not.toBe(id);
  });
});

describe("buildCases on real fixtures", () => {
  const desired = allDesired();
  const live = allLive();

  it("watches the documented kinds", () => {
    expect(WATCHED_KINDS).toEqual(["Deployment", "Service", "ServiceAccount", "HorizontalPodAutoscaler"]);
  });

  it("finds 5 drift cases and 1 extra HPA", () => {
    const cases = buildCases(desired, live, "sha", NOW);
    const drift = cases.filter((c) => c.kind === "drift");
    expect(drift.map((c) => c.ref.name).sort()).toEqual(["cartservice", "currencyservice", "emailservice", "paymentservice", "shippingservice"]);
    expect(drift.every((c) => c.ref.kind === "Deployment" && c.changes.length > 0)).toBe(true);
    const extra = cases.filter((c) => c.kind === "extra");
    expect(extra).toHaveLength(1);
    expect(extra[0].ref).toMatchObject({ kind: "HorizontalPodAutoscaler", name: "frontend" });
    expect(cases.filter((c) => c.kind === "missing")).toHaveLength(0);
    expect(cases).toHaveLength(6);
  });

  it("sets metadata, sorts by caseId and is stable", () => {
    const a = buildCases(desired, live, "sha", NOW);
    const b = buildCases(desired, live, "sha", NOW);
    expect(a.map((c) => c.caseId)).toEqual(b.map((c) => c.caseId));
    expect(a.map((c) => c.caseId)).toEqual([...a.map((c) => c.caseId)].sort());
    expect(a.every((c) => c.gitSha === "sha" && c.firstSeen === NOW && c.lastSeen === NOW)).toBe(true);
  });

  it("reports a missing case when the live Deployment is gone", () => {
    const without = live.filter((o: any) => !(o.kind === "Deployment" && nameOf(o) === "cartservice"));
    const cases = buildCases(desired, without, "sha", NOW);
    const missing = cases.filter((c) => c.kind === "missing");
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ changes: [], ref: { kind: "Deployment", name: "cartservice" } });
    expect(missing[0].caseId).toBe(caseIdOf(missing[0].ref, "missing", []));
  });

  it("reports an extra case for an unmanaged live Deployment", () => {
    const shell = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "debug-shell", namespace: "boutique", managedFields: [{ manager: "kubectl-create", operation: "Update", fieldsV1: {} }] }, spec: {} };
    const cases = buildCases(desired, [...live, shell], "sha", NOW);
    expect(cases.filter((c) => c.kind === "extra").map((c) => c.ref.name).sort()).toEqual(["debug-shell", "frontend"]);
  });

  it("does not flag live objects owned by argocd or a controller, nor unwatched kinds", () => {
    const base = { apiVersion: "apps/v1", kind: "Deployment", spec: {} };
    const argo = { ...base, metadata: { name: "a", namespace: "boutique", managedFields: [{ manager: "argocd-controller", operation: "Apply" }] } };
    const owned = { ...base, metadata: { name: "b", namespace: "boutique", ownerReferences: [{ kind: "X" }] } };
    const pod = { apiVersion: "v1", kind: "Pod", metadata: { name: "c", namespace: "boutique" } };
    expect(buildCases([], [argo, owned, pod], "sha", NOW)).toEqual([]);
  });

  it("never flags an object without managedFields, such as the default service account", () => {
    const sa = { apiVersion: "v1", kind: "ServiceAccount", metadata: { name: "default", namespace: "boutique" } };
    expect(buildCases([], [sa], "sha", NOW)).toEqual([]);
  });

  it("flags a Deployment created with kubectl create but not one made only by controllers", () => {
    const make = (name: string, manager: string) => ({ apiVersion: "apps/v1", kind: "Deployment", metadata: { name, namespace: "boutique", managedFields: [{ manager, operation: "Update" }] }, spec: {} });
    const created = make("made-by-hand", "kubectl-create");
    const controllers = [make("c1", "kube-controller-manager"), make("c2", "cert-controller"), make("c3", "prometheus-operator"), make("c4", "kube-scheduler"), make("c5", "kube-apiserver"), make("c6", "retcon")];
    const cases = buildCases([], [created, ...controllers], "sha", NOW);
    expect(cases.map((c) => [c.kind, c.ref.name])).toEqual([["extra", "made-by-hand"]]);
  });

  it("groups changes by manager, with null manager as its own group", () => {
    const d = { apiVersion: "v1", kind: "Service", metadata: { name: "s", namespace: "n" }, spec: { a: 1, b: 1, c: 1 } };
    const l = {
      apiVersion: "v1", kind: "Service",
      metadata: { name: "s", namespace: "n", managedFields: [{ manager: "x", operation: "Update", fieldsV1: { "f:spec": { "f:a": {} } } }, { manager: "y", operation: "Update", fieldsV1: { "f:spec": { "f:b": {} } } }] },
      spec: { a: 2, b: 2, c: 2 },
    };
    const cases = buildCases([d], [l], "sha", NOW);
    expect(cases).toHaveLength(3);
    expect(cases.every((c) => c.kind === "drift" && c.changes.length === 1)).toBe(true);
  });

  it("ignores desired objects of unwatched kinds", () => {
    expect(buildCases([{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "x", namespace: "n" } }], [], "sha", NOW)).toEqual([]);
  });
});
