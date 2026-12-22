import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { revert, revertOps, verify } from "../../src/crew/reconciler.ts";
import { buildCases } from "../../src/domain/cases.ts";
import type { DriftCase, FieldChange, ResourceRef } from "../../src/domain/types.ts";
import { EffectsLedger } from "../../src/durability/effects.ts";
import type { ArgoStatus, ClusterPort, PatchOp, PodStatus } from "../../src/ports/cluster.ts";
import type { GitHostPort } from "../../src/ports/githost.ts";
import { allDesired, allLive, liveObj } from "../domain/helpers.ts";
import { fakeClock, testLog, tmpDir } from "./fakes.ts";

const NOW = "2026-12-21T10:00:00Z";
const SHA = "1234567890abcdef";
const desiredAll = allDesired() as Record<string, any>[];
const cases = buildCases(desiredAll, allLive(), SHA, NOW);
const caseFor = (name: string): DriftCase => cases.find((c) => c.ref.name === name && c.kind === "drift")!;
const desiredFor = (name: string) => desiredAll.find((d) => d.kind === "Deployment" && d.metadata.name === name)!;
const liveFor = (name: string) => liveObj(`deploy-${name}.json`);
const hpa = (name: string): ResourceRef => ({ apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name });

describe("revertOps", () => {
  it("removes privileged and replaces allowPrivilegeEscalation using the container index", () => {
    const ops = revertOps(desiredFor("shippingservice"), liveFor("shippingservice"), caseFor("shippingservice"));
    const base = "/spec/template/spec/containers/0/securityContext";
    expect(ops).toEqual([
      { op: "replace", path: `${base}/allowPrivilegeEscalation`, value: false },
      { op: "replace", path: `${base}/privileged`, value: false },
    ]);
  });

  it("replaces the cartservice memory limit with Git's value", () => {
    expect(revertOps(desiredFor("cartservice"), liveFor("cartservice"), caseFor("cartservice"))).toEqual([
      { op: "replace", path: "/spec/template/spec/containers/0/resources/limits/memory", value: "128Mi" },
    ]);
  });

  it("removes a whole added env entry once, by its array index", () => {
    expect(revertOps(desiredFor("paymentservice"), liveFor("paymentservice"), caseFor("paymentservice"))).toEqual([
      { op: "remove", path: "/spec/template/spec/containers/0/env/2" },
    ]);
  });

  it("removes an added field that has siblings by its own pointer", () => {
    const live = { spec: { a: { x: 1, y: 2 } } };
    const c = fakeCase([change("spec.a.y", "added", undefined, 2)]);
    expect(revertOps({ spec: { a: { x: 1 } } }, live, c)).toEqual([{ op: "remove", path: "/spec/a/y" }]);
  });

  it("removes several added array items from the highest index down", () => {
    const live = { spec: { list: [{ name: "a", v: 1 }, { name: "b", v: 2 }, { name: "c", v: 3 }] } };
    const c = fakeCase([change("spec.list[name=a].name", "added", undefined, "a"), change("spec.list[name=a].v", "added", undefined, 1), change("spec.list[name=c].name", "added", undefined, "c"), change("spec.list[name=c].v", "added", undefined, 3)]);
    expect(revertOps({ spec: { list: [{ name: "b", v: 2 }] } }, live, c).map((o) => o.path)).toEqual(["/spec/list/2", "/spec/list/0"]);
  });

  it("does not touch spec.replicas when the case's ref is an HPA target", () => {
    const c = caseFor("emailservice");
    expect(c.changes.map((x) => x.path)).toEqual(["spec.replicas"]);
    expect(revertOps(desiredFor("emailservice"), liveFor("emailservice"), c, [hpa("emailservice")])).toEqual([]);
    expect(revertOps(desiredFor("emailservice"), liveFor("emailservice"), c)).toEqual([{ op: "replace", path: "/spec/replicas", value: 1 }]);
  });

  it("adds back a removed field, creating missing parents, and escapes pointer characters", () => {
    const desired = { spec: { a: { b: 1 }, "x/y": { "m~n": 5 } } };
    const live = { spec: {} };
    const c = fakeCase([change("spec.a.b", "removed", 1, undefined), change("spec.x/y.m~n", "removed", 5, undefined)]);
    expect(revertOps(desired, live, c)).toEqual([
      { op: "add", path: "/spec/a", value: { b: 1 } },
      { op: "add", path: "/spec/x~1y", value: { "m~n": 5 } },
    ]);
  });

  it("adds back a missing list element and a missing field inside an existing element", () => {
    const desired = { spec: { list: [{ name: "a", v: 1 }, { name: "b", v: 2 }] } };
    const live = { spec: { list: [{ name: "a" }] } };
    const c = fakeCase([change("spec.list[name=a].v", "removed", 1, undefined), change("spec.list[name=b].name", "removed", "b", undefined), change("spec.list[name=b].v", "removed", 2, undefined)]);
    expect(revertOps(desired, live, c)).toEqual([
      { op: "add", path: "/spec/list/0/v", value: 1 },
      { op: "add", path: "/spec/list/-", value: { name: "b" } },
      { op: "add", path: "/spec/list/1/v", value: 2 },
    ]);
  });

  it("handles positional list selectors and keys that contain dots", () => {
    const desired = { spec: { ports: [{ p: 1 }], "a.b": { c: 1 } } };
    const live = { spec: { ports: [{ p: 9 }], "a.b": { c: 2 } } };
    const c = fakeCase([change("spec.ports[0].p", "changed", 1, 9), change("spec.a.b.c", "changed", 1, 2)]);
    expect(revertOps(desired, live, c)).toEqual([
      { op: "replace", path: "/spec/ports/0/p", value: 1 },
      { op: "replace", path: "/spec/a.b/c", value: 1 },
    ]);
  });

  it("never touches paths outside the case", () => {
    const ops = revertOps(desiredFor("shippingservice"), liveFor("shippingservice"), caseFor("shippingservice"));
    expect(ops.every((o) => o.path.includes("securityContext"))).toBe(true);
  });
});

