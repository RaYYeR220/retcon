import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Outcome } from "../crew/case-workflow.ts";
import type { SeenEntry } from "../crew/seen.ts";
import { compareCodeUnits } from "../domain/order.ts";
import { dedupeReasons } from "../domain/reasons.ts";
import type { ResourceRef } from "../domain/types.ts";

/** An escalation that a later episode of the same drift replaced: `head` is its line under *What went wrong* before the `— later:` part, `later` the episode that decides the case now. */
export type Superseded = { head: string; later: Outcome };

/** The whole line for a superseded escalation, as *What went wrong* lists it. */
export const supersededText = (s: Superseded): string => `${s.head}${laterText(s.later)}`;

export type Facts = {
  night: string;
  startedAt: string | null;
  endedAt: string | null;
  hoursRun: number;
  ticks: number;
  /** The current state: only the last episode of each base case. */
  cases: { merged: Outcome[]; reverted: Outcome[]; ignored: Outcome[]; escalated: Outcome[] };
  /** Escalations a later episode took over; they are history, not work for a person. */
  superseded: Superseded[];
  /** When the watchman saw live match Git again, by case id. */
  resolvedAt: Record<string, string>;
  repeats: { caseId: string; ref: string; firstSeen: string; lastSeen: string; ticks: number }[];
  restarts: { killedAt: string | null; resumedAt: string; resumedCases: string[] }[];
  sonar: { issuesFound: number; issuesFixedByCoder: number; rules: string[] };
  coder: { runs: number; ok: number; inputTokens: number; outputTokens: number; costUsd: number };
  budget: { capUsd: number; spentUsd: number };
  wentWrong: string[];
  /** Moments the timeline plots: ISO times, never shown raw. */
  timeline: {
    drifts: { ref: string; at: string }[];
    verdicts: { ref: string; at: string; action: Outcome["finalAction"] }[];
    ooms: { ref: string; at: string }[];
  };
};

type LogLine = { at: string; message: string };
type Issue = Outcome["rounds"][number]["issues"][number];

const MS_PER_HOUR = 3_600_000;
const CODER_ESTIMATE_USD = 0.5;

const pad2 = (n: number): string => String(n).padStart(2, "0");
const round1 = (n: number): number => Math.round(n * 10) / 10;
export const round2 = (n: number): number => Math.round(n * 100) / 100;

/** `Deployment/cartservice`. */
export const refOf = (ref: ResourceRef): string => `${ref.kind}/${ref.name}`;

/** Local HH:MM of an ISO timestamp, the same clock the human log prints; empty when it is not a date. */
export function hhmm(iso: string | null): string {
  const d = iso === null ? new Date(Number.NaN) : new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function readJsonLines(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  const rows: Record<string, unknown>[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue; // a torn last line from a crash carries no fact
    }
  }
  return rows;
}

function readJson<T>(file: string, fallback: T): T {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as T) : fallback;
}

function logLines(file: string): LogLine[] {
  return readJsonLines(file)
    .filter((r) => typeof r.at === "string" && typeof r.message === "string")
    .map((r) => ({ at: r.at as string, message: r.message as string }));
}

const EPISODE = /-e(\d+)$/;

/** `4161e9cf267edf6c-e3` → `4161e9cf267edf6c`. */
export const baseCaseId = (caseId: string): string => caseId.replace(EPISODE, "");
const episodeOf = (caseId: string): number => Number(EPISODE.exec(caseId)?.[1] ?? 1);

/** The last episode of every base case, and for each earlier episode the one that replaced it. */
function splitEpisodes(all: Outcome[]): { current: Outcome[]; later: Map<string, Outcome> } {
  const last = new Map<string, Outcome>();
  for (const o of all) {
    const prev = last.get(baseCaseId(o.caseId));
    if (!prev || episodeOf(o.caseId) >= episodeOf(prev.caseId)) last.set(baseCaseId(o.caseId), o);
  }
  const later = new Map<string, Outcome>();
  for (const o of all) {
    const decides = last.get(baseCaseId(o.caseId)) as Outcome;
    if (decides !== o) later.set(o.caseId, decides);
  }
  return { current: all.filter((o) => !later.has(o.caseId)), later };
}

