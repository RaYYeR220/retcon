import type { Facts } from "./facts.ts";

const NEEDS_YOU = /\bneeds?\s+you\b/i;
/** A pod's generated suffix: five lowercase letters and digits, at least one of each (`8kgj4`). */
const POD_SUFFIX = /\b(?=[a-z0-9]*\d)(?=[a-z0-9]*[a-z])[a-z0-9]{5}\b/g;
const POD_NAME = /\bpods?\s+([a-z0-9]+(?:-[a-z0-9]+)+)\b/gi;
const KIND_NAME = /\b(?:Deployment|StatefulSet|DaemonSet|Service|ConfigMap|Pod)\/([a-z0-9][a-z0-9.-]*)/g;
const SERVICE_NAME = /\b[a-z][a-z0-9-]*service\b/gi;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentions = (text: string, name: string): boolean => new RegExp(`(?<![\\w-])${escapeRegExp(name)}(?![\\w-])`, "i").test(text);

/** The names of every resource the night's records hold, current or superseded. */
function knownNames(f: Facts): string[] {
  const outcomes = [...Object.values(f.cases).flat(), ...f.superseded.map((s) => s.later)];
  return [...new Set([...outcomes.map((o) => o.ref.name), ...f.repeats.map((r) => r.ref.slice(r.ref.indexOf("/") + 1))])];
}

const sentences = (prose: string): string[] => prose.split(/[.!?;\n]+/).filter((s) => s.trim() !== "");

/** A sentence that says something needs the reader while naming a resource that is not under *Needs you*. */
function wrongNeedsYou(prose: string, f: Facts): string | null {
  const needing = new Set(f.cases.escalated.map((o) => o.ref.name));
  const others = knownNames(f).filter((n) => !needing.has(n));
  for (const s of sentences(prose).filter((x) => NEEDS_YOU.test(x))) {
    const named = others.find((n) => mentions(s, n));
    if (named) return `${named} is not under Needs you, yet the summary says it needs you`;
  }
  return null;
}

function namesIn(prose: string): string[] {
  const group = (pattern: RegExp): string[] => [...prose.matchAll(pattern)].map((m) => (m[1] ?? m[0]) as string);
  return [...group(POD_NAME), ...group(KIND_NAME), ...group(SERVICE_NAME), ...[...prose.matchAll(POD_SUFFIX)].map((m) => m[0])];
}

/** A pod or resource the summary names that the facts the model was given do not hold. */
function unknownName(prose: string, shown: string): string | null {
  const text = shown.toLowerCase();
  return namesIn(prose).find((n) => !text.includes(n.toLowerCase())) ?? null;
}

/** Why a summary paragraph must be replaced by the deterministic one; null when it is consistent with the facts. */
export function summaryProblem(prose: string, f: Facts, shown: string): string | null {
  const wrong = wrongNeedsYou(prose, f);
  if (wrong) return wrong;
  const unknown = unknownName(prose, shown);
  return unknown ? `${unknown} is not in the facts` : null;
}
