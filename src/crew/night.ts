import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runDueOmegaDurableTaskSchedules } from "@future-agi/omega-core";
import type { OmegaDurableTaskSchedule, SqliteWorkflowRunStore } from "@future-agi/omega-core";
import { ReplayExhausted } from "../adapters/replay.ts";
import type { DriftCase } from "../domain/types.ts";
import { clockOf, nightId } from "../durability/runlog.ts";
import type { SonarPort } from "../ports/sonar.ts";
import { runCase } from "./case-workflow.ts";
import type { CrewDeps, Outcome } from "./case-workflow.ts";
import type { ResourceRef } from "../domain/types.ts";
import { sampleHealth } from "./health.ts";
import type { HealthLog, HealthObservation } from "./health.ts";
import type { CaseMailbox } from "./mailbox.ts";
import { watchTick } from "./watchman.ts";
import type { WatchResult } from "./watchman.ts";

export type NightOptions = { until: Date; tickSeconds: number; leaseMs: number; night?: string };

export type NightDeps = CrewDeps & {
  mailbox: CaseMailbox;
  health: HealthLog;
  store: SqliteWorkflowRunStore;
  /** The night's own directory (`runs/<night>`): every durability file lives in it. */
  runsDir: string;
  namespaces: string[];
  onNightEnd?: (night: string) => Promise<void>;
  /** Releases what the live wiring holds open (the SonarQube MCP connection); called once at the end of the night. */
  close?: () => Promise<void>;
  /** Set when the night is a replay: the moment of the last recorded call. The shift ends at the first tick after it. */
  recordedEnd?: Date;
};

const STEP_MS = 15_000;
const HEALTH_EVERY_MS = 60_000;
const WORKER_ID = "night-worker";
const SCHEDULE_ID = "watch";
const TASK_ID = "watch-tick";

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The next local time of day `HH:MM` strictly after `now`. */
export function nextTimeOfDay(now: Date, hhmm: string): Date {
  const parts = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!parts || Number(parts[1]) > 23 || Number(parts[2]) > 59) throw new RangeError(`expected HH:MM, got "${hhmm}"`);
  const at = new Date(now);
  at.setHours(Number(parts[1]), Number(parts[2]), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

const RESUME_AT = "18:00";

export type ShiftPlan = { until: Date } | { over: string };

/** When the shift should end, or why it must not start: between the `--until` time and 18:00 the night is already over. */
export function planShift(now: Date, until: string): ShiftPlan {
  const next = nextTimeOfDay(now, until);
  const end = new Date(now);
  end.setHours(next.getHours(), next.getMinutes(), 0, 0);
  const resume = new Date(now);
  const [rh, rm] = RESUME_AT.split(":").map(Number);
  resume.setHours(rh ?? 0, rm ?? 0, 0, 0);
  const endedThisMorning = now.getTime() >= end.getTime() && now.getTime() < resume.getTime();
  if (!endedThisMorning) return { until: next };
  return { over: `the shift ended at ${clockOf(end, false)}; not starting a new one before ${RESUME_AT}` };
}

function readLastRun(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  return (JSON.parse(readFileSync(file, "utf8")) as { lastRunAt?: string }).lastRunAt;
}

/** The watch schedule: an Omega interval schedule whose `lastRunAt` survives a restart in `schedule.json`. */
class TickSchedule {
  private readonly file: string;
  private readonly intervalMs: number;
  private lastRunAt: string | undefined;

  constructor(file: string, intervalMs: number) {
    this.file = file;
    this.intervalMs = intervalMs;
    this.lastRunAt = readLastRun(file);
  }

  schedule(): OmegaDurableTaskSchedule {
    const last = this.lastRunAt === undefined ? {} : { lastRunAt: this.lastRunAt };
    return { scheduleId: SCHEDULE_ID, taskId: TASK_ID, cadence: "interval", intervalMs: this.intervalMs, ...last };
  }

  advance(at: string): void {
    this.lastRunAt = at;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ lastRunAt: at }));
    renameSync(tmp, this.file);
  }

  msUntilDue(now: Date): number {
    return this.lastRunAt === undefined ? 0 : Date.parse(this.lastRunAt) + this.intervalMs - now.getTime();
  }
}