function change(path: string, kind: FieldChange["change"], desired: unknown, live: unknown): FieldChange {
  return { path, desired, live, change: kind, manager: null, operation: null, subresource: null, time: null };
}

function fakeCase(changes: FieldChange[], kind: DriftCase["kind"] = "drift"): DriftCase {
  return { caseId: "c1", ref: hpa("x"), changes, kind, gitSha: SHA, firstSeen: NOW, lastSeen: NOW };
}

type SyncCall = { namespace: string; app: string; revision: string; resources: ResourceRef[] };
type FakeCluster = { cluster: ClusterPort; patches: { ref: ResourceRef; ops: PatchOp[] }[]; applied: Record<string, any>[]; refreshes: number; syncs: SyncCall[] };

function fakeCluster(opts: { live?: Record<string, any> | null; revisions?: string[]; pods?: PodStatus[][] } = {}): FakeCluster {
  const out: FakeCluster = { patches: [], applied: [], refreshes: 0, syncs: [], cluster: undefined as unknown as ClusterPort };
  let status = 0;
  let podCall = 0;
  out.cluster = {
    get: async () => opts.live ?? null,
    rollouts: async () => [],
    usage: async () => [],
    patch: async (ref: ResourceRef, ops: PatchOp[]) => void out.patches.push({ ref, ops }),
    apply: async (obj: Record<string, any>) => void out.applied.push(obj),
    argoRefresh: async () => void out.refreshes++,
    argoSync: async (namespace: string, app: string, revision: string, resources: ResourceRef[]) => void out.syncs.push({ namespace, app, revision, resources }),
    argoStatus: async (): Promise<ArgoStatus> => {
      const revs = opts.revisions ?? [];
      return { revision: revs[Math.min(status++, revs.length - 1)] ?? "", sync: "Synced", health: "Healthy" };
    },
    pods: async () => (opts.pods ?? [[], []])[Math.min(podCall++, (opts.pods ?? [[], []]).length - 1)],
  } as unknown as ClusterPort;
  return out;
}

const githost = (docs: Record<string, any>[]): GitHostPort => ({ renderDesired: async () => docs }) as unknown as GitHostPort;

