import type { Outcome } from "../crew/case-workflow.ts";
import { compareCodeUnits } from "../domain/order.ts";
import { dedupeReasons } from "../domain/reasons.ts";
import { baseCaseId, escalationReason, hasPr, hhmm, longestStretch, neverCoded, refOf, shiftEnd, verifyText } from "./facts.ts";
import type { Facts } from "./facts.ts";

/** A piece of a line: plain text or a link. */
export type Segment = string | { text: string; href: string };
/** One bullet: its first line, then any detail lines under it. */
export type Bullet = Segment[][];
export type Section = { title: string; bullets: Bullet[]; plain?: string };

const SHA_LEN = 7;
const sha7 = (sha: string): string => sha.slice(0, SHA_LEN);
const line = (...parts: (Segment | false | null | undefined)[]): Segment[] => parts.filter((p): p is Segment => Boolean(p));
const prLink = (o: Outcome): Segment | null => (o.pr ? { text: `PR #${o.pr.number}`, href: o.pr.url } : null);

type Round = Outcome["rounds"][number];

function roundText(r: Round): string {
  if (!hasPr(r)) return r.coder.ok ? `round ${r.round}: coding agent made no change` : `round ${r.round}: coding agent failed (${r.coder.classification ?? "unknown"})`;
  const rules = [...new Set(r.issues.map((i) => i.rule))];
  return `round ${r.round}: gate ${r.gate}${rules.length > 0 ? ` (${rules.join(", ")})` : ""}`;
}

function whatToCheck(o: Outcome): string {
  if (o.pr) return `${o.pr.url} and the gate result on it`;
  if (neverCoded(o)) return "the night's budget and the run log; the coder produced nothing";
  const last = o.rounds.at(-1);
  if (last && !hasPr(last)) return `the coding agent's run${last.coder.classification ? ` (${last.coder.classification})`  : ""}; nothing was written to Git, so the live ${o.ref.kind} still differs from it`;
  return `the live ${o.ref.kind} against Git`;
}

export function withoutFinalStop(s: string): string {
  const text = s.trim();
  let end = text.length;
  while (end > 0 && text[end - 1] === ".") end -= 1;
  return text.slice(0, end);
}

function needsYou(f: Facts): Bullet[] {
  return f.cases.escalated.map((o) => [line(`**${refOf(o.ref)}**: ${withoutFinalStop(escalationReason(o))}.`), line(`What to check: `, whatToCheck(o))]);
}

const keptBullet = (f: Facts) => (o: Outcome): Bullet => {
  const passed = o.rounds.findLast((r) => r.gate === "OK");
  const merge = [passed && `SonarQube gate OK on ${sha7(passed.headSha)}`, o.mergeSha && `merged as ${sha7(o.mergeSha)}`, verifyText(o, f.resolvedAt)].filter(Boolean).join(" · ");
  return [line(`**${refOf(o.ref)}**: ${o.intent || o.rationale} `, prLink(o)), line(o.rounds.map(roundText).join(" → ")), line(merge)].filter((l) => l.length > 0);
};

const revertedBullet = (f: Facts) => (o: Outcome): Bullet => [line(`**${refOf(o.ref)}**: live change put back to Git. Why: ${dedupeReasons(o.rationale)}`), line(verifyText(o, f.resolvedAt))];

/** One kind of noise: the same resource, the same changed paths and the same reason, however many cases it came as. */
export type IgnoredGroup = { ref: string; paths: string[]; reason: string; ticks: number; from: string; to: string };

const CONTROLLER_OWNED = /^every change is (owned by (\S+))$/;

/** The reason an ignored case was ignored, as a person says it; replicas on an HPA target are the autoscaler's. */
function ignoreReason(o: Outcome): string {
  const m = CONTROLLER_OWNED.exec(o.rationale);
  if (!m) return dedupeReasons(o.rationale);
  const onlyReplicas = (o.changedPaths ?? []).length > 0 && (o.changedPaths ?? []).every((p) => p === "spec.replicas");
  return onlyReplicas ? `owned by the autoscaler (${m[2]})` : (m[1] as string);
}

function addTo(groups: Map<string, IgnoredGroup>, g: Omit<IgnoredGroup, "ticks" | "from" | "to">, seen: { ticks: number; from: string; to: string }): void {
  const key = JSON.stringify([g.ref, g.paths, g.reason]);
  const prev = groups.get(key);
  if (!prev) {
    groups.set(key, { ...g, ...seen });
    return;
  }
  prev.ticks += seen.ticks;
  if (seen.from < prev.from) prev.from = seen.from;
  if (seen.to > prev.to) prev.to = seen.to;
}

type Repeat = Facts["repeats"][number];

/** Every repeat of one base case folded into a single sighting; null when there is none. */
function foldRepeats(repeats: Repeat[]): { ticks: number; from: string; to: string } | null {
  if (repeats.length === 0) return null;
  const firsts = repeats.map((r) => r.firstSeen).sort(compareCodeUnits);
  const lasts = repeats.map((r) => r.lastSeen).sort(compareCodeUnits);
  return { ticks: repeats.reduce((n, r) => n + r.ticks, 0), from: firsts[0] as string, to: lasts.at(-1) as string };
}

function groupByBase<T>(items: T[], baseOf: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) out.set(baseOf(item), [...(out.get(baseOf(item)) ?? []), item]);
  return out;
}

