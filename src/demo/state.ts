import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { SqliteWorkflowRunStore, createWorkflowCheckpointer, workflowThreadState } from "@future-agi/omega-core";

export type NodeStatus = "done" | "running" | "pending";
export type CaseNode = { id: string; status: NodeStatus };
export type CaseView = { ref: string; verdict: string | null; finalAction: string | null; nodes: CaseNode[] };
export type EffectView = { key: string; kind: string; count: number };
export type RestartView = { at: string; resumed: string[] };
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

const LOG_LINE = /^(\d\d:\d\d:\d\d)\s+(\S+)\s+(.*)$/;
const DRIFT_LINE = /drift on (\S+?)\/(\S+?):.*case (\S+)\s*$/;
const RESUME_LINE = /^case (\S+?)(?: was in flight|: resumed at)/;

/** Each `process restarted` line with the cases the new process picked up before anything else. */
export function restartsOf(lines: string[]): RestartView[] {
  const restarts: RestartView[] = [];
  for (const line of lines) {
    const m = LOG_LINE.exec(line);
    if (!m) continue;
    const message = m[3] as string;
    if (message.startsWith("process restarted")) {
      restarts.push({ at: m[1] as string, resumed: [] });
      continue;
    }
    const resumed = RESUME_LINE.exec(message)?.[1];
    const last = restarts.at(-1);
    if (resumed && last && !last.resumed.includes(resumed)) last.resumed.push(resumed);
  }
  return restarts;
}

function refsFromLog(lines: string[]): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of lines) {
    const m = DRIFT_LINE.exec(line);
    if (m) refs.set(m[3] as string, `${m[1]}/${m[2]}`);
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
    restarts: restartsOf(lines),
    journal: journalCounts(path.join(dir, "journal")),
    finished: lines.some((l) => l.includes("shift over")),
  };
}