/** ` — later: KEEP_CLEAN (PR #3)`: what became of a superseded case. */
export const laterText = (later: Outcome): string => ` — later: ${later.verdict}${later.pr ? ` (PR #${later.pr.number})` : ""}`;

function resolvedOf(lines: LogLine[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of lines) {
    const id = /^case (\S+) resolved \(live matches Git again\)/.exec(l.message)?.[1];
    if (id) out[id] = l.at;
  }
  return out;
}

/** The paths a verify found still different from Git, from its detail text. */
function unconverged(detail: string): string {
  return /^not converged \(([^)]*)\)/.exec(detail)?.[1] ?? "Argo CD revision";
}

/** How a case's verify reads in the report. A healthy verify that was not converged yet is not called unhealthy. */
export function verifyText(o: Outcome, resolvedAt: Record<string, string>): string {
  const v = o.verify;
  if (v === null) return "verify: not run";
  if (!v.healthy) return `verify: NOT healthy (${v.detail})`;
  if (v.converged) return `verify: healthy (${v.detail})`;
  const matched = resolvedAt[o.caseId] ? `; live matched Git at ${hhmm(resolvedAt[o.caseId] as string)}` : "";
  return `verify: healthy, not yet converged (${unconverged(v.detail)}) at the check${matched}`;
}

function lastPerCase(rows: Record<string, unknown>[]): Outcome[] {
  const byId = new Map<string, Outcome>();
  for (const row of rows) byId.set(String(row.caseId), row as unknown as Outcome);
  return [...byId.values()];
}

/** The shift's end: the `shift over` line, else the last verdict. */
export function shiftEnd(f: Pick<Facts, "endedAt" | "timeline">): string | null {
  return f.endedAt ?? f.timeline.verdicts.map((v) => v.at).sort(compareCodeUnits).at(-1) ?? null;
}

export type Stretch = { hours: number; from: string; to: string };

/** The longest time between two moments of the shift (its start, each restart, its end) with no restart inside. Null when nothing restarted or the shift's bounds are unknown. */
export function longestStretch(f: Pick<Facts, "startedAt" | "endedAt" | "timeline" | "restarts">): Stretch | null {
  const end = shiftEnd(f);
  if (f.restarts.length === 0 || f.startedAt === null || end === null) return null;
  const marks = [f.startedAt, ...f.restarts.map((r) => r.resumedAt), end];
  let best: Stretch | null = null;
  for (let i = 1; i < marks.length; i++) {
    const from = marks[i - 1] as string;
    const to = marks[i] as string;
    const ms = new Date(to).getTime() - new Date(from).getTime();
    if (best === null || ms > (new Date(best.to).getTime() - new Date(best.from).getTime())) best = { hours: ms > 0 ? round1(ms / MS_PER_HOUR) : 0, from, to };
  }
  return best;
}

function hoursBetween(from: string | null, to: string | null): number {
  if (from === null || to === null) return 0;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return Number.isFinite(ms) && ms > 0 ? round1(ms / MS_PER_HOUR) : 0;
}

const STARTED = /^night shift .* started/;

/** The last line before the restart; the "night shift started" line a restart writes first is not the moment the process stopped. */
function stoppedAt(lines: LogLine[], start: number): string | null {
  const before = start > 0 && STARTED.test(lines[start - 1].message) ? start - 2 : start - 1;
  return before >= 0 ? lines[before].at : null;
}

function restartsOf(allLines: LogLine[], nameOf: (caseId: string) => string): Facts["restarts"] {
  const over = allLines.findLastIndex((l) => l.message === "shift over");
  const lines = over >= 0 ? allLines.slice(0, over + 1) : allLines;
  const at = lines.flatMap((l, i) => (l.message.startsWith("process restarted") ? [i] : []));
  return at.map((start, k) => {
    const end = at[k + 1] ?? lines.length;
    const cases = new Set<string>();
    for (const line of lines.slice(start + 1, end)) {
      const id = /^case (\S+?)(?: was in flight|: resumed at)/.exec(line.message)?.[1];
      if (id) cases.add(id);
    }
    return { killedAt: stoppedAt(lines, start), resumedAt: lines[start].at, resumedCases: [...cases].map(nameOf) };
  });
}

function uniqueIssues(rounds: Outcome["rounds"]): Issue[] {
  const seen = new Map<string, Issue>();
  for (const issue of rounds.flatMap((r) => r.issues)) seen.set(`${issue.rule}|${issue.message}`, issue);
  return [...seen.values()];
}

const isFailed = (r: Outcome["rounds"][number]): boolean => r.gate !== "OK";
/** A round that got as far as a pull request. */
export const hasPr = (r: Outcome["rounds"][number]): boolean => r.headSha !== "";

