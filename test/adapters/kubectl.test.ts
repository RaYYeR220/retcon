import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KubectlError, kubectlCluster } from "../../src/adapters/kubectl.ts";
import type { ResourceRef } from "../../src/domain/types.ts";
import { fakeExec, ok } from "./fake-exec.ts";

const ref: ResourceRef = { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "adservice" };
const podsFixture = JSON.parse(readFileSync("test/fixtures/runtime/pods.json", "utf8"));
const deploy = { spec: { selector: { matchLabels: { app: "adservice", tier: "x" } } } };

describe("kubectlCluster", () => {
  it("listLive requests managed fields per namespace and returns items", async () => {
    const { exec, calls } = fakeExec(() => ok({ items: [{ kind: "Deployment" }] }));
    const items = await kubectlCluster(exec, { context: "kind-demo" }).listLive(["a", "b"], ["deploy", "svc"]);
    expect(items).toHaveLength(2);
    expect(calls[0].cmd).toBe("kubectl");
    expect(calls[0].args).toEqual(["--context", "kind-demo", "get", "deploy,svc", "-n", "a", "-o", "json", "--show-managed-fields"]);
    expect(calls[1].args).toContain("b");
  });

  it("listLive tolerates a list without items", async () => {
    const { exec } = fakeExec(() => ok({}));
    expect(await kubectlCluster(exec, { bin: "k" }).listLive(["a"], ["deploy"])).toEqual([]);
  });

  it("get returns the object and uses kind/name", async () => {
    const { exec, calls } = fakeExec(() => ok({ kind: "Deployment" }));
    expect(await kubectlCluster(exec).get(ref)).toEqual({ kind: "Deployment" });
    expect(calls[0].args).toEqual(["get", "Deployment/adservice", "-n", "boutique", "-o", "json", "--show-managed-fields"]);
  });

  it("get maps NotFound to null and throws on other failures", async () => {
    const nf = fakeExec(() => ({ code: 1, stderr: 'Error from server (NotFound): deployments "x" not found' }));
    expect(await kubectlCluster(nf.exec).get(ref)).toBeNull();
    const bad = fakeExec(() => ({ code: 1, stderr: "connection refused" }));
    const err = await kubectlCluster(bad.exec).get(ref).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KubectlError);
    expect((err as KubectlError).stderr).toBe("connection refused");
    expect((err as KubectlError).command).toContain("kubectl get Deployment/adservice");
  });

  it("json queries throw KubectlError on NotFound too", async () => {
    const { exec } = fakeExec(() => ({ code: 1, stderr: "NotFound" }));
    await expect(kubectlCluster(exec).hpaTargets("boutique")).rejects.toBeInstanceOf(KubectlError);
  });

  it("events merges own and pod events sorted by lastTimestamp", async () => {
    const own = { items: [{ metadata: { uid: "1" }, lastTimestamp: "2026-01-02T00:00:00Z", involvedObject: { name: "adservice" } }] };
    const all = {
      items: [
        { metadata: { uid: "2" }, lastTimestamp: "2026-01-01T00:00:00Z", involvedObject: { name: "adservice-abc-123" } },
        { metadata: { uid: "3" }, lastTimestamp: "2026-01-03T00:00:00Z", involvedObject: { name: "adservice2-abc" } },
        { metadata: { uid: "1" }, lastTimestamp: "2026-01-02T00:00:00Z", involvedObject: { name: "adservice-dup" } },
        { metadata: { name: "n" }, involvedObject: {} },
      ],
    };
    const { exec, calls } = fakeExec((c) => ok(c.args.includes("--field-selector") ? own : all));
    const events = await kubectlCluster(exec).events(ref);
    expect(events.map((e) => e.metadata.uid)).toEqual([2, 1].map(String));
    expect(calls[0].args).toContain("involvedObject.name=adservice");
  });

  it("pods maps the OOMKilled termination", async () => {
    const list = structuredClone(podsFixture);
    const pod = list.items.find((p: any) => p.metadata.name.startsWith("adservice"));
    const cs = pod.status.containerStatuses[0];
    cs.restartCount = 3;
    cs.lastState = { terminated: { reason: "OOMKilled", finishedAt: "2026-12-21T10:00:00Z" } };
    pod.status.containerStatuses.push({ name: "side", ready: false, restartCount: 1, imageID: "img2", lastState: { terminated: { reason: "Error", finishedAt: "2026-12-21T09:00:00Z" } } });
    const { exec, calls } = fakeExec((c) => (c.args[1] === "Deployment/adservice" ? ok(deploy) : ok(list)));
    const [status] = (await kubectlCluster(exec).pods(ref)).filter((p) => p.name === pod.metadata.name);
    expect(calls[1].args).toContain("app=adservice,tier=x");
    expect(status.lastTermination).toEqual({ reason: "OOMKilled", finishedAt: "2026-12-21T10:00:00Z" });
    expect(status.restarts).toBe(4);
    expect(status.ready).toBe(false);
    expect(status.imageIDs).toHaveLength(2);
    expect(status.imageIDs[1]).toBe("img2");
  });

  it("rollouts lists the ReplicaSets newest first with resources, image and revision", async () => {
    const rs = (name: string, createdAt: string, revision: string | undefined, container: unknown) => ({
      metadata: { name, creationTimestamp: createdAt, ...(revision ? { annotations: { "deployment.kubernetes.io/revision": revision } } : {}) },
      spec: { template: { spec: { containers: container ? [container] : [] } } },
    });
    const list = {
      items: [
        rs("adservice-old", "2026-12-20T09:00:00Z", "3", { image: "ad:v1", resources: { limits: { memory: "128Mi" } } }),
        rs("adservice-new", "2026-12-21T02:30:00Z", "4", { image: "ad:v1", resources: {} }),
        rs("adservice-bare", "2026-12-19T09:00:00Z", undefined, null),
      ],
    };
    const { exec, calls } = fakeExec((c) => (c.args[1] === "Deployment/adservice" ? ok(deploy) : ok(list)));
    const out = await kubectlCluster(exec).rollouts(ref);
    expect(calls[1].args).toEqual(["get", "rs", "-n", "boutique", "-l", "app=adservice,tier=x", "-o", "json"]);
    expect(out.map((r) => r.name)).toEqual(["adservice-new", "adservice-old", "adservice-bare"]);
    expect(out[0]).toEqual({ name: "adservice-new", createdAt: "2026-12-21T02:30:00Z", revision: "4", resources: {}, image: "ad:v1" });
    expect(out[1].resources).toEqual({ limits: { memory: "128Mi" } });
    expect(out[2]).toEqual({ name: "adservice-bare", createdAt: "2026-12-19T09:00:00Z", revision: null, resources: null, image: null });
  });

  it("rollouts returns [] for a missing deployment or a list without items", async () => {
    const missing = fakeExec(() => ({ code: 1, stderr: "NotFound" }));
    expect(await kubectlCluster(missing.exec).rollouts(ref)).toEqual([]);
    const empty = fakeExec((c) => (c.args[1] === "Deployment/adservice" ? ok(deploy) : ok({})));
    expect(await kubectlCluster(empty.exec).rollouts(ref)).toEqual([]);
  });

  it("pods reports a healthy pod with start time and no termination", async () => {
    const list = {
      items: [{ metadata: { name: "p" }, status: { containerStatuses: [{ ready: true, restartCount: 0, imageID: "i", lastState: {}, state: { running: { startedAt: "2026-12-21T09:27:03Z" } } }] } }, { metadata: {} }],
    };
    const { exec } = fakeExec((c) => (c.args[1] === "Deployment/adservice" ? ok(deploy) : ok(list)));
    const pods = await kubectlCluster(exec).pods(ref);
    expect(pods[0]).toEqual({ name: "p", ready: true, restarts: 0, lastTermination: null, imageIDs: ["i"], startedAt: "2026-12-21T09:27:03Z" });
    expect(pods[1].ready).toBe(false);
  });

  it("pods returns [] when the deployment is missing or has no selector", async () => {
    const missing = fakeExec(() => ({ code: 1, stderr: "NotFound" }));
    expect(await kubectlCluster(missing.exec).pods(ref)).toEqual([]);
    const none = fakeExec(() => ok({ spec: {} }));
    expect(await kubectlCluster(none.exec).pods(ref)).toEqual([]);
  });

  it("usage parses the metrics API quantities of the Deployment's pods", async () => {
    const metrics = {
      kind: "PodMetricsList",
      apiVersion: "metrics.k8s.io/v1beta1",
      items: [
        { metadata: { name: "adservice-7d9f-abc", namespace: "boutique" }, timestamp: "2026-12-21T02:11:00Z", window: "15s", containers: [{ name: "server", usage: { cpu: "1234567n", memory: "43520Ki" } }, { name: "side", usage: { cpu: "250m", memory: "12Mi" } }] },
        { metadata: { name: "adservice-7d9f-def" }, containers: [{ name: "server", usage: { cpu: "0", memory: "2Gi" } }, { name: "odd", usage: { cpu: "x" } }] },
      ],
    };
    const { exec, calls } = fakeExec((c) => (c.args[1] === "Deployment/adservice" ? ok(deploy) : ok(metrics)));
    const out = await kubectlCluster(exec).usage(ref);
    expect(calls[1].args).toEqual(["get", "--raw", "/apis/metrics.k8s.io/v1beta1/namespaces/boutique/pods?labelSelector=app%3Dadservice%2Ctier%3Dx"]);
    expect(out).toEqual([
      { pod: "adservice-7d9f-abc", container: "server", memoryMi: 42.5, cpuMilli: 1.2 },
      { pod: "adservice-7d9f-abc", container: "side", memoryMi: 12, cpuMilli: 250 },
      { pod: "adservice-7d9f-def", container: "server", memoryMi: 2048, cpuMilli: 0 },
      { pod: "adservice-7d9f-def", container: "odd", memoryMi: 0, cpuMilli: 0 },
    ]);
  });

  it("usage returns [] on any error or without a selector", async () => {
    const missing = fakeExec(() => ({ code: 1, stderr: "NotFound" }));
    expect(await kubectlCluster(missing.exec).usage(ref)).toEqual([]);
    const noMetrics = fakeExec((c) => (c.args[1] === "Deployment/adservice" ? ok(deploy) : { code: 1, stderr: "the server could not find the requested resource" }));
    expect(await kubectlCluster(noMetrics.exec).usage(ref)).toEqual([]);
    const none = fakeExec(() => ok({ spec: {} }));
    expect(await kubectlCluster(none.exec).usage(ref)).toEqual([]);
  });

  it("patch uses json patch type and the retcon field manager", async () => {
    const { exec, calls } = fakeExec();
    const ops = [{ op: "replace" as const, path: "/spec/replicas", value: 2 }];
    await kubectlCluster(exec).patch(ref, ops);
    expect(calls[0].args).toEqual(["patch", "Deployment/adservice", "-n", "boutique", "--type=json", "--field-manager=retcon", "-p", JSON.stringify(ops)]);
  });

  it("apply sends the object on stdin with server-side apply", async () => {
    const { exec, calls } = fakeExec();
    await kubectlCluster(exec).apply({ kind: "ConfigMap" });
    expect(calls[0].args).toEqual(["apply", "--server-side", "--force-conflicts", "--field-manager=retcon", "-f", "-"]);
    expect(calls[0].opts?.input).toBe('{"kind":"ConfigMap"}');
  });

  it("hpaTargets maps scaleTargetRef into the namespace", async () => {
    const { exec } = fakeExec(() => ok({ items: [{ spec: { scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "frontend" } } }, { spec: {} }] }));
    expect(await kubectlCluster(exec).hpaTargets("boutique")).toEqual([{ apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "frontend" }]);
  });

  it("argoStatus reads sync and health, with defaults", async () => {
    const full = fakeExec(() => ok({ status: { sync: { revision: "abc", status: "Synced" }, health: { status: "Healthy" } } }));
    expect(await kubectlCluster(full.exec).argoStatus("argocd", "app")).toEqual({ revision: "abc", sync: "Synced", health: "Healthy" });
    const empty = fakeExec(() => ok({}));
    expect(await kubectlCluster(empty.exec).argoStatus("argocd", "app")).toEqual({ revision: "", sync: "Unknown", health: "Unknown" });
  });

  it("argoRefresh annotates the application", async () => {
    const { exec, calls } = fakeExec();
    await kubectlCluster(exec).argoRefresh("argocd", "app");
    expect(calls[0].args).toEqual(["annotate", "application", "app", "-n", "argocd", "argocd.argoproj.io/refresh=normal", "--overwrite"]);
  });

  it("argoSync patches the application with a sync operation limited to the given resources", async () => {
    const { exec, calls } = fakeExec();
    await kubectlCluster(exec).argoSync("argocd", "boutique", "abc123", [ref]);
    expect(calls[0].cmd).toBe("kubectl");
    expect(calls[0].args).toEqual(["-n", "argocd", "patch", "application", "boutique", "--type", "merge", "-p", calls[0].args[8]]);
    expect(JSON.parse(calls[0].args[8])).toEqual({
      operation: { initiatedBy: { username: "retcon" }, sync: { revision: "abc123", resources: [{ group: "apps", kind: "Deployment", name: "adservice", namespace: "boutique" }] } },
    });
    expect(calls[0].args[8]).toBe('{"operation":{"initiatedBy":{"username":"retcon"},"sync":{"revision":"abc123","resources":[{"group":"apps","kind":"Deployment","name":"adservice","namespace":"boutique"}]}}}');
  });

  it("argoSync uses an empty group for core resources and honours --context", async () => {
    const { exec, calls } = fakeExec();
    const core: ResourceRef = { apiVersion: "v1", kind: "ConfigMap", namespace: "boutique", name: "cfg" };
    await kubectlCluster(exec, { context: "kind-demo" }).argoSync("argocd", "boutique", "abc123", [core]);
    expect(calls[0].args.slice(0, 2)).toEqual(["--context", "kind-demo"]);
    expect(JSON.parse(calls[0].args[10]).operation.sync.resources).toEqual([{ group: "", kind: "ConfigMap", name: "cfg", namespace: "boutique" }]);
  });
});
