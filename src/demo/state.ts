import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { SqliteWorkflowRunStore, createWorkflowCheckpointer, workflowThreadState } from "@future-agi/omega-core";

export type NodeStatus = "done" | "running" | "pending";
export type CaseNode = { id: string; status: NodeStatus };
export type CaseView = { ref: string; verdict: string | null; finalAction: string | null; nodes: CaseNode[] };
export type EffectView = { key: string; kind: string; count: number };
export type RestartView = {
  /** When the new process logged `process restarted` (same as `resumedAt`). */
  at: string;
  /** Every case the new process picked up, in order. */
  resumed: string[];
  /** The last thing the old process logged before it died. */
  killedAt: string | null;
  /** When the new process came back. */
  resumedAt: string;
  /** Cases that were claimed but not acknowledged when the process was killed. */
  inFlight: string[];
  /** Finished steps (journalled tool calls that had already succeeded) that the new process replayed instead of running again. */
  replayedSteps: number;
  /** External effects that ran more than once; must be 0. */
  reExecuted: number;
  /** The node each resumed case picked up at. */
  resumedNodes: Record<string, string>;
  /** One sentence for the page. */
  sentence: string;
};
export type JournalCounts = { succeeded: number; started: number; failed: number };

export type DemoState = {
  log: string[];
  cases: Record<string, CaseView>;
  effects: EffectView[];
  duplicates: string[];
  restarts: RestartView[];
  journal: JournalCounts;
  finished: boolean;
};

type Obj = Record<string, any>;
type Checkpoint = { done: Set<string>; next: string[]; verdict: string | null; ended: boolean };

const LOG_TAIL = 200;
const SQLITE_TIMEOUT_MS = 1500;

/** The nodes a case passes through after `investigate`, by verdict: what is still ahead of it. */
const PATHS: Record<string, string[]> = {
  KEEP: ["codify_1", "gate_1", "merge", "verify_merge", "record"],
  KEEP_CLEAN: ["codify_1", "gate_1", "merge", "verify_merge", "record"],
  REVERT: ["revert", "verify_revert", "record"],
  IGNORE: ["note", "record"],
  ESCALATE: ["note", "record"],
};
const SPINE = ["investigate"];

function readText(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** Parsed JSON lines; a torn line left by a killed writer is skipped. */
function jsonLines(file: string): Obj[] {
  const rows: Obj[] = [];
  for (const line of readText(file).split("\n")) {
    if (line.trim() === "") continue;
    const row = parseJson(line);
    if (row) rows.push(row);
  }
  return rows;
}

function parseJson(line: string): Obj | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as Obj) : null;
  } catch {
    return null; // a torn trailing write from a killed process
  }
}

export function effectsOf(file: string): { effects: EffectView[]; duplicates: string[] } {
  const seen = new Map<string, { kind: string; at: string; count: number }>();
  for (const row of jsonLines(file)) {
    const key = String(row.key);
    const prior = seen.get(key);
    if (prior) prior.count += 1;
    else seen.set(key, { kind: String(row.kind), at: String(row.at ?? ""), count: 1 });
  }
  const sorted = [...seen.entries()].sort((a, b) => a[1].at.localeCompare(b[1].at));
  const effects = sorted.map(([key, v]) => ({ key, kind: v.kind, count: v.count }));
  return { effects, duplicates: effects.filter((e) => e.count > 1).map((e) => e.key) };
}

/** Latest status of each tool-journal record: a record is `started` until its `succeeded` or `failed` line lands. */
export function journalCounts(dir: string): JournalCounts {
  const latest = new Map<string, string>();
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") || f.endsWith(".jsonl")) : [];
  for (const file of files) {
    for (const row of jsonLines(path.join(dir, file))) latest.set(String(row.recordId), String(row.status));
  }
  const counts: JournalCounts = { succeeded: 0, started: 0, failed: 0 };
  for (const status of latest.values()) {
    if (status === "succeeded" || status === "started" || status === "failed") counts[status] += 1;
  }
  return counts;
}

const LOG_HEAD = /^(\d\d:\d\d:\d\d)\s+\S+\s+/;
const LINE_BREAK = /[\n\r\u2028\u2029]/;
const DRIFT_MARK = "drift on ";
const HAS_SPACE = /\s/;

