import { createHash } from "node:crypto";
import { parseAllDocuments } from "yaml";
import { diffResource } from "./diff.ts";
import { isPersonManager } from "./managed-fields.ts";
import type { DriftCase, FieldChange, ResourceRef } from "./types.ts";

export const WATCHED_KINDS = ["Deployment", "Service", "ServiceAccount", "HorizontalPodAutoscaler"];

type Obj = Record<string, any>;

export function refOf(obj: Obj): ResourceRef {
  return {
    apiVersion: obj.apiVersion,
    kind: obj.kind,
    namespace: obj.metadata?.namespace ?? "",
    name: obj.metadata?.name,
  };
}

export function caseIdOf(ref: ResourceRef, manager: string | null, changes: FieldChange[]): string {
  const head = `${ref.apiVersion}/${ref.kind}/${ref.namespace}/${ref.name}|${manager ?? ""}|`;
  const lines = changes.map((c) => `${c.path}=${JSON.stringify(c.live)}`).sort((a, b) => a.localeCompare(b));
  return createHash("sha256").update(head + lines.join("\n")).digest("hex").slice(0, 16);
}

function keyOf(obj: Obj): string {
  const ref = refOf(obj);
  return `${ref.kind}/${ref.namespace}/${ref.name}`;
}

function watched(objs: object[]): Map<string, Obj> {
  const map = new Map<string, Obj>();
  for (const o of objs as Obj[]) {
    if (WATCHED_KINDS.includes(o.kind)) map.set(keyOf(o), o);
  }
  return map;
}

function groupByManager(changes: FieldChange[]): Map<string | null, FieldChange[]> {
  const groups = new Map<string | null, FieldChange[]>();
  for (const c of changes) groups.set(c.manager, [...(groups.get(c.manager) ?? []), c]);
  return groups;
}

function isUnmanaged(live: Obj): boolean {
  const fields: Obj[] = live.metadata?.managedFields ?? [];
  const owners: unknown[] = live.metadata?.ownerReferences ?? [];
  if (fields.some((f) => f.manager === "argocd-controller") || owners.length > 0) return false;
  return fields.some((f) => isPersonManager(String(f.manager ?? "")));
}

type Maker = (ref: ResourceRef, kind: DriftCase["kind"], manager: string | null, changes: FieldChange[]) => DriftCase;

function driftCases(desired: Obj, live: Obj, make: Maker): DriftCase[] {
  const ref = refOf(live);
  const groups = groupByManager(diffResource(desired, live));
  return [...groups].map(([manager, changes]) => make(ref, "drift", manager, changes));
}

export function buildCases(desired: object[], live: object[], gitSha: string, now: string): DriftCase[] {
  const want = watched(desired);
  const have = watched(live);
  const make: Maker = (ref, kind, manager, changes) => ({
    caseId: caseIdOf(ref, kind === "drift" ? manager : kind, changes),
    ref,
    changes,
    kind,
    gitSha,
    firstSeen: now,
    lastSeen: now,
  });
  const cases: DriftCase[] = [];
  for (const [key, d] of want) {
    const l = have.get(key);
    if (l) cases.push(...driftCases(d, l, make));
    else cases.push(make(refOf(d), "missing", null, []));
  }
  for (const [key, l] of have) {
    if (!want.has(key) && isUnmanaged(l)) cases.push(make(refOf(l), "extra", null, []));
  }
  return cases.sort((a, b) => a.caseId.localeCompare(b.caseId));
}

export function parseDesired(yamlText: string, defaultNamespace = "boutique"): object[] {
  const out: object[] = [];
  for (const doc of parseAllDocuments(yamlText)) {
    if (doc.errors.length > 0) throw doc.errors[0];
    const obj = doc.toJS() as Obj | null;
    if (obj === null || typeof obj !== "object") continue;
    obj.metadata ??= {};
    obj.metadata.namespace ||= defaultNamespace;
    out.push(obj);
  }
  return out;
}