/** One watch tick against the cluster and the fleet repository. */
export function tickOnce(deps: NightDeps, sessionId: string): Promise<WatchResult> {
  const { cluster, githost, mailbox, seen, log, namespaces } = deps;
  return watchTick({ cluster, githost, mailbox, seen, log, namespaces, sessionId, now: () => deps.clock.now() });
}


/** The night's health sampling: the Deployments to watch (listed once per drift tick) and when they were last sampled. */
class HealthWatch {
  private readonly deps: NightDeps;
  private refs: ResourceRef[] | null = null;
  private lastAt = Number.NEGATIVE_INFINITY;

  constructor(deps: NightDeps) {
    this.deps = deps;
  }

  /** Re-list the Deployments, then sample them: run right before each drift tick. */
  async refreshAndSample(): Promise<void> {
    const { cluster, namespaces, log } = this.deps;
    try {
      const live = await cluster.listLive(namespaces, ["Deployment"]);
      this.refs = live.filter((o) => o.kind === "Deployment").map((o) => ({ apiVersion: String(o.apiVersion), kind: "Deployment", namespace: String(o.metadata?.namespace), name: String(o.metadata?.name) }));
    } catch (error) {
      if (!(error instanceof ReplayExhausted)) log.line("system", `health: could not list deployments: ${messageOf(error)}`);
    }
    await this.sample();
  }

  /** Sample between drift ticks once a minute has passed. */
  async sampleIfDue(): Promise<void> {
    if (this.msUntilDue(this.deps.clock.now()) > 0) return;
    if (this.refs === null) await this.refreshAndSample();
    else await this.sample();
  }

  msUntilDue(now: Date): number {
    return this.lastAt + HEALTH_EVERY_MS - now.getTime();
  }

  private async sample(): Promise<void> {
    const { cluster, health, clock, log } = this.deps;
    this.lastAt = clock.now().getTime();
    const onTermination = (o: HealthObservation): void => {
      const t = o.lastTermination;
      if (t) log.line("watchman", `${o.ref.name}: pod ${o.pod} ${t.reason} at ${clockOf(t.finishedAt)} (restarts ${o.restarts})`);
    };
    const onError = (ref: ResourceRef, error: unknown): void => {
      if (!(error instanceof ReplayExhausted)) log.line("system", `health: ${ref.name}: ${messageOf(error)}`);
    };
    await sampleHealth(cluster, this.refs ?? [], health, () => clock.now(), { onTermination, onError });
  }
}

async function guardedTick(deps: NightDeps, sessionId: string, watch: HealthWatch): Promise<Record<string, unknown>> {
  try {
    await watch.refreshAndSample();
    const done = await tickOnce(deps, sessionId);
    return { cases: done.cases.length, delivered: done.delivered.length };
  } catch (error) {
    if (error instanceof ReplayExhausted) return { recordingEnded: true };
    deps.log.line("system", `watch tick failed: ${messageOf(error)}`);
    return { failed: messageOf(error) };
  }
}

/** Ask Omega which schedules are due; its queue is ours: it runs the tick once per run key, then moves `lastRunAt` on. */
async function runDueTicks(deps: NightDeps, sessionId: string, sched: TickSchedule, watch: HealthWatch): Promise<void> {
  const queue = {
    queueDueTask: async (_plan: unknown, context: { scheduleRunKey: string }): Promise<boolean> => {
      const ran = await deps.ledger.once(`tick:${context.scheduleRunKey}`, "tick", () => guardedTick(deps, sessionId, watch));
      sched.advance(deps.clock.now().toISOString());
      return !ran.replayed;
    },
  };
  await runDueOmegaDurableTaskSchedules({ schedules: [sched.schedule()], queue, now: deps.clock.now().toISOString() });
}

function evidenceOf(outcome: Outcome, sonar: SonarPort): string[] {
  const refs = [outcome.pr?.url, outcome.pr ? sonar.dashboardUrl(outcome.pr.number) : null, outcome.mergeSha];
  return refs.filter((r): r is string => typeof r === "string" && r !== "");
}

type Attempt = { outcome: Outcome } | { error: string };

async function attempt(deps: NightDeps, c: DriftCase): Promise<Attempt> {
  try {
    return { outcome: await runCase(c, deps, deps.store) };
  } catch (error) {
    deps.log.line("system", `case ${c.caseId} failed: ${messageOf(error)}`, { caseId: c.caseId });
    return { error: messageOf(error) };
  }
}