/** A run-log line split into its `hh:mm:ss` time and its message (the role column dropped), or null. */
export function parseLogLine(line: string): { time: string; message: string } | null {
  const head = LOG_HEAD.exec(line);
  if (!head) return null;
  const message = line.slice(head[0].length);
  return LINE_BREAK.test(message) ? null : { time: head[1] as string, message };
}

function isToken(s: string): boolean {
  return s.length > 0 && !HAS_SPACE.test(s);
}

/** `drift on Deployment/cart: 1 field(s) by x → case abc123` gives its resource ref and case id, or null. */
export function parseDriftLine(line: string): { kind: string; name: string; caseId: string } | null {
  const start = line.indexOf(DRIFT_MARK);
  if (start < 0) return null;
  const rest = line.slice(start + DRIFT_MARK.length);
  const slash = rest.indexOf("/", 1);
  const colon = rest.indexOf(":", slash + 2);
  if (slash < 0 || colon < 0) return null;
  const [kind, name] = [rest.slice(0, slash), rest.slice(slash + 1, colon)];
  const tail = rest.slice(colon + 1).trimEnd();
  const cut = tail.lastIndexOf(" ");
  const caseId = tail.slice(cut + 1);
  const lead = tail.slice(0, Math.max(cut, 0));
  const found = cut >= 0 && lead.endsWith("case") && !LINE_BREAK.test(lead);
  return found && isToken(kind) && isToken(name) && isToken(caseId) ? { kind, name, caseId } : null;
}
const RESUME_LINE = /^case (\S+?)(?: was in flight|: resumed at)/;
const IN_FLIGHT_LINE = /^case (\S+?) was in flight/;
const RESUMED_AT_LINE = /^case (\S+?): resumed at (\S+) \((\d+) finished steps? replayed\)/;
const SHIFT_STARTED = /^night shift \S+ started/;

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** `Killed at 03:12:44. Back at 03:12:47. Resumed case 4161e9cf at gate_1; 3 finished steps replayed from the journal; 0 external effects repeated.` */
export function restartSentence(r: RestartView): string {
  const killed = r.killedAt ? `Killed at ${r.killedAt}. ` : "";
  const resumed = r.resumed.map((id) => (r.resumedNodes[id] ? `${id} at ${r.resumedNodes[id]}` : id));
  const head = resumed.length === 0 ? "No case was in flight" : `Resumed ${resumed.length === 1 ? "case" : "cases"} ${resumed.join(", ")}`;
  return `${killed}Back at ${r.resumedAt}. ${head}; ${plural(r.replayedSteps, "finished step")} replayed from the journal; ${plural(r.reExecuted, "external effect")} repeated.`;
}

function newRestart(at: string, killedAt: string | null, reExecuted: number): RestartView {
  return { at, resumedAt: at, killedAt, resumed: [], inFlight: [], replayedSteps: 0, reExecuted, resumedNodes: {}, sentence: "" };
}

function noteResume(r: RestartView, message: string): void {
  const id = RESUME_LINE.exec(message)?.[1];
  if (!id) return;
  if (!r.resumed.includes(id)) r.resumed.push(id);
  const flying = IN_FLIGHT_LINE.exec(message)?.[1];
  if (flying && !r.inFlight.includes(flying)) r.inFlight.push(flying);
  const at = RESUMED_AT_LINE.exec(message);
  if (at) {
    r.resumedNodes[id] = at[2] as string;
    r.replayedSteps += Number(at[3]);
  }
}

/**
 * Each `process restarted` line with what the new process picked up before anything else.
 * `reExecuted` is the number of external effects that ran more than once (the page must show 0).
 */
export function restartsOf(lines: string[], reExecuted = 0): RestartView[] {
  const restarts: RestartView[] = [];
  let lastBefore: string | null = null;
  let awaitingBack: RestartView | null = null;
  for (const line of lines) {
    const parsed = parseLogLine(line);
    if (!parsed) continue;
    const { time, message } = parsed;
    if (message.startsWith("process restarted")) {
      awaitingBack = newRestart(time, lastBefore, reExecuted);
      restarts.push(awaitingBack);
    } else {
      const last = restarts.at(-1);
      if (last) noteResume(last, message);
      if (awaitingBack) awaitingBack.resumedAt = time;
      awaitingBack = null;
    }
    if (!SHIFT_STARTED.test(message) && !message.startsWith("process restarted")) lastBefore = time;
  }
  for (const r of restarts) r.sentence = restartSentence(r);
  return restarts;
}

