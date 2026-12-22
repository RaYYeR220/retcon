import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULTS } from "../src/config.ts";
import type { RetconConfig } from "../src/config.ts";
import { formatStatus, nightStatus } from "../src/crew/status.ts";
import { lastRecordedAt, liveDeps, pacingOf, recordedWindow, replayDeps, reportDeps, virtualClock } from "../src/wiring.ts";
import { tmpDir } from "./crew/fakes.ts";

const cfg = (runsDir: string): RetconConfig => ({ ...DEFAULTS, runsDir, fleet: { ...DEFAULTS.fleet, repo: "a/b" } });

describe("liveDeps", () => {
  it("names the missing key", async () => {
    await expect(liveDeps(cfg("runs"), "n", { SONAR_TOKEN: "t" })).rejects.toThrow(/NOUS_API_KEY/);
    await expect(liveDeps(cfg("runs"), "n", { NOUS_API_KEY: "k" })).rejects.toThrow(/SONAR_TOKEN/);
    await expect(liveDeps(cfg("runs"), "n", { NOUS_API_KEY: " ", SONAR_TOKEN: "t" })).rejects.toThrow(/NOUS_API_KEY/);
  });
});

describe("reportDeps", () => {
  it("uses the template when no model key is set, and the model when one is", () => {
    const root = tmpDir("retcon-report-");
    const plain = reportDeps(cfg(root), "n1", false, {});
    expect(plain.model).toBeNull();
    expect(plain.publish).toBe(false);
    expect(plain.discordWebhook).toBeUndefined();
    const full = reportDeps(cfg(root), "n1", true, { NOUS_API_KEY: "k", RETCON_DISCORD_WEBHOOK: "https://x/hook" });
    expect(full.model).not.toBeNull();
    expect(full.discordWebhook).toBe("https://x/hook");
  });
});

describe("virtualClock", () => {
  it("moves only when somebody sleeps", async () => {
    const clock = virtualClock(new Date("2026-12-21T22:00:00Z"));
    await clock.sleep(60_000);
    await clock.sleep(-5);
    expect(clock.now().toISOString()).toBe("2026-12-21T22:01:00.000Z");
  });

  it("does not really wait while idle, and divides work sleeps and recorded calls by the work pace", async () => {
    const waits: number[] = [];
    const clock = virtualClock(new Date("2026-12-21T22:00:00Z"), { idle: 0, work: 20 }, async (ms) => void waits.push(ms));
    await clock.sleep(6 * 3600_000);
    expect(waits).toEqual([]);
    clock.busy(true);
    await clock.sleep(40_000);
    await clock.call(90_000, 90_000);
    expect(waits).toEqual([2000, 4500]);
    clock.busy(false);
    await clock.call(90_000, 90_000);
    expect(waits).toEqual([2000, 4500]);
    expect(clock.now().toISOString()).toBe("2026-12-22T04:03:40.000Z");
  });

  it("takes ~0 ms of real time for a whole idle night", async () => {
    const clock = virtualClock(new Date("2026-12-21T22:00:00Z"), { idle: 0, work: 20 });
    const started = Date.now();
    for (let i = 0; i < 1000; i++) await clock.sleep(15_000);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("uses the idle pace between cases when one is given", async () => {
    const waits: number[] = [];
    const clock = virtualClock(new Date(0), { idle: 10, work: 0 }, async (ms) => void waits.push(ms));
    await clock.sleep(1000);
    clock.busy(true);
    await clock.sleep(1000);
    expect(waits).toEqual([100]);
  });
});

describe("pacingOf", () => {
  it("defaults idle to 0 and work to pace, else 0", () => {
    expect(pacingOf({})).toEqual({ idle: 0, work: 0 });
    expect(pacingOf({ pace: 8 })).toEqual({ idle: 0, work: 8 });
    expect(pacingOf({ pace: 8, paceWork: 20, paceIdle: 2 })).toEqual({ idle: 2, work: 20 });
  });
});

describe("recordedWindow", () => {
  it("spans the first call to the last one to finish", () => {
    const rec = (at: string, durationMs: number) => ({ port: "p", method: "m", argsKey: "[]", seq: 0, at, ok: true, durationMs });
    const w = recordedWindow([rec("2026-12-21T22:00:10Z", 0), rec("2026-12-21T22:00:00Z", 0), rec("2026-12-21T22:00:20Z", 5000)]);
    expect(w.start.toISOString()).toBe("2026-12-21T22:00:00.000Z");
    expect(w.end.toISOString()).toBe("2026-12-21T22:00:25.000Z");
    expect(recordedWindow([]).end.getTime()).toBe(recordedWindow([]).start.getTime());
  });
});

describe("lastRecordedAt", () => {
  it("is the start of the latest call", () => {
    const rec = (at: string, durationMs: number) => ({ port: "p", method: "m", argsKey: "[]", seq: 0, at, ok: true, durationMs });
    expect(lastRecordedAt([rec("2026-12-21T22:00:10Z", 0), rec("2026-12-21T22:00:20Z", 5000), rec("2026-12-21T22:00:00Z", 0)]).toISOString()).toBe("2026-12-21T22:00:20.000Z");
    expect(lastRecordedAt([]).getTime()).toBeGreaterThan(0);
  });
});

describe("replayDeps", () => {
  it("builds the same shape from a recording, in a fresh replay directory", async () => {
    const root = tmpDir("retcon-replay-");
    const calls = join(root, "calls.jsonl");
    writeFileSync(calls, `${JSON.stringify({ port: "cluster", method: "hpaTargets", argsKey: '["boutique"]', seq: 0, at: "2026-12-21T22:00:00Z", ok: true, result: [], durationMs: 1 })}\n`);
    const deps = await replayDeps(cfg(root), calls, "n1", { speed: 600 });
    try {
      expect(deps.runsDir).toBe(join(root, "replay-n1"));
      expect(deps.hpaTargets).toEqual([]);
      expect(deps.recordedEnd?.toISOString()).toBe("2026-12-21T22:00:00.000Z");
      expect(deps.clock.now().toISOString()).toBe("2026-12-21T22:00:00.000Z");
      expect(() => deps.cluster.get({ apiVersion: "v1", kind: "X", namespace: "n", name: "z" })).toThrow(/no recorded call/);
    } finally {
      deps.store.close();
    }
  });
});

describe("nightStatus", () => {
  it("counts outcomes by final action and reads the budget", () => {
    const root = tmpDir("retcon-status-");
    mkdirSync(join(root, "n1"));
    writeFileSync(join(root, "n1", "outcomes.jsonl"), `${JSON.stringify({ finalAction: "merged" })}\n${JSON.stringify({ finalAction: "merged" })}\n${JSON.stringify({ finalAction: "escalated" })}\n`);
    writeFileSync(join(root, "n1", "budget.json"), JSON.stringify({ capUsd: 8, spentUsd: 1.5, items: [] }));
    const status = nightStatus(root, "n1", 2);
    expect(status).toMatchObject({ cases: 3, byAction: { merged: 2, escalated: 1 }, openDeliveries: 2, budget: { spentUsd: 1.5, capUsd: 8 } });
    const text = formatStatus(status);
    expect(text).toContain("merged 2, escalated 1");
    expect(text).toContain("$1.50 of $8.00");
  });

  it("reports an empty night", () => {
    const text = formatStatus(nightStatus(tmpDir("retcon-status-"), "nope", 0));
    expect(text).toContain("none");
    expect(text).toContain("no spend recorded");
  });
});
