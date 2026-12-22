import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCase } from "../../src/crew/case-workflow.ts";
import { demoState, effectsOf, journalCounts, parseDriftLine, parseLogLine, restartsOf } from "../../src/demo/state.ts";
import { fakeClock, tmpDir } from "../crew/fakes.ts";
import { driftCase, finding, makeRig } from "../support/rig.ts";

const SAMPLE = join(import.meta.dirname, "..", "fixtures", "night-sample");
const NIGHT = "2026-12-20";

describe("demoState on the sample night", () => {
  it("reports no repeated effects, in first-seen order", async () => {
    const state = await demoState(SAMPLE, NIGHT);
    expect(state.duplicates).toEqual([]);
    expect(state.effects.map((e) => e.key)).toEqual(["revert:ship1", "codify:cart1:r1", "codify:cart1:r2", "merge:cart1"]);
    expect(state.effects.every((e) => e.count === 1)).toBe(true);
  });

  it("lists the restart and the case it resumed", async () => {
    const state = await demoState(SAMPLE, NIGHT);
    expect(state.restarts).toEqual([
      {
        at: "03:13:02",
        resumedAt: "03:13:02",
        killedAt: "03:12:44",
        resumed: ["cart1"],
        inFlight: ["cart1"],
        replayedSteps: 4,
        reExecuted: 0,
        resumedNodes: { cart1: "gate_2" },
        sentence: "Killed at 03:12:44. Back at 03:13:02. Resumed case cart1 at gate_2; 4 finished steps replayed from the journal; 0 external effects repeated.",
      },
    ]);
    expect(state.finished).toBe(true);
    expect(state.log.at(-1)).toContain("shift over");
  });

  it("builds the cases from the outcomes", async () => {
    const { cases } = await demoState(SAMPLE, NIGHT);
    expect(cases.cart1).toMatchObject({ ref: "Deployment/cartservice", verdict: "KEEP_CLEAN", finalAction: "merged" });
    expect(cases.ship1).toMatchObject({ verdict: "REVERT", finalAction: "reverted" });
    expect(cases.cart1?.nodes.map((n) => n.id)).toEqual(["investigate", "codify_1", "gate_1", "merge", "verify_merge", "record"]);
    expect(cases.cart1?.nodes.every((n) => n.status === "done")).toBe(true);
  });

  it("counts the journal by status", async () => {
    expect((await demoState(SAMPLE, NIGHT)).journal).toEqual({ succeeded: 2, started: 1, failed: 0 });
  });

  it("is empty for a night that has not started", async () => {
    const state = await demoState(tmpDir("retcon-state-"), NIGHT);
    expect(state).toMatchObject({ log: [], cases: {}, effects: [], duplicates: [], restarts: [], finished: false });
  });
});

describe("demoState reading Omega checkpoints", () => {
  it("shows a case killed after investigating: investigate done, the next step running", async () => {
    const root = tmpDir("retcon-state-run-");
    const dir = join(root, "n1");
    mkdirSync(dir);
    const deps = await makeRig({ dir, night: "n1", clock: fakeClock(), investigateFn: async () => finding("KEEP") });
    deps.coder = { run: () => Promise.reject(new Error("killed")) };
    process.env.OMEGA_TOOL_JOURNAL_DIR = join(dir, "journal");
    try {
      await runCase(driftCase("c1"), deps, deps.store).catch(() => undefined);
    } finally {
      deps.store.close();
    }
    const state = await demoState(root, "n1");
    const nodes = state.cases.c1?.nodes ?? [];
    expect(nodes[0]).toEqual({ id: "investigate", status: "done" });
    expect(state.cases.c1?.verdict).toBe("KEEP");
    expect(nodes.find((n) => n.id === "codify_1")?.status).not.toBe("done");
  });

  it("shows every step done once the case has settled", async () => {
    const root = tmpDir("retcon-state-run-");
    const dir = join(root, "n2");
    mkdirSync(dir);
    const deps = await makeRig({ dir, night: "n2", clock: fakeClock(), investigateFn: async () => finding("KEEP") });
    process.env.OMEGA_TOOL_JOURNAL_DIR = join(dir, "journal");
    try {
      await runCase(driftCase("c2"), deps, deps.store);
    } finally {
      deps.store.close();
    }
    const state = await demoState(root, "n2");
    expect(state.cases.c2).toMatchObject({ finalAction: "merged" });
    expect(state.cases.c2?.nodes.every((n) => n.status === "done")).toBe(true);
    expect(state.duplicates).toEqual([]);
    expect(state.journal.succeeded).toBeGreaterThan(0);
  });
});

