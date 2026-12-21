import { describe, expect, it } from "vitest";
import { fieldsV1ToPaths, ownersOf, pickOwner, SYSTEM_MANAGERS } from "../../src/domain/managed-fields.ts";
import type { ManagedFieldsEntry, Owner } from "../../src/domain/managed-fields.ts";
import { liveObj } from "./helpers.ts";

function entries(file: string): ManagedFieldsEntry[] {
  return liveObj(file).metadata.managedFields;
}
const find = (es: ManagedFieldsEntry[], manager: string) => es.find((e) => e.manager === manager)!;
const owner = (manager: string, time: string | null): Owner => ({ manager, operation: "Update", subresource: null, time });

describe("fieldsV1ToPaths", () => {
  it("maps the cartservice kubectl-set entry to a single path", () => {
    const e = find(entries("deploy-cartservice.json"), "kubectl-set");
    expect(fieldsV1ToPaths(e.fieldsV1!)).toEqual(["spec.template.spec.containers[name=server].resources.limits.memory"]);
  });

  it("maps keyed list items for the paymentservice kubectl-set entry", () => {
    const e = find(entries("deploy-paymentservice.json"), "kubectl-set");
    expect(fieldsV1ToPaths(e.fieldsV1!)).toContain("spec.template.spec.containers[name=server].env[name=DEBUG_TOKEN].value");
  });

  it("handles multi-key, value and index selectors and the dot marker", () => {
    const paths = fieldsV1ToPaths({
      "f:a": { ".": {}, 'k:{"name":"x","port":80}': { "f:y": {} }, 'v:"s"': {}, "i:2": { "f:z": {} } },
    });
    expect(paths).toEqual(["a", "a[name=x,port=80].y", 'a[="s"]', "a[2].z"]);
  });

  it("returns nothing for an empty tree", () => {
    expect(fieldsV1ToPaths({})).toEqual([]);
  });
});

describe("ownersOf", () => {
  it("lists the scale-subresource entry as owner of spec.replicas", () => {
    const es = entries("deploy-emailservice.json");
    const owners = ownersOf("spec.replicas", es);
    expect(owners.map((o) => o.subresource)).toContain("scale");
  });

  it("matches ancestors and descendants at segment boundaries only", () => {
    const es: ManagedFieldsEntry[] = [
      { manager: "m", operation: "Update", fieldsV1: { "f:spec": { "f:abc": { "f:d": {} } } } },
    ];
    expect(ownersOf("spec.abc.d.e", es)).toHaveLength(1);
    expect(ownersOf("spec", es)).toHaveLength(1);
    expect(ownersOf("spec.ab", es)).toHaveLength(0);
    expect(ownersOf("spec.abc[name=x]", es)).toHaveLength(0);
    expect(ownersOf("spec.abc.d", es)[0]).toEqual({ manager: "m", operation: "Update", subresource: null, time: null });
  });

  it("treats a bracket continuation as a segment boundary", () => {
    const es: ManagedFieldsEntry[] = [{ manager: "m", operation: "Update", fieldsV1: { "f:list": { 'k:{"name":"a"}': { "f:v": {} } } } }];
    expect(ownersOf("list[name=a].v", es)).toHaveLength(1);
    expect(ownersOf("list", es)).toHaveLength(1);
  });

  it("skips entries without fieldsV1", () => {
    expect(ownersOf("spec", [{ manager: "m", operation: "Update" }])).toEqual([]);
  });
});

describe("pickOwner", () => {
  it("returns null for no owners", () => {
    expect(pickOwner([])).toBeNull();
  });

  it("prefers non-system managers, latest first", () => {
    const picked = pickOwner([
      owner("kubectl-client-side-apply", "2026-12-21T09:40:00Z"),
      owner("a", "2026-12-21T09:30:00Z"),
      owner("b", "2026-12-21T09:35:00Z"),
    ]);
    expect(picked?.manager).toBe("b");
  });

  it("sorts missing time last", () => {
    expect(pickOwner([owner("a", null), owner("b", "2026-12-21T09:30:00Z")])?.manager).toBe("b");
    expect(pickOwner([owner("b", "2026-12-21T09:30:00Z"), owner("a", null)])?.manager).toBe("b");
    expect(pickOwner([owner("a", null), owner("b", null)])?.manager).toBe("a");
  });

  it("falls back to the latest system manager", () => {
    const picked = pickOwner([owner("retcon", "2026-12-21T09:30:00Z"), owner("argocd-controller", "2026-12-21T09:31:00Z")]);
    expect(picked?.manager).toBe("argocd-controller");
  });

  it("exports the system manager list", () => {
    expect(SYSTEM_MANAGERS).toEqual(["argocd-controller", "kubectl-client-side-apply", "retcon", "before-first-apply"]);
  });
});