describe("revert", () => {
  it("patches only the case's paths, once across ledger instances", async () => {
    const dir = tmpDir("retcon-rev-");
    const file = join(dir, "fx.jsonl");
    const fake = fakeCluster({ live: liveFor("cartservice") });
    const c = caseFor("cartservice");
    const mk = () => ({ cluster: fake.cluster, githost: githost(desiredAll), ledger: new EffectsLedger(file), log: testLog(dir), hpaTargets: [] });
    expect(await revert(c, mk())).toEqual({ ops: 1, replayed: false });
    expect(await revert(c, mk())).toEqual({ ops: 1, replayed: true });
    expect(fake.patches).toHaveLength(1);
    expect(fake.patches[0].ops[0]).toMatchObject({ op: "replace", value: "128Mi" });
    expect(readFileSync(join(dir, "night-test.log"), "utf8")).toContain("reconciler   reverted 1 field(s) on Deployment/cartservice to Git @ 1234567");
  });

  it("does not patch when every op is excluded", async () => {
    const dir = tmpDir("retcon-rev-");
    const fake = fakeCluster({ live: liveFor("emailservice") });
    const res = await revert(caseFor("emailservice"), { cluster: fake.cluster, githost: githost(desiredAll), ledger: new EffectsLedger(join(dir, "fx.jsonl")), log: testLog(dir), hpaTargets: [hpa("emailservice")] });
    expect(res.ops).toBe(0);
    expect(fake.patches).toEqual([]);
  });

  it("applies the desired object when the resource is missing", async () => {
    const dir = tmpDir("retcon-rev-");
    const fake = fakeCluster();
    const c = { ...fakeCase([], "missing"), ref: hpa("cartservice") };
    const res = await revert(c, { cluster: fake.cluster, githost: githost(desiredAll), ledger: new EffectsLedger(join(dir, "fx.jsonl")), log: testLog(dir), hpaTargets: [] });
    expect(res.ops).toBe(1);
    expect(fake.applied[0].metadata.name).toBe("cartservice");
  });

  it("fails when the object is not rendered or is gone from the cluster", async () => {
    const dir = tmpDir("retcon-rev-");
    const deps = (fake: FakeCluster, docs: Record<string, any>[]) => ({ cluster: fake.cluster, githost: githost(docs), ledger: new EffectsLedger(join(dir, `${Math.random()}.jsonl`)), log: testLog(dir), hpaTargets: [] });
    await expect(revert(caseFor("cartservice"), deps(fakeCluster(), []))).rejects.toThrow("not rendered");
    await expect(revert(caseFor("cartservice"), deps(fakeCluster({ live: null }), desiredAll))).rejects.toThrow("gone from the cluster");
  });
});

const pod = (restarts: number, ready = true): PodStatus => ({ name: "p", ready, restarts, lastTermination: null, imageIDs: [], startedAt: null });
const fast = { settleMs: 120_000, syncTimeoutMs: 60_000, pollMs: 10_000 };

