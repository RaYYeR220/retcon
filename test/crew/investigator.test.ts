import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSpendBudgetLedger } from "@future-agi/omega-core";
import { functionModel, scriptedModel, startFakeOpenAIServer } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evidenceTools, localTime } from "../../src/crew/evidence-tools.ts";
import { investigate } from "../../src/crew/investigator.ts";
import type { InvestigatorDeps } from "../../src/crew/investigator.ts";
import { nightModel, PRICE_TABLE, priceTableFor } from "../../src/crew/model.ts";
import { HealthLog } from "../../src/crew/health.ts";
import { SeenStore } from "../../src/crew/seen.ts";
import { buildCases } from "../../src/domain/cases.ts";
import type { DriftCase } from "../../src/domain/types.ts";
import { RunLog } from "../../src/durability/runlog.ts";
import type { ClusterPort, PodStatus } from "../../src/ports/cluster.ts";
import { allDesired, allLive } from "../domain/helpers.ts";

const NIGHT = "2026-12-21";
const cases = buildCases(allDesired(), allLive(), "sha", "2026-12-21T10:00:00Z");
const caseFor = (name: string): DriftCase => cases.find((c) => c.kind === "drift" && c.ref.name === name)!;

const POD: PodStatus = {
  name: "cartservice-abc",
  ready: true,
  restarts: 6,
  lastTermination: { reason: "OOMKilled", finishedAt: "2026-12-21T02:11:07Z" },
  imageIDs: ["sha256:aa"],
  startedAt: "2026-12-21T02:13:00Z",
};

const USAGE = [{ pod: "cartservice-abc", container: "server", memoryMi: 41.5, cpuMilli: 12 }];

const ROLLOUTS = [
  { name: "cartservice-new", createdAt: "2026-12-21T02:30:00Z", revision: "4", resources: { requests: { memory: "64Mi" } }, image: "cart:v1" },
  { name: "cartservice-old", createdAt: "2026-12-20T09:00:00Z", revision: "3", resources: { limits: { memory: "128Mi" } }, image: "cart:v1" },
];

const manyEvents = Array.from({ length: 40 }, (_, i) => ({
  lastTimestamp: `2026-12-21T02:${String(i).padStart(2, "0")}:00Z`,
  type: "Warning",
  reason: i === 39 ? "OOMKilled" : "BackOff",
  message: i === 39 ? "x".repeat(300) : `leaked abc123 in event ${i}`,
}));

function fakeCluster(): ClusterPort {
  const unused = async (): Promise<never> => {
    throw new Error("not used by the investigator");
  };
  return {
    listLive: unused,
    get: unused,
    events: async () => manyEvents,
    pods: async () => [POD],
    rollouts: async () => ROLLOUTS,
    usage: async () => USAGE,
    patch: unused,
    apply: unused,
    hpaTargets: unused,
    argoStatus: unused,
    argoRefresh: unused,
    argoSync: async () => undefined,
  };
}

