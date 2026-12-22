import { describe, expect, it } from "vitest";
import { diffResource, flatten } from "../../src/domain/diff.ts";
import { desiredDeployment, liveObj } from "./helpers.ts";

const diffOf = (svc: string) => diffResource(desiredDeployment(svc), liveObj(`deploy-${svc}.json`));

describe("flatten", () => {
  it("flattens objects, named lists, indexed lists and scalar lists", () => {
    const m = flatten({
      a: { b: 1 },
      containers: [{ name: "x", args: ["--a", "--b"], ports: [{ containerPort: 1 }, { containerPort: 2 }] }],
      empty: {},
    });
    expect(Object.fromEntries(m)).toEqual({
      "a.b": 1,
      "containers[name=x].name": "x",
      "containers[name=x].args": ["--a", "--b"],
      "containers[name=x].ports[0].containerPort": 1,
      "containers[name=x].ports[1].containerPort": 2,
      empty: {},
    });
  });

  it("applies a prefix and handles scalars and null", () => {
    expect(Object.fromEntries(flatten(5, "p"))).toEqual({ p: 5 });
    expect(Object.fromEntries(flatten({ a: null }, "p"))).toEqual({ "p.a": null });
    expect(flatten(undefined).size).toBe(0);
  });
});

describe("diffResource on real fixtures", () => {
  it("cartservice: one changed memory limit", () => {
    const changes = diffOf("cartservice");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      path: "spec.template.spec.containers[name=server].resources.limits.memory",
      desired: "128Mi",
      live: "160Mi",
      change: "changed",
      manager: "kubectl-set",
    });
  });

  it("currencyservice: image moved to another registry/project is drift", () => {
    const changes = diffOf("currencyservice");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      path: "spec.template.spec.containers[name=server].image",
      change: "changed",
      manager: "kubectl-set",
    });
  });

  it("emailservice: replicas set via scale subresource differ from the default of 1", () => {
    const changes = diffOf("emailservice");
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: "spec.replicas", change: "changed", desired: 1, live: 2, subresource: "scale" });
    expect(["kubectl", "kubectl.exe"]).toContain(changes[0].manager);
  });

  it("paymentservice: added DEBUG_TOKEN env value", () => {
    const changes = diffOf("paymentservice");
    expect(changes).toContainEqual(
      expect.objectContaining({
        path: "spec.template.spec.containers[name=server].env[name=DEBUG_TOKEN].value",
        change: "added",
        live: "abc123",
        manager: "kubectl-set",
      }),
    );
  });

  it("shippingservice: both securityContext flags flipped to true", () => {
    const changes = diffOf("shippingservice");
    const base = "spec.template.spec.containers[name=server].securityContext";
    expect(changes.map((c) => c.path)).toEqual([`${base}.allowPrivilegeEscalation`, `${base}.privileged`]);
    expect(changes[0]).toMatchObject({ change: "changed", desired: false, live: true, manager: "kubectl-patch" });
    expect(changes[1]).toMatchObject({ change: "changed", desired: false, live: true, manager: "kubectl-patch" });
  });

  it("images compare as full strings: a different registry is drift", () => {
    const desired = { spec: { image: "a.io/x/svc:v1" } };
    expect(diffResource(desired, { spec: { image: "a.io/x/svc:v1" } })).toEqual([]);
    expect(diffResource(desired, { spec: { image: "b.io/y/svc:v1" } })).toHaveLength(1);
    expect(diffResource(desired, { spec: { image: "a.io/x/svc:v2" } })).toHaveLength(1);
  });

  it("an image field owned by kubectl-set but equal to desired is touched, not drifted", () => {
    const live = {
      spec: { image: "a.io/x/svc:v1" },
      metadata: { managedFields: [{ manager: "kubectl-set", operation: "Update", fieldsV1: { "f:spec": { "f:image": {} } } }] },
    };
    expect(diffResource({ spec: { image: "a.io/x/svc:v1" } }, live)).toEqual([]);
  });

  it("a Deployment without spec.replicas in Git equals 1 live", () => {
    const live = (replicas: number) => ({ kind: "Deployment", spec: { replicas } });
    expect(diffResource({ kind: "Deployment", spec: {} }, live(1))).toEqual([]);
    const changes = diffResource({ kind: "Deployment", spec: { paused: false } }, { kind: "Deployment", spec: { paused: false, replicas: 3 } });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: "spec.replicas", change: "changed", desired: 1, live: 3 });
  });

  it("does not default replicas for other kinds or when Git sets it", () => {
    const managedFields = [{ manager: "someone", operation: "Update", fieldsV1: { "f:spec": { "f:replicas": {} } } }];
    const other = diffResource({ kind: "StatefulSet", spec: {} }, { kind: "StatefulSet", spec: { replicas: 3 }, metadata: { managedFields } });
    expect(other.map((c) => c.change)).toEqual(["added"]);
    expect(diffResource({ kind: "Deployment", spec: { replicas: 2 } }, { kind: "Deployment", spec: { replicas: 2 } })).toEqual([]);
  });

  it("adservice: no drift", () => {
    expect(diffOf("adservice")).toEqual([]);
  });
});