describe("verify", () => {
  it("merge: converges once Argo reaches the merge sha on the 3rd poll, with steady restarts", async () => {
    const dir = tmpDir("retcon-ver-");
    const clock = fakeClock();
    const live = structuredClone(liveFor("cartservice"));
    live.spec.template.spec.containers[0].resources.limits.memory = "128Mi";
    const fake = fakeCluster({ live, revisions: ["old", "old", "merge1"], pods: [[pod(1)], [pod(1)]] });
    const res = await verify(caseFor("cartservice"), { kind: "merge", mergeSha: "merge1" }, { cluster: fake.cluster, githost: githost(desiredAll), clock, log: testLog(dir), argo: { namespace: "argocd", app: "boutique" } }, fast);
    expect(res).toMatchObject({ converged: true, healthy: true, restartsBefore: 1, restartsAfter: 1 });
    expect(fake.refreshes).toBe(1);
    expect(fake.syncs).toEqual([{ namespace: "argocd", app: "boutique", revision: "merge1", resources: [caseFor("cartservice").ref] }]);
    expect(clock.elapsed()).toBe(2 * 10_000 + 120_000);
    expect(readFileSync(join(dir, "night-test.log"), "utf8")).toContain("verify Deployment/cartservice: converged to Git; healthy; restarts 1 → 1");
  });

  it("merge: is not converged when Argo never reaches the merge sha", async () => {
    const clock = fakeClock();
    const fake = fakeCluster({ live: liveFor("cartservice"), revisions: ["old"], pods: [[pod(0)]] });
    const res = await verify(caseFor("cartservice"), { kind: "merge", mergeSha: "merge1" }, { cluster: fake.cluster, githost: githost(desiredAll), clock, log: testLog(tmpDir("retcon-ver-")), argo: { namespace: "argocd", app: "boutique" } }, fast);
    expect(res.converged).toBe(false);
    expect(res.detail).toContain("Argo CD revision");
    expect(fake.syncs).toHaveLength(1);
  });

  it("merge: gives up waiting for the revision after 90 s even with a longer sync timeout", async () => {
    const clock = fakeClock();
    const fake = fakeCluster({ live: liveFor("cartservice"), revisions: ["old"], pods: [[pod(0)]] });
    const long = { settleMs: 0, syncTimeoutMs: 600_000, pollMs: 10_000 };
    await verify(caseFor("cartservice"), { kind: "merge", mergeSha: "merge1" }, { cluster: fake.cluster, githost: githost(desiredAll), clock, log: testLog(tmpDir("retcon-ver-")), argo: { namespace: "argocd", app: "boutique" } }, long);
    expect(clock.elapsed()).toBe(90_000);
  });

  it("merge: requests the sync once across verifies when a ledger is supplied", async () => {
    const dir = tmpDir("retcon-ver-");
    const file = join(dir, "fx.jsonl");
    const fake = fakeCluster({ live: liveFor("cartservice"), revisions: ["merge1"], pods: [[pod(0)]] });
    const run = () => verify(caseFor("cartservice"), { kind: "merge", mergeSha: "merge1" }, { cluster: fake.cluster, githost: githost(desiredAll), clock: fakeClock(), log: testLog(dir), argo: { namespace: "argocd", app: "boutique" }, ledger: new EffectsLedger(file) }, fast);
    await run();
    await run();
    expect(fake.syncs).toHaveLength(1);
  });

  it("revert: reports live values that still differ from Git and unhealthy pods", async () => {
    const clock = fakeClock();
    const fake = fakeCluster({ live: liveFor("cartservice"), pods: [[pod(0)], [pod(2, false)]] });
    const res = await verify(caseFor("cartservice"), { kind: "revert" }, { cluster: fake.cluster, githost: githost(desiredAll), clock, log: testLog(tmpDir("retcon-ver-")), argo: { namespace: "argocd", app: "boutique" } }, fast);
    expect(res).toMatchObject({ converged: false, healthy: false, restartsBefore: 0, restartsAfter: 2 });
    expect(res.detail).toContain("spec.template.spec.containers[name=server].resources.limits.memory");
    expect(fake.refreshes).toBe(0);
    expect(fake.syncs).toEqual([]);
  });

  it("revert: converges when added fields are gone and HPA-owned replicas are ignored", async () => {
    const live = structuredClone(liveFor("emailservice"));
    const fake = fakeCluster({ live, pods: [[pod(0)], [pod(0)]] });
    const deps = { cluster: fake.cluster, githost: githost(desiredAll), clock: fakeClock(), log: testLog(tmpDir("retcon-ver-")), argo: { namespace: "argocd", app: "boutique" } };
    expect((await verify(caseFor("emailservice"), { kind: "revert" }, { ...deps, hpaTargets: [hpa("emailservice")] }, fast)).converged).toBe(true);
    delete live.spec.replicas;
    expect((await verify(caseFor("emailservice"), { kind: "revert" }, deps, fast)).converged).toBe(true);
  });

  it("revert: is not converged when the object is gone", async () => {
    const fake = fakeCluster({ live: null });
    const res = await verify(caseFor("cartservice"), { kind: "revert" }, { cluster: fake.cluster, githost: githost(desiredAll), clock: fakeClock(), log: testLog(tmpDir("retcon-ver-")), argo: { namespace: "a", app: "b" } }, fast);
    expect(res.converged).toBe(false);
  });
});
