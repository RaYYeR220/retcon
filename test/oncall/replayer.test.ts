import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCatalog } from "../../src/oncall/catalog.ts";
import type { Scenario } from "../../src/oncall/catalog.ts";
import { loadSchedule, offsetMs, runSchedule } from "../../src/oncall/replayer.ts";
import type { ReplayDeps, ScheduleItem } from "../../src/oncall/replayer.ts";
import type { Exec } from "../../src/ports/exec.ts";
import { fakeClock, tmpDir } from "../crew/fakes.ts";
import { RunLog } from "../../src/durability/runlog.ts";

const MIN = 60_000;
const START = new Date(2026, 11, 21, 23, 0, 0);

type Row = { at: string; scenario: string | null; argv: string[]; code: number; stderr: string };

function podsWith(reason: string | null): string {
  const terminated = reason ? { reason } : undefined;
  return JSON.stringify({ items: [{ status: { containerStatuses: [{ name: "server", lastState: terminated ? { terminated } : {} }] } }] });
}

type Harness = {
  exec: Exec;
  calls: { argv: string[]; at: number }[];
  clock: ReturnType<typeof fakeClock>;
  deps: ReplayDeps;
  rows: () => Row[];
  lines: () => string[];
};

function harness(respond: (argv: string[], n: number) => { code?: number; stdout?: string; stderr?: string } = () => ({})): Harness {
  const clock = fakeClock(START.getTime());
  const calls: { argv: string[]; at: number }[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push({ argv: [cmd, ...args], at: clock.elapsed() });
    return { code: 0, stdout: "", stderr: "", ...respond([cmd, ...args], calls.length) };
  };
  const dir = tmpDir("retcon-oncall-");
  const log = new RunLog(dir, "t", clock);
  const deps = { exec, clock, log, start: START, runsDir: dir };
  const rows = () =>
    readFileSync(join(dir, "2026-12-21", "oncall.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
  const lines = () => readFileSync(join(dir, "night-t.log"), "utf8").trim().split("\n");
  return { exec, calls, clock, deps, rows, lines };
}

const step = (at: string, run: string[]) => ({ at, run, note: "n" });
function scenario(id: string, steps: Scenario["steps"], waitFor?: Scenario["waitFor"]): Scenario {
  return {
    id,
    slug: id.toLowerCase(),
    title: id,
    class: "hotfix",
    expect: { verdicts: ["KEEP"], note: "n" },
    source: [{ url: "https://example.com", quote: "q" }],
    steps,
    ...(waitFor ? { waitFor } : {}),
  };
}

describe("offsetMs", () => {
  it("parses +HH:MM", () => {
    expect(offsetMs("+01:21")).toBe(81 * MIN);
    expect(offsetMs("+00:00")).toBe(0);
  });
  it("rejects anything else", () => {
    expect(() => offsetMs("1:00")).toThrow(/offset/);
    expect(() => offsetMs("+1:75")).toThrow(/offset/);
  });
});

describe("runSchedule", () => {
  it("runs items in order at their offsets with the right commands", async () => {
    const h = harness();
    const items: ScheduleItem[] = [
      { at: "+00:20", scenario: "S2" },
      { at: "+00:05", traffic: { users: 20, rate: 2 } },
    ];
    const catalog = [scenario("S2", [step("+00:00", ["kubectl -n boutique get pods", "kubectl version"]), step("+00:03", ["kubectl get ns"])])];
    await runSchedule(items, catalog, h.deps);
    expect(h.calls).toEqual([
      { argv: ["kubectl", "-n", "traffic", "set", "env", "deployment/loadgenerator", "USERS=20", "RATE=2"], at: 5 * MIN },
      { argv: ["kubectl", "-n", "boutique", "get", "pods"], at: 20 * MIN },
      { argv: ["kubectl", "version"], at: 20 * MIN },
      { argv: ["kubectl", "get", "ns"], at: 23 * MIN },
    ]);
    const rows = h.rows();
    expect(rows.map((r) => [r.scenario, r.code])).toEqual([[null, 0], ["S2", 0], ["S2", 0], ["S2", 0]]);
    expect(rows[0]?.argv.slice(0, 2)).toEqual(["kubectl", "-n"]);
    expect(h.lines().every((l) => l.includes("on-call"))).toBe(true);
  });

  it("uses the configured kubectl binary and passes JSON arguments intact", async () => {
    const h = harness();
    const patch = '[{"op":"remove","path":"/a/b"}]';
    await runSchedule([{ at: "+00:00", scenario: "S2" }], [scenario("S2", [step("+00:00", [`kubectl patch x -p ${patch}`])])], {
      ...h.deps,
      kubectl: "/bin/k",
    });
    expect(h.calls[0]?.argv).toEqual(["/bin/k", "patch", "x", "-p", patch]);
  });

  it("does not wait when the start is already in the past", async () => {
    const h = harness();
    await runSchedule([{ at: "+00:00", traffic: { users: 1, rate: 1 } }], [], h.deps);
    expect(h.clock.elapsed()).toBe(0);
  });

  it("waits for the real OOM, polling every 20 seconds, then patches", async () => {
    const h = harness((argv, n) => (argv.includes("get") ? { stdout: podsWith(n >= 4 ? "OOMKilled" : null) } : {}));
    const waitFor = { event: "OOMKilled" as const, target: "cartservice", timeoutMin: 25 };
    const catalog = [scenario("S4", [step("+00:00", ["kubectl -n boutique patch deployment cartservice --type=json -p []"])], waitFor)];
    await runSchedule([{ at: "+01:21", scenario: "S4" }], catalog, h.deps);
    const verbs = h.calls.map((c) => c.argv[3]);
    expect(verbs).toEqual(["get", "get", "get", "get", "patch"]);
    expect(h.calls[0]?.argv).toEqual(["kubectl", "-n", "boutique", "get", "pods", "-l", "app=cartservice", "-o", "json"]);
    expect(h.calls[4]?.at).toBe(81 * MIN + 3 * 20_000);
    expect(h.lines().some((l) => l.includes("OOMKilled"))).toBe(true);
  });

  it("reacts afterSec seconds after the OOM is observed, before the first command", async () => {
    const h = harness((argv, n) => (argv.includes("get") ? { stdout: podsWith(n >= 2 ? "OOMKilled" : null) } : {}));
    const waitFor = { event: "OOMKilled" as const, target: "cartservice", timeoutMin: 25, afterSec: 120 };
    const catalog = [scenario("S4", [step("+00:00", ["kubectl patch x"])], waitFor)];
    await runSchedule([{ at: "+00:00", scenario: "S4" }], catalog, h.deps);
    expect(h.calls.map((c) => c.argv[1])).toEqual(["-n", "-n", "patch"]);
    expect(h.calls[1]?.at).toBe(20_000);
    expect(h.calls[2]?.at).toBe(20_000 + 120_000);
    const lines = h.lines();
    const observed = lines.findIndex((l) => l.includes("observed"));
    expect(lines[observed + 1]).toContain("S4: reacting after 120 s");
  });

  it("recognises an OOMKilled current state and tolerates poll failures and junk", async () => {
    const answers = [
      { code: 1, stderr: "boom" },
      { stdout: "not json" },
      { stdout: JSON.stringify({ items: "x" }) },
      { stdout: JSON.stringify({ items: [{ status: {} }, null, { status: { containerStatuses: [null, { state: { terminated: { reason: "OOMKilled" } } }] } }] }) },
    ];
    const h = harness((argv, n) => (argv.includes("get") ? (answers[n - 1] ?? {}) : {}));
    const catalog = [scenario("S4", [step("+00:00", ["kubectl get ns"])], { event: "OOMKilled", target: "c", timeoutMin: 25 })];
    await runSchedule([{ at: "+00:00", scenario: "S4" }], catalog, h.deps);
    expect(h.calls).toHaveLength(5);
    expect(h.rows()[0]).toMatchObject({ code: 1, stderr: "boom" });
  });

  it("gives up waiting after the timeout, logs it, and still runs the steps", async () => {
    const h = harness((argv) => (argv.includes("get") && argv.includes("pods") ? { stdout: podsWith(null) } : {}));
    const catalog = [scenario("S4", [step("+00:00", ["kubectl get ns"])], { event: "OOMKilled", target: "c", timeoutMin: 1 })];
    await runSchedule([{ at: "+00:00", scenario: "S4" }], catalog, h.deps);
    expect(h.calls.filter((c) => c.argv.includes("pods"))).toHaveLength(3);
    expect(h.calls.at(-1)?.argv).toEqual(["kubectl", "get", "ns"]);
    expect(h.lines().some((l) => l.includes("timed out"))).toBe(true);
  });

  it("logs a failing command and keeps going with later items", async () => {
    const h = harness((argv) => (argv.includes("bad") ? { code: 1, stderr: "Error from server" } : {}));
    const catalog = [scenario("S2", [step("+00:00", ["kubectl bad"]), step("+00:01", ["kubectl good"])])];
    const items: ScheduleItem[] = [{ at: "+00:00", scenario: "S2" }, { at: "+00:10", traffic: { users: 5, rate: 1 } }];
    await runSchedule(items, catalog, h.deps);
    expect(h.calls.map((c) => c.argv[1])).toEqual(["bad", "good", "-n"]);
    const rows = h.rows();
    expect(rows[0]).toMatchObject({ scenario: "S2", code: 1, stderr: "Error from server" });
    expect(rows.map((r) => r.code)).toEqual([1, 0, 0]);
  });

  it("records a throwing exec as a failed command instead of throwing", async () => {
    const h = harness();
    const exec: Exec = async () => {
      throw new Error("spawn exploded");
    };
    await runSchedule([{ at: "+00:00", traffic: { users: 1, rate: 1 } }], [], { ...h.deps, exec });
    expect(h.rows()[0]).toMatchObject({ code: 1, stderr: "spawn exploded" });
  });

  it("logs an item with neither traffic nor scenario and its note", async () => {
    const h = harness();
    await runSchedule([{ at: "+00:00", note: "just a note" }], [], h.deps);
    expect(h.calls).toHaveLength(0);
    expect(h.lines()[0]).toContain("just a note");
  });

  it("rejects an unknown scenario or a bad offset before running anything", async () => {
    const h = harness();
    await expect(runSchedule([{ at: "+00:00", scenario: "S9" }], [], h.deps)).rejects.toThrow(/unknown scenario S9/);
    await expect(runSchedule([{ at: "later" }], [], h.deps)).rejects.toThrow(/offset/);
    expect(h.calls).toHaveLength(0);
  });
});

describe("loadSchedule", () => {
  it("loads the default night, and every scenario it names exists", () => {
    const items = loadSchedule("schedules/night.yaml");
    expect(items.map((i) => i.at)).toEqual(["+00:03", "+00:20", "+00:50", "+01:20", "+01:21", "+02:10", "+02:40", "+03:20", "+04:00", "+04:30", "+05:30"]);
    expect(items[3]?.traffic).toEqual({ users: 80, rate: 10 });
    expect(items[4]?.scenario).toBe("S04");
    const ids = new Set(loadCatalog("scenarios").map((s) => s.id));
    for (const i of items) if (i.scenario) expect(ids.has(i.scenario)).toBe(true);
  });

  it("rejects malformed schedules naming the item", () => {
    const dir = tmpDir("retcon-sched-");
    const write = (body: string) => {
      const file = join(dir, "s.yaml");
      writeFileSync(file, body);
      return file;
    };
    expect(() => loadSchedule(write("a: 1"))).toThrow(/expected a list/);
    expect(() => loadSchedule(write("- 3"))).toThrow(/item 0: .*expected a mapping/);
    expect(() => loadSchedule(write("- at: soon"))).toThrow(/item 0: at/);
    expect(() => loadSchedule(write('- at: "+00:01"\n  scenario: 4'))).toThrow(/item 0: scenario/);
    expect(() => loadSchedule(write('- at: "+00:01"\n  traffic: { users: 0, rate: 1 }'))).toThrow(/item 0: traffic/);
    expect(() => loadSchedule(write('- at: "+00:01"\n  note: 4'))).toThrow(/item 0: note/);
    expect(loadSchedule(write('- at: "+00:01"\n  note: hi\n  scenario: S01'))).toEqual([{ at: "+00:01", scenario: "S01", note: "hi" }]);
  });
});
