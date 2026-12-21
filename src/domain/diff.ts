import { isDeepStrictEqual } from "node:util";
import type { FieldChange } from "./types.ts";
import { ancestorOwnersOf, ownersOf, pickOwner, SYSTEM_MANAGERS } from "./managed-fields.ts";
import type { ManagedFieldsEntry, Owner } from "./managed-fields.ts";
import { quantityEquals } from "./quantity.ts";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function itemKey(item: unknown, index: number): string {
  if (isPlainObject(item) && typeof item.name === "string") return `[name=${item.name}]`;
  return `[${index}]`;
}

function isObjectList(list: unknown[]): boolean {
  return list.length > 0 && list.every(isPlainObject);
}

function flattenInto(value: unknown, path: string, out: Map<string, unknown>): void {
  if (value === undefined) return;
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const [k, v] of Object.entries(value)) flattenInto(v, path === "" ? k : `${path}.${k}`, out);
  } else if (Array.isArray(value) && isObjectList(value)) {
    value.forEach((item, i) => flattenInto(item, `${path}${itemKey(item, i)}`, out));
  } else {
    out.set(path, value);
  }
}

export function flatten(obj: unknown, prefix = ""): Map<string, unknown> {
  const out = new Map<string, unknown>();
  flattenInto(obj, prefix, out);
  return out;
}

function imageName(value: unknown): unknown {
  return typeof value === "string" ? value.slice(value.lastIndexOf("/") + 1) : value;
}

/** Images compare by name and tag: the same image pulled from a mirror registry is not drift. */
function valuesEqual(path: string, desired: unknown, live: unknown): boolean {
  if (path.endsWith(".image")) return isDeepStrictEqual(imageName(desired), imageName(live));
  return path.includes(".resources.") ? quantityEquals(desired, live) : isDeepStrictEqual(desired, live);
}

function entriesOf(live: Record<string, any>): ManagedFieldsEntry[] {
  return live.metadata?.managedFields ?? [];
}

function parentOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("."), path.lastIndexOf("["));
  return cut < 0 ? "" : path.slice(0, cut);
}

function nearestAncestorOwners(path: string, entries: ManagedFieldsEntry[]): Owner[] {
  for (let p = path; p !== ""; p = parentOf(p)) {
    const owners = ancestorOwnersOf(p, entries);
    if (owners.length > 0) return owners;
  }
  return [];
}

function change(path: string, desired: unknown, live: unknown, kind: FieldChange["change"], owner: Owner | null): FieldChange {
  return {
    path,
    desired,
    live,
    change: kind,
    manager: owner?.manager ?? null,
    operation: owner?.operation ?? null,
    subresource: owner?.subresource ?? null,
    time: owner?.time ?? null,
  };
}

function desiredSideChanges(d: Map<string, unknown>, l: Map<string, unknown>, entries: ManagedFieldsEntry[]): FieldChange[] {
  const out: FieldChange[] = [];
  for (const [path, want] of d) {
    if (!l.has(path)) {
      out.push(change(path, want, undefined, "removed", pickOwner(nearestAncestorOwners(path, entries))));
    } else if (!valuesEqual(path, want, l.get(path))) {
      out.push(change(path, want, l.get(path), "changed", pickOwner(ownersOf(path, entries))));
    }
  }
  return out;
}

function liveSideChanges(d: Map<string, unknown>, l: Map<string, unknown>, entries: ManagedFieldsEntry[]): FieldChange[] {
  const out: FieldChange[] = [];
  for (const [path, value] of l) {
    if (d.has(path)) continue;
    const owners = ownersOf(path, entries);
    if (owners.some((o) => !SYSTEM_MANAGERS.includes(o.manager))) {
      out.push(change(path, undefined, value, "added", pickOwner(owners)));
    }
  }
  return out;
}

function flattenSpec(spec: unknown): Map<string, unknown> {
  const empty = isPlainObject(spec) && Object.keys(spec).length === 0;
  return flatten(empty ? undefined : spec, "spec");
}

export function diffResource(desired: Record<string, any>, live: Record<string, any>): FieldChange[] {
  const d = flattenSpec(desired.spec);
  const l = flattenSpec(live.spec);
  const entries = entriesOf(live);
  return [...desiredSideChanges(d, l, entries), ...liveSideChanges(d, l, entries)].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
}
