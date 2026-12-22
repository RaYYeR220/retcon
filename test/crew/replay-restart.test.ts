import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { argsKey } from "../../src/adapters/record.ts";
import type { CallRecord } from "../../src/adapters/record.ts";
import { WATCHED_KINDS } from "../../src/domain/cases.ts";
import { resumePoint } from "../../src/durability/runlog.ts";
import { tmpDir } from "./fakes.ts";

const CHILD = join(import.meta.dirname, "..", "support", "replay-child.ts");
const NIGHT = "n1";
const T0 = Date.UTC(2026, 11, 21, 23, 14, 33);
const TICK_MS = 64_000; // the 60 s interval plus the 4 s the four recorded calls of a tick take
const TICKS = 12;
const WAIT_MS = 60_000;

function call(port: string, method: string, args: unknown[], at: number, result: unknown): CallRecord {
  return { port, method, argsKey: argsKey(args), seq: 0, at: new Date(at).toISOString(), ok: true, result, durationMs: 1000 };
}

/** A night with no drift: the startup lookup once, then per tick the four calls a watch tick makes. */
function recording(): CallRecord[] {
  const out = [call("cluster", "hpaTargets", ["boutique"], T0 - 1000, [])];
  for (let k = 0; k < TICKS; k++) {
    const at = T0 + k * TICK_MS;
    out.push(call("cluster", "listLive", [["boutique"], ["Deployment"]], at, []));
    out.push(call("githost", "syncFleet", [], at + 1000, "abcdef1234567"));
    out.push(call("githost", "renderDesired", ["abcdef1234567"], at + 2000, []));
    out.push(call("cluster", "listLive", [["boutique"], WATCHED_KINDS], at + 3000, []));
  }
  return out;
}

const textOf = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");

async function waitFor(file: string, enough: (text: string) => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!enough(textOf(file))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting on ${file}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function start(calls: string, dir: string, paceIdle: number): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [CHILD, calls, dir, NIGHT, String(paceIdle)], { stdio: "ignore" });
  return { child, exited: new Promise((resolve) => child.on("exit", (code) => resolve(code))) };
}

const rowsOf = (dir: string): { at: string; message: string }[] =>
  textOf(join(dir, `night-${NIGHT}.jsonl`)).split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));

describe("a replay restarted on the same runs dir", () => {
  it("carries on from the kill instead of replaying the night from its start", async () => {
    const dir = tmpDir("retcon-replay-restart-");
    const calls = join(dir, "calls.jsonl");
    writeFileSync(calls, `${recording().map((r) => JSON.stringify(r)).join("\n")}\n`);

    const first = start(calls, dir, 100);
    await waitFor(join(dir, `night-${NIGHT}.log`), (t) => (t.match(/watchman\s+tick:/g) ?? []).length >= 4);
    first.child.kill("SIGKILL");
    await first.exited;
    const killedAt = resumePoint(dir, NIGHT) as Date;
    const before = rowsOf(dir).length;
    expect(killedAt.getTime()).toBeGreaterThan(T0);
    expect(textOf(join(dir, `night-${NIGHT}.log`))).not.toContain("shift over");

    const second = start(calls, dir, 0);
    expect(await second.exited).toBe(0);

    const rows = rowsOf(dir);
    expect(Date.parse(rows[before]?.at as string)).toBeGreaterThanOrEqual(killedAt.getTime());
    expect(rows[before + 1]?.message).toBe("process restarted; picking up");
    const times = rows.map((r) => Date.parse(r.at));
    expect(times.every((t, i) => i === 0 || t >= (times[i - 1] as number))).toBe(true);
    expect(rows.at(-1)?.message).toBe("shift over");
    expect(rows.some((r) => r.message.startsWith("watch tick failed"))).toBe(false);

    const keys = textOf(join(dir, "effects.jsonl")).split("\n").filter((l) => l.trim() !== "").map((l) => (JSON.parse(l) as { key: string }).key);
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(keys.length);
  }, 120_000);
});