/** Ignored cases (and noise that never reached a verdict) grouped by resource + changed paths + reason. Repeats are matched to outcomes by base case id; only repeats of ignored cases or of cases without any outcome are listed. */
export function ignoredGroups(f: Facts): IgnoredGroup[] {
  const repeatsByBase = groupByBase(f.repeats, (r) => baseCaseId(r.caseId));
  const decided = new Set(Object.values(f.cases).flatMap((list) => list.map((o) => baseCaseId(o.caseId))));
  const groups = new Map<string, IgnoredGroup>();
  for (const o of f.cases.ignored) {
    const seen = foldRepeats(repeatsByBase.get(baseCaseId(o.caseId)) ?? []) ?? { ticks: 1, from: o.startedAt, to: o.finishedAt };
    addTo(groups, { ref: refOf(o.ref), paths: [...(o.changedPaths ?? [])].sort(compareCodeUnits), reason: ignoreReason(o) }, seen);
  }
  for (const [base, repeats] of repeatsByBase) {
    if (decided.has(base)) continue;
    for (const r of repeats) addTo(groups, { ref: r.ref, paths: [], reason: "" }, { ticks: r.ticks, from: r.firstSeen, to: r.lastSeen });
  }
  return [...groups.values()];
}

function ignoredText(g: IgnoredGroup): string {
  const what = [g.ref, ...(g.paths.length > 0 ? [g.paths.join(", ")] : [])].join(" ");
  const seen = `seen ${g.ticks} time${g.ticks === 1 ? "" : "s"}, ${hhmm(g.from)}–${hhmm(g.to)}`;
  return g.reason ? `${what} — ${g.reason}: ${seen}` : `${what}: ${seen}`;
}

const ignoredLines = (f: Facts): Bullet[] => ignoredGroups(f).map((g): Bullet => [line(ignoredText(g))]);

/** The hours the shift ran; `unattended` only when nothing restarted, otherwise the longest stretch between restarts. */
function hoursText(f: Facts): string[] {
  if (f.hoursRun <= 0) return [];
  const stretch = longestStretch(f);
  if (f.restarts.length === 0 || stretch === null) return [f.restarts.length === 0 ? `${f.hoursRun} h unattended` : `${f.hoursRun} h`];
  return [`${f.hoursRun} h \u00b7 longest stretch without a restart ${stretch.hours} h (${hhmm(stretch.from)} \u2192 ${hhmm(stretch.to)})`];
}

/** `Shift 00:14 → 08:00 · 7.8 h unattended · 94 checks · no restarts · $0.06 of $8.00`; with restarts: `Shift 18:05 → 05:00 · 10.9 h · longest stretch without a restart 8.9 h (21:07 → 05:00) · 130 checks · 3 restarts (...) · $0.10 of $8.00` */
export function shiftHeader(f: Facts): string {
  const end = shiftEnd(f);
  const span = f.startedAt ? [`Shift ${hhmm(f.startedAt)}${hhmm(end) ? ` → ${hhmm(end)}` : ""}`] : [];
  const restarts = f.restarts.length === 0 ? "no restarts" : `${f.restarts.length} restart${f.restarts.length === 1 ? "" : "s"} (${f.restarts.map(restartBrief).join("; ")})`;
  const parts = [...span, ...hoursText(f), `${f.ticks} checks`, restarts, `$${f.budget.spentUsd.toFixed(2)} of $${f.budget.capUsd.toFixed(2)}`];
  return parts.join(" · ");
}

function restartBrief(r: Facts["restarts"][number]): string {
  return `${hhmm(r.resumedAt)}, ${r.resumedCases.length > 0 ? `resumed ${r.resumedCases.join(", ")}` : "nothing in flight"}`;
}

function restartLine(r: Facts["restarts"][number]): Bullet {
  const stopped = r.killedAt ? `${hhmm(r.killedAt)} process stopped. ` : "";
  const resumed = r.resumedCases.length > 0 ? `resumed ${r.resumedCases.join(", ")}, nothing finished was redone` : "nothing was in flight";
  return [line(`${stopped}${hhmm(r.resumedAt)} picked up again; ${resumed}.`)];
}

function costLines(f: Facts): Bullet[] {
  if (f.coder.runs === 0 && f.budget.capUsd === 0) return [];
  const c = f.coder;
  const coder = `Coder: ${c.runs} run${c.runs === 1 ? "" : "s"} (${c.ok} ok), ${c.inputTokens} input and ${c.outputTokens} output tokens, $${c.costUsd.toFixed(2)}.`;
  const budget = `Budget: $${f.budget.spentUsd.toFixed(2)} of $${f.budget.capUsd.toFixed(2)} used.`;
  return [[line(coder)], [line(budget)]];
}

/** The report's sections in reading order; empty ones are left out except "What went wrong". */
export function sectionsOf(f: Facts): Section[] {
  const wrong: Section = f.wentWrong.length > 0 ? { title: "What went wrong", bullets: f.wentWrong.map((w) => [line(w)]) } : { title: "What went wrong", bullets: [], plain: "Nothing went wrong." };
  const rest: Section[] = [
    { title: "Needs you", bullets: needsYou(f) },
    { title: "Kept (merged into Git)", bullets: f.cases.merged.map(keptBullet(f)) },
    { title: "Put back (reverted to Git)", bullets: f.cases.reverted.map(revertedBullet(f)) },
    { title: "Ignored", bullets: ignoredLines(f) },
    { title: "Restarts", bullets: f.restarts.map(restartLine) },
    { title: "Cost", bullets: costLines(f) },
  ];
  return [wrong, ...rest.filter((s) => s.bullets.length > 0)];
}

/** `kept 2 · put back 3 · ignored 1 · needs you 1` */
export function headline(f: Facts): string {
  const c = f.cases;
  return `kept ${c.merged.length} · put back ${c.reverted.length} · ignored ${c.ignored.length} · needs you ${c.escalated.length}`;
}