let dir: string;
let seen: SeenStore;
let health: HealthLog;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "retcon-inv-"));
  seen = new SeenStore(path.join(dir, "seen.json"));
  health = new HealthLog(path.join(dir, "health.jsonl"), () => new Date("2026-12-21T03:00:00Z"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const logText = (): string => readFileSync(path.join(dir, "logs", `night-${NIGHT}.log`), "utf8");

function depsWith(model: InvestigatorDeps["model"], extra: Partial<InvestigatorDeps> = {}): InvestigatorDeps {
  const log = new RunLog(path.join(dir, "logs"), NIGHT, { now: () => new Date("2026-12-21T03:00:00Z") });
  return { cluster: fakeCluster(), seen, health, model, hpaTargets: [], log, ...extra };
}

const answer = (o: Record<string, unknown>): string =>
  JSON.stringify({ verdict: "KEEP", intent: "raise cartservice memory limit to 160Mi", rationale: "OOMKilled stopped", evidenceRefs: ["event:OOMKilled 02:11"], ...o });

const callPodStatus = { toolCalls: [{ id: "c1", name: "get_pod_status", arguments: {} }] };

describe("investigate", () => {
  it("decides a rule case without calling the model", async () => {
    const model = scriptedModel({ turns: [answer({})] });
    const f = await investigate(caseFor("shippingservice"), depsWith(model));
    expect(f).toMatchObject({ by: "rule", verdict: "REVERT", rule: "pod-security-baseline", intent: "", evidenceRefs: [] });
    expect(f.rationale).toContain("privileged");
    expect(model.calls).toBe(0);
    expect(logText()).toMatch(/investigator\s+shippingservice: REVERT — /);
  });

  it("keeps a change the agent backs with evidence after it used a tool", async () => {
    const model = scriptedModel({ turns: [callPodStatus, answer({})] });
    const f = await investigate(caseFor("cartservice"), depsWith(model));
    expect(f).toMatchObject({ by: "agent", verdict: "KEEP", intent: "raise cartservice memory limit to 160Mi", evidenceRefs: ["event:OOMKilled 02:11"] });
    expect(model.calls).toBe(2);
    expect(JSON.stringify(model.requests[0].messages)).toContain("spec.template.spec.containers[name=server].resources.limits.memory");
    expect(JSON.stringify(model.requests[1].messages)).toContain("OOMKilled");
    expect(logText()).toContain("investigator  cartservice: KEEP — raise cartservice memory limit to 160Mi");
  });

  it("keeps the intent of a removed memory limit when health history shows OOM kills only before the rollout", async () => {
    const base = caseFor("cartservice");
    const removed = { ...base, changes: [{ ...base.changes[0], change: "removed" as const, desired: "128Mi", live: undefined, manager: null, operation: null, subresource: null, time: null }] };
    const oomAt = (finishedAt: string, pod: string, restarts: number) => health.record({ at: finishedAt, ref: base.ref, pod, restarts, lastTermination: { reason: "OOMKilled", finishedAt }, ready: false });
    oomAt("2026-12-21T02:10:00Z", "cartservice-old-a", 1);
    oomAt("2026-12-21T02:25:00Z", "cartservice-old-a", 2);
    health.record({ at: "2026-12-21T02:45:00Z", ref: base.ref, pod: "cartservice-new-b", restarts: 0, lastTermination: null, ready: true });
    const model = scriptedModel({
      turns: [
        { toolCalls: [{ id: "h1", name: "get_health_history", arguments: {} }, { id: "r1", name: "get_rollout_history", arguments: {} }] },
        answer({ verdict: "KEEP_CLEAN", intent: "a bounded limit above the old one", evidenceRefs: ["health:OOMKilled cartservice-old-a 02:25", "rollout:cartservice-new 02:30"] }),
      ],
    });
    const f = await investigate(removed, depsWith(model));
    expect(f).toMatchObject({ verdict: "KEEP_CLEAN", by: "agent", evidenceRefs: ["health:OOMKilled cartservice-old-a 02:25", "rollout:cartservice-new 02:30"] });
    const toolOutput = JSON.stringify(model.requests[1].messages);
    expect(toolOutput).toContain("cartservice-old-a");
    expect(toolOutput).toContain("cartservice-new");
    expect(toolOutput).toContain(localTime("2026-12-21T02:30:00Z"));
  });

  it("gives the model get_usage and keeps a removed limit with a bounded Mi value", async () => {
    const base = caseFor("cartservice");
    const removed = { ...base, changes: [{ ...base.changes[0], change: "removed" as const, desired: "48Mi", live: undefined, manager: null, operation: null, subresource: null, time: null }] };
    health.record({ at: "2026-12-21T02:10:00Z", ref: base.ref, pod: "cartservice-old-a", restarts: 1, lastTermination: { reason: "OOMKilled", finishedAt: "2026-12-21T02:10:00Z" }, ready: false, memoryMi: 47 });
    const model = scriptedModel({
      turns: [
        { toolCalls: [{ id: "u1", name: "get_usage", arguments: {} }] },
        answer({ verdict: "KEEP_CLEAN", intent: "set cartservice memory limit to 128Mi", evidenceRefs: ["health:OOMKilled cartservice-old-a 02:10", "usage:peak 47Mi"] }),
      ],
    });
    const f = await investigate(removed, depsWith(model));
    expect(f).toMatchObject({ verdict: "KEEP_CLEAN", by: "agent" });
    expect(f.intent).toMatch(/\b\d+Mi\b/);
    const toolOutput = JSON.stringify(model.requests[1].messages);
    expect(toolOutput).toContain("peakMemoryMi");
    expect(toolOutput).toContain("41.5");
    expect(JSON.stringify(model.requests[0].tools)).toContain("get_usage");
    expect(model.requests[0].messages.map((m: any) => JSON.stringify(m)).join("")).toContain("on-call policy for memory");
  });

  it("turns a KEEP or KEEP_CLEAN without evidence into ESCALATE", async () => {
    for (const verdict of ["KEEP", "KEEP_CLEAN"]) {
      const model = scriptedModel({ turns: [answer({ verdict, evidenceRefs: [] })] });
      const f = await investigate(caseFor("cartservice"), depsWith(model));
      expect(f.verdict).toBe("ESCALATE");
      expect(f.rationale.startsWith("no evidence cited:")).toBe(true);
    }
  });

  it("lets REVERT without evidence stand", async () => {
    const model = scriptedModel({ turns: [answer({ verdict: "REVERT", evidenceRefs: [] })] });
    expect((await investigate(caseFor("cartservice"), depsWith(model))).verdict).toBe("REVERT");
  });

  it("fails closed when the model throws", async () => {
    const model = scriptedModel({ turns: [new Error("boom")] });
    const f = await investigate(caseFor("cartservice"), depsWith(model));
    expect(f).toMatchObject({ verdict: "ESCALATE", by: "agent" });
    expect(f.rationale.startsWith("investigation failed:")).toBe(true);
    expect(f.rationale).toContain("boom");
    expect(logText()).toContain("ESCALATE — investigation failed:");
  });

  it("repairs one invalid reply, then fails closed on a second", async () => {
    const repaired = scriptedModel({ turns: ["not json", answer({})] });
    expect((await investigate(caseFor("cartservice"), depsWith(repaired))).verdict).toBe("KEEP");
    const hopeless = scriptedModel({ turns: ["not json", "still not json"] });
    const f = await investigate(caseFor("cartservice"), depsWith(hopeless));
    expect(f.verdict).toBe("ESCALATE");
    expect(f.rationale.startsWith("investigation failed:")).toBe(true);
  });

  it("clamps an overlong answer instead of failing the investigation", async () => {
    const long = Array.from({ length: 200 }, () => "word").join(" ");
    const refs = Array.from({ length: 12 }, (_, i) => `event:${i} ${long}`);
    const model = scriptedModel({ turns: [answer({ intent: long, rationale: long.repeat(2), evidenceRefs: refs })] });
    const f = await investigate(caseFor("cartservice"), depsWith(model));
    expect(f).toMatchObject({ verdict: "KEEP", by: "agent" });
    expect(f.rationale.length).toBeLessThanOrEqual(400);
    expect(f.rationale.endsWith("…")).toBe(true);
    expect(f.rationale).not.toContain("wor…");
    expect(f.intent.length).toBeLessThanOrEqual(160);
    expect(f.evidenceRefs).toHaveLength(8);
    expect(f.evidenceRefs.every((r) => r.length <= 120)).toBe(true);
    expect(model.calls).toBe(1);
  });

  it("rejects a verdict outside the five", async () => {
    const model = functionModel({ respond: () => answer({ verdict: "MAYBE" }) });
    const f = await investigate(caseFor("cartservice"), depsWith(model));
    expect(f.verdict).toBe("ESCALATE");
    expect(f.rationale.startsWith("investigation failed:")).toBe(true);
  });

  it("runs under a spend ledger and fails closed when the budget cannot be met", async () => {
    const model = scriptedModel({ id: "night-model", turns: [answer({})] });
    const ledger = createSpendBudgetLedger({ id: "t", policy: { maxRunUsd: 0.000001, priceTable: priceTableFor("night-model", "anthropic/claude-haiku-5.5"), mode: "block" } });
    const f = await investigate(caseFor("cartservice"), depsWith(model, { ledger }));
    expect(f.verdict).toBe("ESCALATE");
    expect(f.rationale.startsWith("investigation failed:")).toBe(true);
  });
});

describe("evidence tools", () => {
  const run = async (name: string, c: DriftCase, store = seen): Promise<any> => {
    const t = evidenceTools(fakeCluster(), store, c, health).find((x) => x.name === name)!;
    return t.execute({}, {} as never);
  };

  it("never leaks the secret env value of paymentservice", async () => {
    const c = caseFor("paymentservice");
    for (const name of ["get_events", "get_live_vs_git", "get_change_owner", "get_pod_status", "get_past_cases"]) {
      expect(JSON.stringify(await run(name, c))).not.toContain("abc123");
    }
    const live = await run("get_live_vs_git", c);
    expect(live.find((x: any) => x.path.endsWith(".value")).live).toBe("<redacted>");
  });

  it("redacts secret values nested inside a structure", async () => {
    const c = caseFor("cartservice");
    const nested = { ...c, changes: [{ ...c.changes[0], path: "spec.template.spec.containers", live: [{ name: "x", env: [{ name: "API_KEY", value: "hunter2" }, { name: "PORT", value: "80" }] }], desired: undefined }] };
    const out = JSON.stringify(await run("get_live_vs_git", nested));
    expect(out).not.toContain("hunter2");
    expect(out).toContain("\"80\"");
  });

  it("trims events to the last 30 with short messages", async () => {
    const events = await run("get_events", caseFor("cartservice"));
    expect(events).toHaveLength(30);
    expect(events.at(-1)).toMatchObject({ time: localTime("2026-12-21T02:39:00Z"), type: "Warning", reason: "OOMKilled" });
    expect(events.at(-1).message).toHaveLength(200);
  });

  it("reports pods, owners and live-vs-git as plain JSON", async () => {
    const c = caseFor("cartservice");
    expect(await run("get_pod_status", c)).toEqual([{ name: "cartservice-abc", ready: true, restarts: 6, lastTermination: { reason: "OOMKilled", finishedAt: localTime(POD.lastTermination!.finishedAt) }, startedAt: localTime(POD.startedAt), imageIDs: ["sha256:aa"] }]);
    expect(await run("get_change_owner", c)).toEqual(c.changes.map((x) => ({ path: x.path, manager: x.manager, operation: x.operation, time: localTime(x.time) })));
    expect(await run("get_live_vs_git", c)).toEqual([{ path: c.changes[0].path, git: "128Mi", live: "160Mi" }]);
  });

  it("reports the health summary with the last 20 observations and up to 5 rollouts", async () => {
    const c = caseFor("cartservice");
    for (let i = 0; i < 25; i++) health.record({ at: `2026-12-21T02:${String(i).padStart(2, "0")}:00Z`, ref: c.ref, pod: `p${i}`, restarts: i, lastTermination: null, ready: true });
    const h = await run("get_health_history", c);
    expect(h.observations).toHaveLength(20);
    expect(h.observations.at(-1).pod).toBe("p24");
    expect(h).toMatchObject({ terminations: [], lastRestartAt: null, currentRestarts: 24, peakMemoryMi: null });
    expect(await run("get_rollout_history", c)).toEqual(ROLLOUTS.map((r) => ({ ...r, createdAt: localTime(r.createdAt) })));
  });

  it("reports current usage and the night's peak memory", async () => {
    const c = caseFor("cartservice");
    health.record({ at: "2026-12-21T02:00:00Z", ref: c.ref, pod: "a", restarts: 0, lastTermination: null, ready: true, memoryMi: 30 });
    health.record({ at: "2026-12-21T02:05:00Z", ref: c.ref, pod: "b", restarts: 0, lastTermination: null, ready: true, memoryMi: 47 });
    expect(await run("get_usage", c)).toEqual({ current: USAGE, peakMemoryMi: 47 });
    expect((await run("get_health_history", c)).peakMemoryMi).toBe(47);
  });

  it("lists past cases for the same resource only", async () => {
    const c = caseFor("cartservice");
    seen.upsert(c, "t0");
    seen.upsert(c, "t1");
    seen.upsert(caseFor("paymentservice"), "t0");
    expect(await run("get_past_cases", c)).toEqual([{ caseId: c.caseId, firstSeen: "t0", lastSeen: "t1", ticks: 2, status: "open" }]);
  });

  it("shows removed and added sides as null", async () => {
    const c = caseFor("cartservice");
    const odd = { ...c, changes: [{ ...c.changes[0], desired: undefined, live: undefined }] };
    expect(await run("get_live_vs_git", odd)).toEqual([{ path: c.changes[0].path, git: null, live: null }]);
  });
});

describe("model provider", () => {
  it("prices the three models and re-keys a price by provider id", () => {
    expect(PRICE_TABLE["anthropic/claude-sonnet-5.5"]).toEqual({ inputPerMillionUsd: 2, outputPerMillionUsd: 10 });
    expect(PRICE_TABLE["anthropic/claude-haiku-5.5"]).toEqual({ inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 });
    expect(PRICE_TABLE["deepseek/deepseek-v4.1-flash-1214"]).toEqual({ inputPerMillionUsd: 0.13, outputPerMillionUsd: 0.62 });
    expect(priceTableFor("night-model", "anthropic/claude-haiku-5.5")).toEqual({ "night-model": PRICE_TABLE["anthropic/claude-haiku-5.5"] });
    expect(() => priceTableFor("night-model", "nope")).toThrow(/no price/);
  });

  it("talks to an OpenAI-compatible endpoint under a spend ledger", async () => {
    const server = await startFakeOpenAIServer({ turns: [{ content: answer({}), usage: { inputTokens: 100, outputTokens: 50 } }] });
    try {
      const model = nightModel({ baseUrl: server.baseUrl, model: "anthropic/claude-haiku-5.5", apiKey: "k" });
      expect(model.id).toBe("night-model");
      expect(nightModel({ baseUrl: server.baseUrl, model: "m", apiKey: "k", id: "other" }).id).toBe("other");
      const ledger = createSpendBudgetLedger({ id: "t", policy: { maxRunUsd: 1, priceTable: priceTableFor(model.id, "anthropic/claude-haiku-5.5"), mode: "block" } });
      const f = await investigate(caseFor("cartservice"), depsWith(model, { ledger }));
      expect(f).toMatchObject({ verdict: "KEEP", by: "agent" });
      expect(server.requests).toHaveLength(1);
      expect(ledger.snapshot().usd).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});
