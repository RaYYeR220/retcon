import { isDeepStrictEqual } from "node:util";
import { flatten } from "./diff.ts";
import type { DriftCase, FieldChange, ResourceRef } from "./types.ts";

type Obj = Record<string, any>;
export type RevertOp = { op: "replace" | "add" | "remove"; path: string; value?: unknown };

type Token = { kind: "key"; key: string } | { kind: "name"; name: string } | { kind: "index"; index: number };
type Parsed = { tokens: Token[]; ends: number[]; value: unknown };
type Located = { ptr: string[]; node: unknown; missing: number };

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const escapeSeg = (s: string): string => s.replaceAll("~", "~0").replaceAll("/", "~1");
const pointer = (segs: string[]): string => segs.map((s) => `/${escapeSeg(s)}`).join("");

function endsAt(path: string, pos: number, key: string): boolean {
  const end = pos + key.length;
  return path.startsWith(key, pos) && (end === path.length || path[end] === "." || path[end] === "[");
}

function nextBoundary(path: string, pos: number): number {
  const stops = [path.indexOf(".", pos), path.indexOf("[", pos)].filter((i) => i >= 0);
  return stops.length > 0 ? Math.min(...stops) : path.length;
}

function keyStep(node: unknown, path: string, start: number): { token: Token; node: unknown; end: number } {
  const pos = path[start] === "." ? start + 1 : start;
  const known = isObj(node) ? Object.keys(node).filter((k) => endsAt(path, pos, k)) : [];
  const key = known.length > 0 ? known.reduce((a, b) => (b.length > a.length ? b : a), "") : path.slice(pos, nextBoundary(path, pos));
  return { token: { kind: "key", key }, node: isObj(node) ? node[key] : undefined, end: pos + key.length };
}

function selectorStep(node: unknown, path: string, pos: number): { token: Token; node: unknown; end: number } {
  const close = path.indexOf("]", pos);
  const inner = path.slice(pos + 1, close);
  const list = Array.isArray(node) ? node : [];
  if (inner.startsWith("name=")) {
    const name = inner.slice(5);
    return { token: { kind: "name", name }, node: list.find((e) => isObj(e) && e.name === name), end: close + 1 };
  }
  const index = Number(inner);
  return { token: { kind: "index", index }, node: list[index], end: close + 1 };
}

/** Split a case path into tokens, resolving ambiguous dotted keys against the object that holds the path. */
function parsePath(root: unknown, path: string): Parsed {
  const tokens: Token[] = [];
  const ends: number[] = [];
  let node = root;
  let pos = 0;
  while (pos < path.length) {
    const step = path[pos] === "[" ? selectorStep(node, path, pos) : keyStep(node, path, pos);
    tokens.push(step.token);
    node = step.node;
    pos = step.end;
    ends.push(pos);
  }
  return { tokens, ends, value: node };
}

function child(node: unknown, t: Token): { seg: string; node: unknown } | null {
  if (t.kind === "key") return isObj(node) && t.key in node ? { seg: t.key, node: node[t.key] } : null;
  if (!Array.isArray(node)) return null;
  const idx = t.kind === "name" ? node.findIndex((e) => isObj(e) && e.name === t.name) : t.index;
  return idx >= 0 && idx < node.length ? { seg: String(idx), node: node[idx] } : null;
}

function locate(root: unknown, tokens: Token[]): Located {
  const ptr: string[] = [];
  let node = root;
  for (let i = 0; i < tokens.length; i++) {
    const next = child(node, tokens[i]);
    if (next === null) return { ptr, node, missing: i };
    ptr.push(next.seg);
    node = next.node;
  }
  return { ptr, node, missing: tokens.length };
}

/** The node that sits before token j, containing only what the remaining tokens describe. */
function content(tokens: Token[], j: number, value: unknown): unknown {
  if (j >= tokens.length) return value;
  const t = tokens[j];
  const inner = content(tokens, j + 1, value);
  if (t.kind === "key") return { [t.key]: inner };
  return [t.kind === "name" ? { name: t.name, ...(isObj(inner) ? inner : {}) } : inner];
}