function sonarOf(all: Outcome[], merged: Outcome[]): Facts["sonar"] {
  const found = all.reduce((n, o) => n + uniqueIssues(o.rounds).length, 0);
  const fixed = merged.reduce((n, o) => n + uniqueIssues(o.rounds.filter(isFailed)).length, 0);
  const rules = new Set(all.flatMap((o) => o.rounds.flatMap((r) => r.issues.map((i) => i.rule))));
  return { issuesFound: found, issuesFixedByCoder: fixed, rules: [...rules].sort((a, b) => a.localeCompare(b)) };
}

function coderOf(all: Outcome[]): Facts["coder"] {
  const runs = all.flatMap((o) => o.rounds.map((r) => r.coder));
  const sum = (pick: (c: (typeof runs)[number]) => number): number => runs.reduce((n, c) => n + pick(c), 0);
  return {
    runs: runs.length,
    ok: runs.filter((c) => c.ok).length,
    inputTokens: sum((c) => c.inputTokens),
    outputTokens: sum((c) => c.outputTokens),
    costUsd: round2(sum((c) => c.costUsd ?? 0)),
  };
}

function repeatsOf(entries: SeenEntry[]): Facts["repeats"] {
  return entries
    .filter((e) => e.ticks > 1)
    .map((e) => ({ caseId: e.caseId, ref: refOf(e.ref), firstSeen: e.firstSeen, lastSeen: e.lastSeen, ticks: e.ticks }));
}

/** A change was wanted but no coder round ever produced a pull request. */
export const neverCoded = (o: Outcome): boolean => o.verdict !== "ESCALATE" && o.rounds.length === 0;

function gateFailedText(o: Outcome): string {
  const failed = o.rounds.filter((r) => hasPr(r) && isFailed(r));
  const keys = [...new Set(failed.flatMap((r) => r.issues.map((i) => i.rule)))];
  return `the quality gate failed ${failed.length} time${failed.length === 1 ? "" : "s"}${keys.length > 0 ? ` (${keys.join(", ")})` : ""}`;
}

/** Why a case was handed to a human, in words. Records written before `escalation` existed are worked out from the rounds. */
export function escalationReason(o: Outcome): string {
  if (o.escalation) return dedupeReasons(o.escalation);
  if (o.verdict === "ESCALATE") return dedupeReasons(o.rationale) || "the investigator could not decide";
  if (neverCoded(o)) return "night budget exhausted";
  const last = o.rounds.at(-1);
  if (last && !last.coder.ok) return `the coding agent could not finish (${last.coder.classification ?? "unknown"})`;
  if (last && !hasPr(last)) return "the coding agent finished without changing anything";
  if (last && last.gate === "NONE") return "the quality gate did not report in time";
  if (last && isFailed(last)) return gateFailedText(o);
  return o.rationale || "the case could not be finished";
}

function gateFailures(all: Outcome[]): string[] {
  return all.flatMap((o) =>
    o.rounds.filter((r) => hasPr(r) && isFailed(r)).map((r) => {
      const rules = [...new Set(r.issues.map((i) => i.rule))].join(", ") || `gate ${r.gate}`;
      return `${o.pr ? `PR #${o.pr.number} ` : ""}round ${r.round}: ${rules}`;
    }),
  );
}

const escalatedHead = (o: Outcome): string => `${refOf(o.ref)} escalated: ${escalationReason(o)}`;

function supersededOf(all: Outcome[], later: Map<string, Outcome>): Superseded[] {
  return all.flatMap((o) => {
    const next = later.get(o.caseId);
    return o.finalAction === "escalated" && next ? [{ head: escalatedHead(o), later: next }] : [];
  });
}

function verifyLine(o: Outcome, resolvedAt: Record<string, string>): string {
  if (o.verify?.healthy === false) return `${refOf(o.ref)}: verify was not healthy (${o.verify.detail})`;
  return `${refOf(o.ref)}: ${verifyText(o, resolvedAt)}`;
}

