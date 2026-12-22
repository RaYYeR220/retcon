import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nextTimeOfDay, planShift, runNight, tickOnce } from "../../src/crew/night.ts";
import type { NightDeps } from "../../src/crew/night.ts";
import { finding, makeRig } from "../support/rig.ts";
import { fakeClock, tmpDir } from "./fakes.ts";

const NIGHT = "2026-12-21";
const SLOW_MS = 60_000;
const opts = (clockStart: Date, seconds: number) => ({ until: new Date(clockStart.getTime() + seconds * 1000), tickSeconds: 300, leaseMs: 60_000, night: NIGHT });

const open: NightDeps[] = [];
afterEach(() => {
  for (const d of open.splice(0)) d.store.close();
});

async function rig(dir: string, clock = fakeClock(), calls = { n: 0 }) {
  const deps = await makeRig({
    dir,
    night: NIGHT,
    clock,
    investigateFn: async () => {
      calls.n++;
      return finding("IGNORE");
    },
  });
  open.push(deps);
  return { deps, clock, calls };
}

const logOf = (dir: string): string => readFileSync(join(dir, `night-${NIGHT}.log`), "utf8");

describe("runNight health sampling", () => {
  it("samples every 60 s between drift ticks on the virtual clock and logs a new termination once", async () => {
    const dir = tmpDir("retcon-night-health-");
    const { deps, clock } = await rig(dir);
    const start = clock.now().getTime();
    const sampledAt: number[] = [];
    deps.cluster.pods = async (ref) => {
      sampledAt.push((clock.now().getTime() - start) / 1000);
      return ref.name === "cartservice"
        ? [{ name: "cart-a", ready: false, restarts: 2, lastTermination: { reason: "OOMKilled", finishedAt: "2026-12-21T02:00:30Z" }, imageIDs: [], startedAt: null }]
        : [];
    };
    await runNight(opts(clock.now(), 400), deps);
    expect([...new Set(sampledAt)]).toEqual([0, 60, 120, 180, 240, 300, 360]);
    expect(sampledAt.filter((s) => s === 0).length).toBeGreaterThan(0);
    const text = logOf(dir);
    expect(text.match(/watchman\s+cartservice: pod cart-a OOMKilled at \d\d:\d\d:\d\d \(restarts 2\)/g)).toHaveLength(1);
    expect(readFileSync(join(dir, "health.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  }, SLOW_MS);
});

describe("runNight", () => {
  it("delivers on the first tick, settles every case and watches again on the second", async () => {
    const dir = tmpDir("retcon-night-");
    const { deps, clock, calls } = await rig(dir);
    const ended: string[] = [];
    deps.onNightEnd = async (n) => {
      ended.push(n);
    };
    const result = await runNight(opts(clock.now(), 400), deps);
    expect(result.night).toBe(NIGHT);
    expect(result.outcomes).toHaveLength(6);
    expect(calls.n).toBe(6);
    expect(await deps.mailbox.pending(await deps.mailbox.open(NIGHT))).toBe(0);
    const text = logOf(dir);
    expect(text).toMatch(/system\s+night shift 2026-12-21 started, until \d\d:\d\d/);
    expect(text.match(/watchman\s+tick:/g)).toHaveLength(2);
    expect(text).toContain("shift over");
    expect(text).not.toContain("process restarted");
    expect(ended).toEqual([NIGHT]);
    expect(existsSync(join(dir, "schedule.json"))).toBe(true);
    expect(readFileSync(join(dir, "outcomes.jsonl"), "utf8").trim().split("\n")).toHaveLength(6);
  }, SLOW_MS);

  it("ends a replayed night at the first tick after the recording", async () => {
    const dir = tmpDir("retcon-night-");
    const { deps, clock } = await rig(dir);
    deps.recordedEnd = new Date(clock.now().getTime() + 100_000);
    const result = await runNight(opts(clock.now(), 3600), deps);
    expect(result.outcomes).toHaveLength(6);
    const text = logOf(dir);
    expect(text.match(/watchman\s+tick:/g)).toHaveLength(1);
    expect(text).toMatch(/system\s+end of the recorded night\n[^\n]*system\s+shift over/);
    expect(clock.elapsed()).toBeLessThan(200_000);
  }, SLOW_MS);

  it("tells the clock when a case starts and finishes", async () => {
    const dir = tmpDir("retcon-night-");
    const { deps, clock } = await rig(dir);
    const flags: boolean[] = [];
    clock.busy = (flag) => void flags.push(flag);
    await runNight(opts(clock.now(), 400), deps);
    expect(flags).toHaveLength(12);
    expect(flags.filter(Boolean)).toHaveLength(6);
    expect(flags.at(-1)).toBe(false);
    expect(flags.every((f, i) => f === (i % 2 === 0))).toBe(true);
  }, SLOW_MS);

  it("does not deliver settled cases again after a restart", async () => {
    const dir = tmpDir("retcon-night-");
    const first = await rig(dir);
    await runNight(opts(first.clock.now(), 400), first.deps);
    const second = await rig(dir, first.clock, first.calls);
    const result = await runNight(opts(second.clock.now(), 700), second.deps);
    expect(result.outcomes).toEqual([]);
    expect(first.calls.n).toBe(6);
    const text = logOf(dir);
    expect(text).toContain("process restarted; picking up");
    expect(text).not.toContain("was in flight");
  }, SLOW_MS);

  it("finishes a case that was claimed but never acknowledged before anything new", async () => {
    const dir = tmpDir("retcon-night-");
    const before = await rig(dir);
    const sessionId = await before.deps.mailbox.open(NIGHT);
    await tickOnce(before.deps, sessionId);
    const claimed = await before.deps.mailbox.claim(sessionId, "night-worker", 3_600_000);
    expect(claimed).not.toBeNull();
    const after = await rig(dir, before.clock, before.calls);
    const result = await runNight(opts(after.clock.now(), 1), after.deps);
    expect(result.outcomes).toHaveLength(6);
    expect(result.outcomes[0].caseId).toBe(claimed?.c.caseId);
    const text = logOf(dir);
    expect(text).toContain(`case ${claimed?.c.caseId} was in flight; resuming it first`);
    expect(text).toContain("process restarted; picking up");
  }, SLOW_MS);

  it("acknowledges a failing case as failed and keeps going", async () => {
    const dir = tmpDir("retcon-night-");
    const { deps, clock } = await rig(dir);
    let first = true;
    deps.investigateFn = async () => {
      if (first) {
        first = false;
        throw new Error("model fell over");
      }
      return finding("IGNORE");
    };
    const result = await runNight(opts(clock.now(), 1), deps);
    expect(result.outcomes).toHaveLength(5);
    expect(logOf(dir)).toContain("failed: ");
  }, SLOW_MS);
});

describe("runNight end of night", () => {
  it("logs a failing publish, still says the shift is over and returns normally", async () => {
    const dir = tmpDir("retcon-night-end-");
    const { deps, clock } = await rig(dir);
    deps.onNightEnd = async () => {
      throw new Error("GitHub said 502");
    };
    const result = await runNight(opts(clock.now(), 1), deps);
    expect(result.night).toBe(NIGHT);
    const text = logOf(dir);
    expect(text).toMatch(/editor\s+could not publish the report: GitHub said 502/);
    expect(text.indexOf("shift over")).toBeGreaterThan(-1);
    expect(text.indexOf("shift over")).toBeLessThan(text.indexOf("could not publish"));
  }, SLOW_MS);

  it("logs the message of a thrown non-Error too", async () => {
    const dir = tmpDir("retcon-night-end-");
    const { deps, clock } = await rig(dir);
    deps.onNightEnd = () => Promise.reject("plain text");
    await runNight(opts(clock.now(), 1), deps);
    expect(logOf(dir)).toContain("could not publish the report: plain text");
  }, SLOW_MS);
});

describe("planShift", () => {
  it("refuses to start between the end time and 18:00", () => {
    const plan = planShift(new Date(2026, 11, 22, 8, 5, 0), "08:00");
    expect(plan).toEqual({ over: "the shift ended at 08:00; not starting a new one before 18:00" });
    expect(planShift(new Date(2026, 11, 22, 8, 0, 0), "08:00")).toHaveProperty("over");
    expect(planShift(new Date(2026, 11, 22, 17, 59, 0), "08:00")).toHaveProperty("over");
  });

  it("schedules the next end time otherwise", () => {
    expect(planShift(new Date(2026, 11, 22, 18, 0, 0), "08:00")).toEqual({ until: new Date(2026, 11, 23, 8, 0, 0) });
    expect(planShift(new Date(2026, 11, 21, 22, 0, 0), "08:00")).toEqual({ until: new Date(2026, 11, 22, 8, 0, 0) });
    expect(planShift(new Date(2026, 11, 22, 0, 30, 0), "08:00")).toEqual({ until: new Date(2026, 11, 22, 8, 0, 0) });
    expect(planShift(new Date(2026, 11, 22, 7, 59, 0), "08:00")).toEqual({ until: new Date(2026, 11, 22, 8, 0, 0) });
  });

  it("handles month ends", () => {
    expect(planShift(new Date(2026, 0, 31, 22, 0, 0), "08:00")).toEqual({ until: new Date(2026, 1, 1, 8, 0, 0) });
    expect(planShift(new Date(2026, 0, 31, 8, 5, 0), "08:00")).toHaveProperty("over");
  });

  it("rejects text that is not HH:MM", () => {
    expect(() => planShift(new Date(), "soon")).toThrow(/HH:MM/);
  });
});

describe("nextTimeOfDay", () => {
  it("picks the next occurrence, today or tomorrow", () => {
    const now = new Date(2026, 11, 21, 22, 0, 0);
    expect(nextTimeOfDay(now, "07:00")).toEqual(new Date(2026, 11, 22, 7, 0, 0));
    expect(nextTimeOfDay(now, "23:30")).toEqual(new Date(2026, 11, 21, 23, 30, 0));
  });

  it("rejects text that is not HH:MM", () => {
    expect(() => nextTimeOfDay(new Date(), "7am")).toThrow(/HH:MM/);
    expect(() => nextTimeOfDay(new Date(), "25:00")).toThrow(/HH:MM/);
  });
});
