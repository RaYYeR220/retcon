import { hhmm, longestStretch, refOf } from "./facts.ts";
import type { Facts } from "./facts.ts";

// A number is not glued to letters or digits before it (that keeps rule keys like S6864, case ids and shas out).
const NUMBER = /(?<![A-Za-z0-9_])\$?(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?::\d{2}){1,2}|\d+(?:\.\d+)?)/g;
const HEX_SHA = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g;
const RULE_KEY = /\b[a-z][a-z0-9]*:S\d+\b/gi;

/** Integers, decimals, dollar amounts, hour counts and HH:MM(:SS) times, as written (without `$` or thousands commas). Rule keys and shas do not count. */
export function numbersIn(text: string): string[] {
  const cleaned = text.replace(RULE_KEY, " ").replace(HEX_SHA, " ");
  return [...cleaned.matchAll(NUMBER)].map((m) => (m[1] as string).replaceAll(",", ""));
}

function canonical(token: string): string {
  const time = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(token);
  if (time) return `${(time[1] as string).padStart(2, "0")}:${time[2]}`;
  return String(Number(token));
}

function timestamps(f: Facts): (string | null)[] {
  const outcomes = Object.values(f.cases).flat();
  const stretch = longestStretch(f);
  return [
    f.startedAt,
    f.endedAt,
    stretch?.from ?? null,
    stretch?.to ?? null,
    ...f.restarts.flatMap((r) => [r.killedAt, r.resumedAt]),
    ...f.repeats.flatMap((r) => [r.firstSeen, r.lastSeen]),
    ...outcomes.flatMap((o) => [o.startedAt, o.finishedAt]),
  ];
}

function countsOf(f: Facts): number[] {
  const outcomes = Object.values(f.cases).flat();
  return [
    f.ticks,
    f.hoursRun,
    longestStretch(f)?.hours ?? 0,
    f.superseded.length,
    outcomes.length,
    ...Object.values(f.cases).map((list) => list.length),
    f.repeats.length,
    ...f.repeats.map((r) => r.ticks),
    f.restarts.length,
    ...f.restarts.map((r) => r.resumedCases.length),
    f.sonar.issuesFound,
    f.sonar.issuesFixedByCoder,
    f.sonar.rules.length,
    f.coder.runs,
    f.coder.ok,
    f.coder.inputTokens,
    f.coder.outputTokens,
    f.coder.costUsd,
    f.budget.capUsd,
    f.budget.spentUsd,
    ...outcomes.flatMap((o) => [o.rounds.length, ...o.rounds.map((r) => r.round), ...(o.pr ? [o.pr.number] : [])]),
  ];
}

/** The free-text strings of the facts: what the crew wrote about each case, never rule keys or shas (numbersIn drops those). */
function factStrings(f: Facts): string[] {
  const outcomes = Object.values(f.cases).flat();
  return [
    f.night,
    ...f.wentWrong,
    ...f.superseded.flatMap((s) => [s.later.verdict, s.later.pr ? `PR #${s.later.pr.number}` : ""]),
    ...f.repeats.map((r) => r.ref),
    ...f.restarts.flatMap((r) => r.resumedCases),
    ...outcomes.flatMap((o) => [refOf(o.ref), o.intent, o.rationale, o.escalation ?? "", o.verify?.detail ?? "", ...o.evidenceRefs, ...(o.changedPaths ?? [])]),
  ];
}

/** Every number a report about this night may state. */
export function allowedNumbers(f: Facts): Set<string> {
  const allowed = new Set<string>();
  for (const n of countsOf(f)) allowed.add(canonical(String(n)));
  for (const t of timestamps(f)) {
    const time = hhmm(t);
    if (time) allowed.add(time);
  }
  for (const n of numbersIn(factStrings(f).join("\n"))) allowed.add(canonical(n));
  return allowed;
}

export function checkNumbers(prose: string, facts: Facts): { ok: boolean; unknown: string[] } {
  const allowed = allowedNumbers(facts);
  const unknown = [...new Set(numbersIn(prose).filter((n) => !allowed.has(canonical(n))))];
  return { ok: unknown.length === 0, unknown };
}