function wentWrongOf(f: Pick<Facts, "cases" | "restarts" | "budget" | "resolvedAt" | "superseded">, all: Outcome[], current: Outcome[]): string[] {
  const unhealthy = current.filter((o) => o.verify !== null && (!o.verify.healthy || !o.verify.converged));
  const left = f.budget.capUsd - f.budget.spentUsd;
  const budgetHit = f.budget.capUsd > 0 && (left <= 0 || (left < CODER_ESTIMATE_USD && f.cases.escalated.some(neverCoded)));
  return [
    ...f.superseded.map(supersededText),
    ...f.cases.escalated.map(escalatedHead),
    ...unhealthy.map((o) => verifyLine(o, f.resolvedAt)),
    ...gateFailures(all),
    ...f.restarts.map((r) => `process restarted at ${hhmm(r.resumedAt)}${r.killedAt ? ` (it stopped at ${hhmm(r.killedAt)})` : ""}`),
    ...(budgetHit ? [`Night budget exhausted: $${f.budget.spentUsd.toFixed(2)} of $${f.budget.capUsd.toFixed(2)} spent.`] : []),
  ];
}

/** Older outcomes lack the coder's classification; the surgeon logged it per case and round. */
function withClassifications(all: Outcome[], rows: Record<string, unknown>[]): Outcome[] {
  const found = new Map<string, string>();
  for (const row of rows) {
    const round = /round (\d+)/.exec(String(row.message))?.[1];
    if (typeof row.classification === "string" && round) found.set(`${String(row.caseId)}:${round}`, row.classification);
  }
  return all.map((o) => ({
    ...o,
    rounds: o.rounds.map((r) => {
      const classification = r.coder.classification ?? found.get(`${o.caseId}:${r.round}`);
      return classification ? { ...r, coder: { ...r.coder, classification } } : r;
    }),
  }));
}

function timelineOf(lines: LogLine[], all: Outcome[], health: Record<string, unknown>[]): Facts["timeline"] {
  const drifts = lines.flatMap((l) => {
    const ref = /^drift on (\S+?):/.exec(l.message)?.[1];
    return ref ? [{ ref, at: l.at }] : [];
  });
  const verdicts = all.map((o) => ({ ref: refOf(o.ref), at: o.finishedAt, action: o.finalAction }));
  const kills = new Map<string, { ref: string; at: string }>();
  for (const row of health) {
    const t = row.lastTermination as { reason: string; finishedAt: string } | null;
    if (t?.reason === "OOMKilled") kills.set(`${String(row.pod)}|${t.finishedAt}`, { ref: refOf(row.ref as ResourceRef), at: t.finishedAt });
  }
  return { drifts, verdicts, ooms: [...kills.values()] };
}

/** Everything the morning report says, read only from `runs/<night>/`. */
export function nightFacts(runsDir: string, night: string, nightDir?: string): Facts {
  const dir = nightDir ?? path.join(runsDir, night);
  const rows = readJsonLines(path.join(dir, `night-${night}.jsonl`));
  const lines = logLines(path.join(dir, `night-${night}.jsonl`));
  const all = withClassifications(lastPerCase(readJsonLines(path.join(dir, "outcomes.jsonl"))), rows);
  const { current, later } = splitEpisodes(all);
  const resolvedAt = resolvedOf(lines);
  const superseded = supersededOf(all, later);
  const startedAt = lines.find((l) => /^night shift .* started/.test(l.message))?.at ?? lines[0]?.at ?? null;
  const endedAt = lines.findLast((l) => l.message === "shift over")?.at ?? null;
  const budgetFile = readJson<{ capUsd?: number; spentUsd?: number }>(path.join(dir, "budget.json"), {});
  const budget = { capUsd: round2(budgetFile.capUsd ?? 0), spentUsd: round2(budgetFile.spentUsd ?? 0) };
  const pick = (action: Outcome["finalAction"]): Outcome[] => current.filter((o) => o.finalAction === action);
  const cases = { merged: pick("merged"), reverted: pick("reverted"), ignored: pick("ignored"), escalated: pick("escalated") };
  const names = new Map(all.map((o) => [o.caseId, o.ref.name]));
  const restarts = restartsOf(lines, (id) => names.get(id) ?? id);
  const seen = readJson<SeenEntry[]>(path.join(dir, "seen.json"), []);
  return {
    night,
    startedAt,
    endedAt,
    hoursRun: hoursBetween(startedAt, endedAt ?? lines.at(-1)?.at ?? null),
    ticks: lines.filter((l) => l.message.startsWith("tick:")).length,
    cases,
    superseded,
    resolvedAt,
    repeats: repeatsOf(seen),
    restarts,
    sonar: sonarOf(all, cases.merged),
    coder: coderOf(all),
    budget,
    wentWrong: wentWrongOf({ cases, restarts, budget, resolvedAt, superseded }, all, current),
    timeline: timelineOf(lines, all, readJsonLines(path.join(dir, "health.jsonl"))),
  };
}
