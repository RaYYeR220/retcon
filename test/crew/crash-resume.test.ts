import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCase } from "../../src/crew/case-workflow.ts";
import { driftCase, finding, makeRig } from "../support/rig.ts";
import { fakeClock, tmpDir } from "./fakes.ts";

const CHILD = join(import.meta.dirname, "..", "support", "crash-child.ts");
const WAIT_MS = 60_000;

function textOf(file: string): string {
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

async function waitFor(file: string, needle: string): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!textOf(file).includes(needle)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for "${needle}" in ${file}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe("crash and resume", () => {
  it("resumes a case killed mid-coder without re-investigating or duplicating effects", async () => {
    const dir = tmpDir("retcon-crash-");
    const child = spawn(process.execPath, [CHILD, dir], { stdio: "ignore" });
    const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
    await waitFor(join(dir, "night-test.log"), "codify_1 started");
    child.kill("SIGKILL");
    await exited;

    let calls = 0;
    const deps = await makeRig({
      dir,
      night: "test",
      clock: fakeClock(),
      investigateFn: async () => {
        calls++;
        return finding("KEEP");
      },
    });
    try {
      process.env.OMEGA_TOOL_JOURNAL_DIR = join(dir, "journal");
      const outcome = await runCase(driftCase("crash1"), deps, deps.store);
      expect(outcome.finalAction).toBe("merged");
      expect(calls + textOf(join(dir, "investigate-calls.txt")).trim().split("\n").length).toBe(1);
      const effects = textOf(join(dir, "effects.jsonl")).trim().split("\n");
      expect(effects.filter((l) => JSON.parse(l).key.startsWith("pr:"))).toHaveLength(1);
      expect(effects.filter((l) => JSON.parse(l).key.startsWith("merge:"))).toHaveLength(1);
      expect(textOf(join(dir, "night-test.log"))).toContain("resumed at");
    } finally {
      deps.store.close();
    }
  }, 120_000);
});