function refsFromLog(lines: string[]): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of lines) {
    const drift = parseDriftLine(line);
    if (drift) refs.set(drift.caseId, `${drift.kind}/${drift.name}`);
  }
  return refs;
}

function refText(ref: Obj | undefined): string {
  return ref ? `${ref.kind}/${ref.name}` : "";
}

async function checkpointsOf(dbFile: string): Promise<Map<string, Checkpoint>> {
  const out = new Map<string, Checkpoint>();
  if (!existsSync(dbFile)) return out;
  const store = await SqliteWorkflowRunStore.open(dbFile, { timeoutMs: SQLITE_TIMEOUT_MS });
  try {
    const checkpointer = createWorkflowCheckpointer({ store, maxCheckpoints: Infinity });
    for (const run of await store.list()) {
      const id = run.metadata?.threadId;
      if (typeof id !== "string" || out.has(id)) continue;
      const snap = await workflowThreadState(checkpointer, id);
      if (snap) out.set(id, checkpointOf(snap));
    }
  } finally {
    store.close();
  }
  return out;
}

function checkpointOf(snap: { status: string; nextNodeIds: readonly string[]; state: Obj }): Checkpoint {
  const steps: Obj[] = snap.state.steps ?? [];
  const done = new Set(steps.filter((s) => s.status === "succeeded").map((s) => String(s.nodeId)));
  const verdict = snap.state.nodes?.investigate?.content?.verdict;
  return { done, next: [...snap.nextNodeIds], verdict: typeof verdict === "string" ? verdict : null, ended: snap.status === "succeeded" };
}

function nodesOf(cp: Checkpoint | undefined, verdict: string | null, settled: boolean): CaseNode[] {
  const ahead = verdict ? (PATHS[verdict] ?? []) : [];
  const ids = [...SPINE, ...ahead];
  for (const id of [...(cp?.done ?? []), ...(cp?.next ?? [])]) if (!ids.includes(id) && id !== "input" && id !== "output") ids.push(id);
  return ids.map((id) => ({ id, status: settled ? "done" : statusOf(id, cp) }));
}

function statusOf(id: string, cp: Checkpoint | undefined): NodeStatus {
  if (cp?.done.has(id)) return "done";
  return cp && !cp.ended && cp.next.includes(id) ? "running" : "pending";
}

function buildCases(cps: Map<string, Checkpoint>, outcomes: Obj[], logRefs: Map<string, string>): Record<string, CaseView> {
  const byId = new Map<string, Obj>(outcomes.map((o) => [String(o.caseId), o]));
  const ids = new Set<string>([...logRefs.keys(), ...cps.keys(), ...byId.keys()]);
  const cases: Record<string, CaseView> = {};
  for (const id of ids) {
    const cp = cps.get(id);
    const outcome = byId.get(id);
    const verdict = (outcome?.verdict as string | undefined) ?? cp?.verdict ?? null;
    const ref = outcome ? refText(outcome.ref) : (logRefs.get(id) ?? "");
    cases[id] = { ref, verdict, finalAction: (outcome?.finalAction as string | undefined) ?? null, nodes: nodesOf(cp, verdict, outcome !== undefined) };
  }
  return cases;
}

async function safeCheckpoints(dbFile: string): Promise<Map<string, Checkpoint>> {
  try {
    return await checkpointsOf(dbFile);
  } catch {
    return new Map(); // the worker has the database locked mid-write; the next poll reads it
  }
}

/** What the demo page shows, read from the night's files; it only reads, so it is safe next to a running worker. */
export async function demoState(runsDir: string, night: string): Promise<DemoState> {
  const dir = path.join(runsDir, night);
  const lines = readText(path.join(dir, `night-${night}.log`)).split("\n").filter((l) => l.trim() !== "");
  const cps = await safeCheckpoints(path.join(dir, "runs.sqlite"));
  const { effects, duplicates } = effectsOf(path.join(dir, "effects.jsonl"));
  return {
    log: lines.slice(-LOG_TAIL),
    cases: buildCases(cps, jsonLines(path.join(dir, "outcomes.jsonl")), refsFromLog(lines)),
    effects,
    duplicates,
    restarts: restartsOf(lines, duplicates.length),
    journal: journalCounts(path.join(dir, "journal")),
    finished: lines.some((l) => l.includes("shift over")),
  };
}
