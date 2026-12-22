import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunLog, nightId, resumePoint } from "../../src/durability/runlog.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("RunLog", () => {
  it("writes the text log and the jsonl log, creating the dir", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "retcon-log-"));
    dirs.push(base);
    const dir = path.join(base, "deep", "logs");
    const now = new Date(2026, 11, 22, 3, 4, 5);
    const log = new RunLog(dir, "2026-12-21", { now: () => now });
    log.line("detective", "found drift", { cases: 3 });
    log.line("a-very-long-role-name", "second");
    const text = readFileSync(path.join(dir, "night-2026-12-21.log"), "utf8").split("\n");
    expect(text[0]).toBe("03:04:05  detective    found drift");
    expect(text[1]).toBe("03:04:05  a-very-long-role-name  second");
    const rows = readFileSync(path.join(dir, "night-2026-12-21.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows[0]).toEqual({ at: now.toISOString(), role: "detective", message: "found drift", cases: 3 });
    expect(rows[1].role).toBe("a-very-long-role-name");
  });

  it("defaults to the system clock", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "retcon-log-"));
    dirs.push(base);
    new RunLog(base, "n").line("r", "m");
    expect(readFileSync(path.join(base, "night-n.log"), "utf8")).toMatch(/^\d\d:\d\d:\d\d {2}r {12}m\n$/);
  });
});

describe("resumePoint", () => {
  it("is the time of the last whole line of the night's jsonl log, null without one", () => {
    const base = mkdtempSync(path.join(os.tmpdir(), "retcon-log-"));
    dirs.push(base);
    expect(resumePoint(base, "n")).toBeNull();
    writeFileSync(path.join(base, "night-n.jsonl"), "");
    expect(resumePoint(base, "n")).toBeNull();
    const log = new RunLog(base, "n", { now: () => new Date("2026-12-22T01:04:33.000Z") });
    log.line("r", "m");
    appendFileSync(path.join(base, "night-n.jsonl"), '{"at":"2026-12-22T');
    expect(resumePoint(base, "n")?.toISOString()).toBe("2026-12-22T01:04:33.000Z");
  });
});

describe("nightId", () => {
  it("is the date the night started", () => {
    expect(nightId(new Date(2026, 11, 22, 3, 0))).toBe("2026-12-21");
    expect(nightId(new Date(2026, 11, 22, 11, 59))).toBe("2026-12-21");
    expect(nightId(new Date(2026, 11, 22, 12, 0))).toBe("2026-12-22");
    expect(nightId(new Date(2026, 11, 22, 20, 0))).toBe("2026-12-22");
    expect(nightId(new Date(2027, 0, 1, 2, 0))).toBe("2026-12-31");
  });
});