/** Run one delivered case to the end and acknowledge its delivery; a failing case is acknowledged `failed`, never thrown. */
export async function settleCase(deps: NightDeps, deliveryId: string, c: DriftCase): Promise<Outcome | null> {
  deps.clock.busy?.(true);
  const done = await attempt(deps, c).finally(() => deps.clock.busy?.(false));
  if ("error" in done) {
    await deps.mailbox.ack(deliveryId, { status: "failed", summary: done.error, evidenceRefs: [] });
    return null;
  }
  const { outcome } = done;
  const summary = `${outcome.finalAction}: ${outcome.intent || outcome.rationale}`;
  await deps.mailbox.ack(deliveryId, { status: "handled", summary, evidenceRefs: evidenceOf(outcome, deps.sonar) });
  return outcome;
}

/** Deliveries a dead process claimed and never acknowledged: finish them before anything new. */
async function resumeInFlight(deps: NightDeps, sessionId: string, outcomes: Outcome[]): Promise<void> {
  for (const caseId of await deps.mailbox.inFlight(sessionId)) {
    const [c, deliveryId] = await Promise.all([deps.mailbox.caseById(sessionId, caseId), deps.mailbox.deliveryOf(sessionId, caseId)]);
    if (!c || !deliveryId) continue;
    deps.log.line("system", `case ${caseId} was in flight; resuming it first`, { caseId });
    const outcome = await settleCase(deps, deliveryId, c);
    if (outcome) outcomes.push(outcome);
  }
}

function waitMs(now: Date, until: Date, sched: TickSchedule, watch: HealthWatch): number {
  return Math.max(1, Math.min(STEP_MS, until.getTime() - now.getTime(), sched.msUntilDue(now), watch.msUntilDue(now)));
}

/** A replayed night is over once the clock has passed its last recorded call: nothing more was recorded to answer. */
function pastRecording(deps: NightDeps): boolean {
  return deps.recordedEnd !== undefined && deps.clock.now().getTime() > deps.recordedEnd.getTime();
}

async function shiftLoop(opts: NightOptions, deps: NightDeps, sessionId: string, outcomes: Outcome[]): Promise<void> {
  const sched = new TickSchedule(path.join(deps.runsDir, "schedule.json"), opts.tickSeconds * 1000);
  const watch = new HealthWatch(deps);
  while (deps.clock.now().getTime() < opts.until.getTime()) {
    const over = pastRecording(deps);
    if (!over) {
      await runDueTicks(deps, sessionId, sched, watch);
      await watch.sampleIfDue();
    }
    const claimed = await deps.mailbox.claim(sessionId, WORKER_ID, opts.leaseMs);
    if (claimed) {
      const outcome = await settleCase(deps, claimed.deliveryId, claimed.c);
      if (outcome) outcomes.push(outcome);
      continue;
    }
    if (over) {
      deps.log.line("system", "end of the recorded night");
      return;
    }
    await deps.clock.sleep(waitMs(deps.clock.now(), opts.until, sched, watch));
  }
}

/** The end of the night never throws: a failed publish is logged, and a restart would only start a second night. */
async function closeNight(deps: NightDeps, night: string): Promise<void> {
  try {
    await deps.onNightEnd?.(night);
  } catch (error) {
    deps.log.line("editor", `could not publish the report: ${messageOf(error)}`);
  }
}

/** One night shift: tick on a schedule, work the delivered cases one at a time, stop at `until`. */
export async function runNight(opts: NightOptions, deps: NightDeps): Promise<{ night: string; outcomes: Outcome[] }> {
  const night = opts.night ?? nightId(deps.clock.now());
  process.env.OMEGA_TOOL_JOURNAL_DIR = path.join(deps.runsDir, "journal");
  const restarted = existsSync(path.join(deps.runsDir, `night-${night}.log`));
  const sessionId = await deps.mailbox.open(night);
  deps.log.line("system", `night shift ${night} started, until ${clockOf(opts.until, false)}`);
  if (restarted) deps.log.line("system", "process restarted; picking up");
  const outcomes: Outcome[] = [];
  await resumeInFlight(deps, sessionId, outcomes);
  await shiftLoop(opts, deps, sessionId, outcomes);
  deps.log.line("system", "shift over");
  await closeNight(deps, night);
  return { night, outcomes };
}