/** Put a missing value back, mutating the working copy so later changes see it. */
function restoreMissing(at: Located, tokens: Token[], value: unknown): RevertOp {
  const t = tokens[at.missing];
  const parent = pointer(at.ptr);
  if (t.kind === "key") {
    const v = content(tokens, at.missing + 1, value);
    (at.node as Obj)[t.key] = structuredClone(v);
    return { op: "add", path: `${parent}/${escapeSeg(t.key)}`, value: v };
  }
  const element = (content(tokens, at.missing, value) as unknown[])[0];
  (at.node as unknown[]).push(structuredClone(element));
  return { op: "add", path: `${parent}/-`, value: element };
}

function restore(desired: Obj, work: Obj, c: FieldChange): RevertOp | null {
  const { tokens } = parsePath(desired, c.path);
  const at = locate(work, tokens);
  if (at.missing === tokens.length) {
    return isDeepStrictEqual(at.node, c.desired) ? null : { op: "replace", path: pointer(at.ptr), value: c.desired };
  }
  return restoreMissing(at, tokens, c.desired);
}

function leafKeys(node: unknown, prefix: string): string[] {
  return [...flatten(node, prefix).keys()];
}

/** Removing every leaf of a container removes the container: no empty `{}` items left behind. */
function removalDepth(live: Obj, parsed: Parsed, path: string, added: Set<string>): number {
  let depth = parsed.tokens.length;
  while (depth > 1) {
    const parent = locate(live, parsed.tokens.slice(0, depth - 1)).node;
    const prefix = path.slice(0, parsed.ends[depth - 2]);
    if (!leafKeys(parent, prefix).every((k) => added.has(k))) break;
    depth--;
  }
  return depth;
}

function removalOf(live: Obj, c: FieldChange, added: Set<string>): string[] {
  const parsed = parsePath(live, c.path);
  const depth = removalDepth(live, parsed, c.path, added);
  const at = locate(live, parsed.tokens.slice(0, depth));
  return at.missing === depth ? at.ptr : [];
}

function compareDesc(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    const [na, nb] = [Number(a[i]), Number(b[i])];
    if (!Number.isNaN(na) && !Number.isNaN(nb)) return nb - na;
    return a[i] < b[i] ? 1 : -1;
  }
  return b.length - a.length;
}

function isPrefix(a: string[], b: string[]): boolean {
  return a.length < b.length && a.every((s, i) => s === b[i]);
}

function removals(live: Obj, changes: FieldChange[]): RevertOp[] {
  const added = new Set(changes.map((c) => c.path));
  const ptrs = changes.map((c) => removalOf(live, c, added)).filter((p) => p.length > 0);
  const unique = [...new Map(ptrs.map((p) => [pointer(p), p])).values()];
  const top = unique.filter((p) => !unique.some((q) => isPrefix(q, p)));
  return top.sort(compareDesc).map((p) => ({ op: "remove", path: pointer(p) }));
}

export function isHpaTarget(ref: ResourceRef, targets: ResourceRef[]): boolean {
  return targets.some((t) => t.kind === ref.kind && t.name === ref.name && t.namespace === ref.namespace);
}

/** RFC 6902 ops that put only the case's paths back to Git's values. */
export function revertOps(desired: Obj, live: Obj, c: DriftCase, hpaTargets: ResourceRef[] = []): RevertOp[] {
  const skipReplicas = isHpaTarget(c.ref, hpaTargets);
  const changes = c.changes.filter((ch) => !(skipReplicas && ch.path === "spec.replicas"));
  const work = structuredClone(live);
  const restores = changes
    .filter((ch) => ch.change !== "added")
    .map((ch) => restore(desired, work, ch))
    .filter((op): op is RevertOp => op !== null);
  return [...restores, ...removals(live, changes.filter((ch) => ch.change === "added"))];
}