describe("diffResource on synthetic objects", () => {
  const owned = (manager: string, fieldsV1: Record<string, unknown>) => ({ manager, operation: "Update", time: "2026-01-01T00:00:00Z", fieldsV1 });

  it("reports removed leaves with an unknown owner, never the ancestor's manager", () => {
    const desired = { spec: { a: { b: 1 }, c: 2 } };
    const live = { spec: { c: 2 }, metadata: { managedFields: [owned("m", { "f:spec": { "f:a": { ".": {} } } })] } };
    const changes = diffResource(desired, live);
    expect(changes).toEqual([
      { path: "spec.a.b", desired: 1, live: undefined, change: "removed", manager: null, operation: null, subresource: null, time: null },
    ]);
  });

  it("attributes a removed memory limit to nobody even when argocd owns the ancestor", () => {
    const limits = (memory?: string) => ({ spec: { template: { spec: { containers: [{ name: "server", resources: { limits: { cpu: "1", ...(memory ? { memory } : {}) } } }] } } } });
    const live = { ...limits(), metadata: { managedFields: [owned("argocd-controller", { "f:spec": { "f:template": { "f:spec": { "f:containers": { "k:{\"name\":\"server\"}": { "f:resources": { "f:limits": { "f:cpu": {} } } } } } } } })] } };
    const changes = diffResource(limits("128Mi"), live);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: "spec.template.spec.containers[name=server].resources.limits.memory", change: "removed", desired: "128Mi", manager: null, operation: null, subresource: null, time: null });
  });

  it("uses null owner for removed leaves nobody owns", () => {
    const changes = diffResource({ spec: { a: 1 } }, { spec: {} });
    expect(changes[0]).toMatchObject({ change: "removed", manager: null, operation: null, subresource: null, time: null });
  });

  it("ignores live leaves owned only by system managers or nobody", () => {
    const live = {
      spec: { sys: 1, none: 2, mine: 3 },
      metadata: { managedFields: [owned("kubectl-client-side-apply", { "f:spec": { "f:sys": {} } }), owned("someone", { "f:spec": { "f:mine": {} } })] },
    };
    const changes = diffResource({ spec: {} }, live);
    expect(changes.map((c) => c.path)).toEqual(["spec.mine"]);
  });

  it("compares resource quantities by value and other values by deep equality", () => {
    const desired = { spec: { resources: { limits: { memory: "128Mi" } }, other: { x: "128Mi" } } };
    const live = { spec: { resources: { limits: { memory: "134217728" } }, other: { x: "134217728" } } };
    expect(diffResource(desired, live).map((c) => c.path)).toEqual(["spec.other.x"]);
  });

  it("compares scalar lists as one leaf and tolerates missing spec or managedFields", () => {
    expect(diffResource({ spec: { args: ["a"] } }, { spec: { args: ["a"] } })).toEqual([]);
    expect(diffResource({ spec: { args: ["a"] } }, { spec: { args: ["b"] } })).toHaveLength(1);
    expect(diffResource({}, {})).toEqual([]);
  });

  it("sorts by path", () => {
    const changes = diffResource({ spec: { b: 1, a: 1 } }, { spec: { b: 2, a: 2 } });
    expect(changes.map((c) => c.path)).toEqual(["spec.a", "spec.b"]);
  });
});