describe("helpers", () => {
  it("effectsOf counts a key written twice as a duplicate and ignores a torn line", () => {
    const dir = tmpDir("retcon-effects-");
    const file = join(dir, "effects.jsonl");
    writeFileSync(file, `{"key":"a","kind":"merge-pr","at":"1"}\n{"key":"a","kind":"merge-pr","at":"2"}\n{"key":"b","kind":"revert","at":"3"}\n{"key":`);
    expect(effectsOf(file)).toEqual({ effects: [{ key: "a", kind: "merge-pr", count: 2 }, { key: "b", kind: "revert", count: 1 }], duplicates: ["a"] });
  });

  it("journalCounts takes each record's latest status", () => {
    const dir = tmpDir("retcon-journal-");
    writeFileSync(join(dir, "j.json"), '{"recordId":"x","status":"started"}\n{"recordId":"x","status":"failed"}\n{"recordId":"y","status":"started"}\n');
    appendFileSync(join(dir, "j.json"), "not json\n");
    expect(journalCounts(dir)).toEqual({ succeeded: 0, started: 1, failed: 1 });
    expect(journalCounts(join(dir, "missing"))).toEqual({ succeeded: 0, started: 0, failed: 0 });
  });

  it("restartsOf collects the cases each new process picked up", () => {
    const lines = ["01:00:00  system  night shift n started", "01:05:00  system       process restarted; picking up", "01:05:00  system       case a1 was in flight; resuming it first", "01:05:01  system       case a1: resumed at gate_2 (3 finished steps replayed)", "01:05:02  system       case b2: resumed at codify_1 (0 finished steps replayed)", "02:00:00  system       process restarted; picking up"];
    const [first, second] = restartsOf(lines);
    expect(first).toMatchObject({ at: "01:05:00", killedAt: null, resumed: ["a1", "b2"], inFlight: ["a1"], replayedSteps: 3 });
    expect(second).toMatchObject({ at: "02:00:00", resumed: [], inFlight: [], replayedSteps: 0 });
  });

  it("restartsOf takes the back-time from the first line after the restart marker", () => {
    const lines = ["01:04:33  watchman  tick", "01:04:33  system  night shift n started, until 07:00", "01:04:33  system  process restarted; picking up", "01:04:33  watchman  tick", "01:04:48  watchman  tick"];
    expect(restartsOf(lines)[0]?.sentence).toBe("Killed at 01:04:33. Back at 01:04:33. No case was in flight; 0 finished steps replayed from the journal; 0 external effects repeated.");
    expect(restartsOf(["01:00:00  watchman  tick", "01:05:00  system  process restarted; picking up"])[0]?.resumedAt).toBe("01:05:00");
  });

  it("parseLogLine splits time and message, and refuses anything that is not a timed line", () => {
    expect(parseLogLine("03:12:44  gatekeeper  waiting for gate")).toEqual({ time: "03:12:44", message: "waiting for gate" });
    expect(parseLogLine("03:12:44 system ")).toEqual({ time: "03:12:44", message: "" });
    expect(parseLogLine("03:12:44 system two\nlines")).toBeNull();
    expect(parseLogLine("03:12:44 system")).toBeNull();
    expect(parseLogLine("3:12:44 system hi")).toBeNull();
    expect(parseLogLine("shift over")).toBeNull();
    expect(parseLogLine(`03:12:44${" ".repeat(5000)}x`)).toBeNull();
  });

  it("parseDriftLine reads the resource and the case from a watchman line", () => {
    const ok = "01:40:20  watchman     drift on Deployment/cartservice: 1 field(s) by unknown (a removal leaves no field owner) → case 4161e9cf267edf6c";
    expect(parseDriftLine(ok)).toEqual({ kind: "Deployment", name: "cartservice", caseId: "4161e9cf267edf6c" });
    expect(parseDriftLine(`${ok}  `)?.caseId).toBe("4161e9cf267edf6c");
    expect(parseDriftLine("drift on HorizontalPodAutoscaler/frontend: exists live but not in Git (created by unknown) → case abc")).toEqual({ kind: "HorizontalPodAutoscaler", name: "frontend", caseId: "abc" });
    expect(parseDriftLine("drift on Deployment/a: x → case ")).toBeNull();
    expect(parseDriftLine("drift on Deployment/a: x → case a b")).toBeNull();
    expect(parseDriftLine("drift on Deployment/a x case abc")).toBeNull();
    expect(parseDriftLine("drift on Deployment: x case abc")).toBeNull();
    expect(parseDriftLine("drift on /a: x case abc")).toBeNull();
    expect(parseDriftLine("drift on Deployment/: x case abc")).toBeNull();
    expect(parseDriftLine("nothing here")).toBeNull();
    expect(parseDriftLine(`drift on Deployment/a: ${"case ".repeat(5000)}`)?.caseId).toBe("case");
  });

  it("restartsOf words one sentence per restart, and counts repeated effects", () => {
    const lines = ["03:12:44  gatekeeper  waiting", "03:12:47  system  process restarted; picking up", "03:12:47  system  case 4161e9cf was in flight; resuming it first", "03:12:48  system  case 4161e9cf: resumed at gate_1 (3 finished steps replayed)", "04:00:00  system  process restarted; picking up"];
    const [first, second] = restartsOf(lines);
    expect(first?.sentence).toBe("Killed at 03:12:44. Back at 03:12:47. Resumed case 4161e9cf at gate_1; 3 finished steps replayed from the journal; 0 external effects repeated.");
    expect(second?.sentence).toBe("Killed at 03:12:48. Back at 04:00:00. No case was in flight; 0 finished steps replayed from the journal; 0 external effects repeated.");
    expect(restartsOf(lines, 1)[0]?.sentence).toContain("1 external effect repeated.");
  });
});
