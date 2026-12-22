import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { argsKey } from "../../src/adapters/record.ts";
import type { CallRecord } from "../../src/adapters/record.ts";
import { DEFAULTS } from "../../src/config.ts";
import { runNight } from "../../src/crew/night.ts";
import { WATCHED_KINDS } from "../../src/domain/cases.ts";
import { recordedWindow, replayDeps, replayReport } from "../../src/wiring.ts";
import { loadRecords } from "../../src/adapters/record.ts";
import { tmpDir } from "./fakes.ts";

const NIGHT = "n1";
const T0 = Date.UTC(2026, 11, 21, 23, 14, 33);
const MINUTE = 60_000;
const SHA = "abcdef1234567";
const DEPLOYMENT = { apiVersion: "apps/v1", kind: "Deployment", metadata: { namespace: "boutique", name: "web" } };
const WEB = { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "web" };

function call(port: string, method: string, args: unknown[], at: number, result: unknown): CallRecord {
  return { port, method, argsKey: argsKey(args), seq: 0, at: new Date(at).toISOString(), ok: true, result, durationMs: 1000 };
}

/** One watch tick's calls: the health listing, an optional pod lookup, then the four-call drift tick. */
function tick(at: number, pods: unknown[][]): CallRecord[] {
  return [
    call("cluster", "listLive", [["boutique"], ["Deployment"]], at, [DEPLOYMENT]),
    ...pods.map((args, i) => call("cluster", "pods", args, at + 500 + i, [])),
    call("githost", "syncFleet", [], at + 1000, SHA),
    call("githost", "renderDesired", [SHA], at + 2000, []),
    call("cluster", "listLive", [["boutique"], WATCHED_KINDS], at + 3000, []),
  ];
}

const startup = (): CallRecord => call("cluster", "hpaTargets", ["boutique"], T0 - 1000, []);

async function replay(records: CallRecord[]): Promise<{ dir: string; log: string }> {
  const dir = tmpDir("retcon-replay-report-");
  const calls = join(dir, "calls.jsonl");
  writeFileSync(calls, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const cfg = { ...DEFAULTS, runsDir: dir, tickSeconds: 60, fleet: { ...DEFAULTS.fleet, repo: "a/b" } };
  const window = recordedWindow(loadRecords(calls));
  const deps = await replayDeps(cfg, calls, NIGHT, { speed: 1, dir });
  deps.onNightEnd = (id) => replayReport(deps, id);
  try {
    await runNight({ until: new Date(window.end.getTime() + 60_000), tickSeconds: 60, leaseMs: 60_000, night: NIGHT }, deps);
  } finally {
    deps.store.close();
  }
  return { dir, log: readFileSync(join(dir, `night-${NIGHT}.log`), "utf8") };
}

describe("the end of a replay", () => {
  it("writes the morning report beside the night's files, with no issue", async () => {
    const { dir, log } = await replay([startup(), ...tick(T0, [[WEB]]), ...tick(T0 + MINUTE, [[WEB]])]);
    expect(log).toContain("shift over");
    expect(existsSync(join(dir, "report.md"))).toBe(true);
    expect(existsSync(join(dir, "report.html"))).toBe(true);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain(`# Night shift report — ${NIGHT}`);
  }, 60_000);

  it("is silent when the recording ends in the middle of a health sample", async () => {
    const { log } = await replay([startup(), ...tick(T0, [[WEB]]), ...tick(T0 + MINUTE, [])]);
    expect(log).toContain("shift over");
    expect(log).not.toContain("no recorded call");
    expect(log).not.toContain("watch tick failed");
  }, 60_000);

  it("still logs a call with no recorded answer inside the recorded window", async () => {
    const other = { ...WEB, name: "other" };
    const late = call("cluster", "pods", [other], T0 + 2 * MINUTE, []);
    const { log } = await replay([startup(), ...tick(T0, [[WEB]]), ...tick(T0 + MINUTE, []), late]);
    expect(log).toMatch(/health: web: no recorded call for cluster\.pods/);
  }, 60_000);
});
