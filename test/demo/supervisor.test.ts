import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Supervisor } from "../../src/demo/supervisor.ts";
import type { SupervisorEvent } from "../../src/demo/supervisor.ts";

const SLEEPER = join(import.meta.dirname, "..", "support", "sleeper.mjs");
const live: Supervisor[] = [];

function rig(lines: number, restartDelayMs: number) {
  const events: SupervisorEvent[] = [];
  const supervisor = new Supervisor({ command: process.execPath, args: [SLEEPER, String(lines)], cwd: process.cwd(), restartDelayMs, onEvent: (e) => events.push(e) });
  live.push(supervisor);
  const has = (kind: SupervisorEvent["kind"], n = 1): boolean => events.filter((e) => e.kind === kind).length >= n;
  return { supervisor, events, has };
}

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

afterEach(async () => {
  await Promise.all(live.splice(0).map((s) => s.stop()));
});

describe("Supervisor", () => {
  it("forwards the worker's output lines", async () => {
    const { supervisor, events, has } = rig(2, 50);
    supervisor.start();
    await until(() => has("finished"));
    expect(events.filter((e) => e.kind === "output").map((e) => (e as { line: string }).line.split(" ")[0])).toEqual(["tick", "tick"]);
  });

  it("kills the worker on pull() and brings it back after the delay", async () => {
    const { supervisor, events, has } = rig(200, 150);
    supervisor.start();
    await until(() => has("output"));
    const pulled = supervisor.pull();
    expect(pulled.pid).toEqual(expect.any(Number));
    await until(() => has("restarted"));
    const kinds = events.filter((e) => e.kind !== "output").map((e) => e.kind);
    expect(kinds).toEqual(["killed", "exit", "restarted"]);
    const killed = events.find((e) => e.kind === "killed") as { pid: number | null };
    const back = events.find((e) => e.kind === "restarted") as { pid: number | null };
    expect(back.pid).not.toBe(killed.pid);
    expect(supervisor.isAlive()).toBe(true);
  });

  it("restarts a worker that crashed", async () => {
    const events: SupervisorEvent[] = [];
    const supervisor = new Supervisor({ command: process.execPath, args: ["-e", "process.exit(3)"], cwd: process.cwd(), restartDelayMs: 50, onEvent: (e) => events.push(e) });
    live.push(supervisor);
    supervisor.start();
    await until(() => events.some((e) => e.kind === "restarted"));
    expect(events[0]).toEqual({ kind: "exit", code: 3, signal: null });
  });

  it("does not restart after a normal exit", async () => {
    const { supervisor, events, has } = rig(2, 50);
    supervisor.start();
    await until(() => has("finished"));
    await new Promise((r) => setTimeout(r, 300));
    expect(events.map((e) => e.kind)).not.toContain("restarted");
    expect(events.map((e) => e.kind)).not.toContain("exit");
    expect(supervisor.isAlive()).toBe(false);
  });

  it("pull() with nothing running reports no pid", () => {
    const { supervisor } = rig(1, 50);
    expect(supervisor.pull().pid).toBeNull();
  });

  it("stop() cancels a pending restart", async () => {
    const { supervisor, events, has } = rig(200, 400);
    supervisor.start();
    await until(() => has("output"));
    supervisor.pull();
    await until(() => has("exit"));
    await supervisor.stop();
    await new Promise((r) => setTimeout(r, 600));
    expect(events.map((e) => e.kind)).not.toContain("restarted");
  });
});
