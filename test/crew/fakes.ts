import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunLog } from "../../src/durability/runlog.ts";
import type { ClockPort } from "../../src/ports/clock.ts";

export function fakeClock(startMs = Date.UTC(2026, 11, 21, 2, 0, 0)): ClockPort & { elapsed(): number } {
  let t = startMs;
  return {
    now: () => new Date(t),
    sleep: async (ms: number) => {
      t += ms;
    },
    elapsed: () => t - startMs,
  };
}

export function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function testLog(dir: string): RunLog {
  return new RunLog(dir, "test");
}
