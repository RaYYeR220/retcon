import type { Outcome } from "../crew/case-workflow.ts";
import { escalationReason, hhmm, neverCoded, refOf } from "./facts.ts";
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
  const rules = [...new Set(r.issues.map((i) => i.rule))];
  return `round ${r.round}: gate ${r.gate}${rules.length > 0 ? ` (${rules.join(", ")})` : ""}`;
}

function verifyText(o: Outcome): string {
  if (o.verify === null) return "verify: not run";
  return `verify: ${o.verify.healthy && o.verify.converged ? "healthy" : "NOT healthy"} (${o.verify.detail})`;
}

function whatToCheck(o: Outcome): string {
  if (o.pr) return `${o.pr.url} and the gate result on it`;
  if (neverCoded(o)) return "the night's budget and the run log; the coder produced nothing";
  return `the live ${o.ref.kind} against Git`;
}

function needsYou(f: Facts): Bullet[] {
  return f.cases.escalated.map((o) => [line(`**${refOf(o.ref)}**: ${escalationReason(o)}.`), line(`Check: `, whatToCheck(o))]);
}

function keptBullet(o: Outcome): Bullet {
  const passed = o.rounds.findLast((r) => r.gate === "OK");
  const merge = [passed && `SonarQube gate OK on ${sha7(passed.headSha)}`, o.mergeSha && `merged as ${sha7(o.mergeSha)}`, verifyText(o)].filter(Boolean).join(" · ");
  return [line(`**${refOf(o.ref)}**: ${o.intent || o.rationale} `, prLink(o)), line(o.rounds.map(roundText).join(" → ")), line(merge)].filter((l) => l.length > 0);
}

function revertedBullet(o: Outcome): Bullet {
  return [line(`**${refOf(o.ref)}**: live change put back to Git. Why: ${o.rationale}`), line(verifyText(o))];
}

function seenText(r: Facts["repeats"][number]): string {
  return `seen ${r.ticks} times, ${hhmm(r.firstSeen)}–${hhmm(r.lastSeen)}`;
}

function ignoredLines(f: Facts): Bullet[] {
  const byCase = new Map(f.repeats.map((r) => [r.caseId, r]));
  const known = new Set(Object.values(f.cases).flatMap((list) => list.map((o) => o.caseId)));
  const ignored = f.cases.ignored.map((o): Bullet => {
    const repeat = byCase.get(o.caseId);
    return [line(`${refOf(o.ref)} (${o.rationale})${repeat ? `: ${seenText(repeat)}` : ""}`)];
  });
  const orphans = f.repeats.filter((r) => !known.has(r.caseId)).map((r): Bullet => [line(`${r.ref}: ${seenText(r)}`)]);
  return [...ignored, ...orphans];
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
    { title: "Kept (merged into Git)", bullets: f.cases.merged.map(keptBullet) },
    { title: "Put back (reverted to Git)", bullets: f.cases.reverted.map(revertedBullet) },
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
