import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { nightId } from "../durability/runlog.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { ClockPort } from "../ports/clock.ts";
import type { Exec } from "../ports/exec.ts";
import type { Scenario } from "./catalog.ts";

export type ScheduleItem = {
  /** "+HH:MM" from night start */
  at: string;
  /** scenario id */
  scenario?: string;
  traffic?: { users: number; rate: number };
  note?: string;
};

export type ReplayDeps = { exec: Exec; clock: ClockPort; log: RunLog; start: Date; kubectl?: string; runsDir?: string };

const ROLE = "on-call";
const POLL_MS = 20_000;
const MINUTE_MS = 60_000;
const OFFSET_PATTERN = /^\+(\d{2}):([0-5]\d)$/;

/** Milliseconds for an "+HH:MM" offset. */
export function offsetMs(at: string): number {
  const m = OFFSET_PATTERN.exec(at);
  if (!m) throw new Error(`invalid offset "${at}", expected +HH:MM`);
  return (Number(m[1]) * 60 + Number(m[2])) * MINUTE_MS;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function scheduleItem(file: string, raw: unknown, i: number): ScheduleItem {
  const fail = (field: string, problem: string): never => {
    throw new Error(`${file}: item ${i}: ${field}: ${problem}`);
  };
  if (!isObj(raw)) return fail("(item)", "expected a mapping");
  if (typeof raw.at !== "string" || !OFFSET_PATTERN.test(raw.at)) return fail("at", "expected +HH:MM");
  const item: ScheduleItem = { at: raw.at };
  if (raw.scenario !== undefined) {
    if (typeof raw.scenario !== "string" || raw.scenario === "") return fail("scenario", "expected a scenario id");
    item.scenario = raw.scenario;
  }
  if (raw.traffic !== undefined) {
    const t = raw.traffic;
    const positive = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;
    if (!isObj(t) || !positive(t.users) || !positive(t.rate)) return fail("traffic", "expected positive integer users and rate");
    item.traffic = { users: t.users, rate: t.rate };
  }
  if (raw.note !== undefined) {
    if (typeof raw.note !== "string") return fail("note", "expected a string");
    item.note = raw.note;
  }
  return item;
}

/** Read a schedule file (a YAML list of items). */
export function loadSchedule(file: string): ScheduleItem[] {
  const doc: unknown = parse(readFileSync(file, "utf8"));
  if (!Array.isArray(doc)) throw new Error(`${file}: expected a list of schedule items`);
  return doc.map((raw, i) => scheduleItem(file, raw, i));
}

type Command = { argv: string[]; scenario: string | null };

class Replayer {
  private readonly deps: ReplayDeps;
  private readonly logFile: string;
  private readonly kubectl: string;

  constructor(deps: ReplayDeps) {
    this.deps = deps;
    this.kubectl = deps.kubectl ?? "kubectl";
    const dir = path.join(deps.runsDir ?? "runs", nightId(deps.start));
    mkdirSync(dir, { recursive: true });
    this.logFile = path.join(dir, "oncall.jsonl");
  }

  async sleepUntil(targetMs: number): Promise<void> {
    const delay = targetMs - this.deps.clock.now().getTime();
    if (delay > 0) await this.deps.clock.sleep(delay);
  }

  note(message: string, data: Record<string, unknown> = {}): void {
    this.deps.log.line(ROLE, message, data);
  }

  /** Run one kubectl command, record it, and never throw. */
  async run(cmd: Command): Promise<{ code: number; stdout: string }> {
    const [, ...args] = cmd.argv;
    const at = this.deps.clock.now().toISOString();
    let result = { code: 1, stdout: "", stderr: "" };
    try {
      result = await this.deps.exec(this.kubectl, args);
    } catch (err) {
      result.stderr = err instanceof Error ? err.message : String(err);
    }
    const stderr = result.stderr.trim();
    appendFileSync(this.logFile, `${JSON.stringify({ at, scenario: cmd.scenario, argv: [this.kubectl, ...args], code: result.code, stderr })}\n`);
    this.note(`${cmd.argv.join(" ")} -> ${result.code}`, { scenario: cmd.scenario, code: result.code });
    return { code: result.code, stdout: result.stdout };
  }

  setTraffic(t: { users: number; rate: number }): Promise<unknown> {
    const argv = ["kubectl", "-n", "traffic", "set", "env", "deployment/loadgenerator", `USERS=${t.users}`, `RATE=${t.rate}`];
    return this.run({ argv, scenario: null });
  }

  /** A human needs time to get paged, log in and act: wait before touching anything. */
  async react(s: Scenario, afterSec: number | undefined): Promise<void> {
    if (afterSec === undefined) return;
    this.note(`${s.id}: reacting after ${afterSec} s`);
    await this.deps.clock.sleep(afterSec * 1000);
  }

  async waitForOom(s: Scenario, waitFor: NonNullable<Scenario["waitFor"]>): Promise<void> {
    const argv = ["kubectl", "-n", "boutique", "get", "pods", "-l", `app=${waitFor.target}`, "-o", "json"];
    const deadline = this.deps.clock.now().getTime() + waitFor.timeoutMin * MINUTE_MS;
    this.note(`${s.id}: waiting for ${waitFor.target} to be ${waitFor.event}`);
    while (this.deps.clock.now().getTime() < deadline) {
      const res = await this.run({ argv, scenario: s.id });
      if (res.code === 0 && hasOomKilled(res.stdout)) {
        this.note(`${s.id}: ${waitFor.target} ${waitFor.event} observed`);
        await this.react(s, waitFor.afterSec);
        return;
      }
      await this.deps.clock.sleep(POLL_MS);
    }
    this.note(`${s.id}: timed out after ${waitFor.timeoutMin} min waiting for ${waitFor.target} ${waitFor.event}; going ahead`);
  }

  async playScenario(s: Scenario): Promise<void> {
    if (s.waitFor) await this.waitForOom(s, s.waitFor);
    const started = this.deps.clock.now().getTime();
    for (const step of s.steps) {
      await this.sleepUntil(started + offsetMs(step.at));
      this.note(`${s.id}: ${step.note}`);
      for (const line of step.run) await this.run({ argv: line.trim().split(/\s+/), scenario: s.id });
    }
  }

  async play(item: ScheduleItem, scenario: Scenario | undefined): Promise<void> {
    await this.sleepUntil(this.deps.start.getTime() + offsetMs(item.at));
    if (item.note) this.note(`${item.at} ${item.note}`);
    if (item.traffic) await this.setTraffic(item.traffic);
    if (scenario) await this.playScenario(scenario);
  }
}

function oomIn(status: unknown): boolean {
  if (!isObj(status)) return false;
  return ["lastState", "state"].some((key) => {
    const state = status[key];
    return isObj(state) && isObj(state.terminated) && state.terminated.reason === "OOMKilled";
  });
}

function hasOomKilled(podsJson: string): boolean {
  let doc: unknown;
  try {
    doc = JSON.parse(podsJson);
  } catch {
    return false;
  }
  if (!isObj(doc) || !Array.isArray(doc.items)) return false;
  return doc.items.some((pod) => isObj(pod) && isObj(pod.status) && Array.isArray(pod.status.containerStatuses) && pod.status.containerStatuses.some(oomIn));
}

function resolve(items: ScheduleItem[], catalog: Scenario[]): { item: ScheduleItem; scenario?: Scenario }[] {
  const byId = new Map(catalog.map((s) => [s.id, s]));
  return items
    .map((item) => {
      offsetMs(item.at);
      if (item.scenario === undefined) return { item };
      const scenario = byId.get(item.scenario);
      if (!scenario) throw new Error(`unknown scenario ${item.scenario} at ${item.at}`);
      return { item, scenario };
    })
    .sort((a, b) => offsetMs(a.item.at) - offsetMs(b.item.at));
}

/** Play the night: at each offset change the traffic and/or act out a scenario. Command failures are logged, never thrown. */
export async function runSchedule(items: ScheduleItem[], catalog: Scenario[], deps: ReplayDeps): Promise<void> {
  const plan = resolve(items, catalog);
  const replayer = new Replayer(deps);
  for (const { item, scenario } of plan) await replayer.play(item, scenario);
}
