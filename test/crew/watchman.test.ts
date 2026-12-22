import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaseMailbox } from "../../src/crew/mailbox.ts";
import { SeenStore } from "../../src/crew/seen.ts";
import { watchTick } from "../../src/crew/watchman.ts";
import type { WatchDeps } from "../../src/crew/watchman.ts";
import { buildCases } from "../../src/domain/cases.ts";
import { RunLog } from "../../src/durability/runlog.ts";
import type { ClusterPort } from "../../src/ports/cluster.ts";
import type { GitHostPort } from "../../src/ports/githost.ts";
import { allDesired, allLive } from "../domain/helpers.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const NIGHT = "2026-12-21";

let dir: string;
let live: Record<string, any>[];
let clock: Date;
let deps: WatchDeps;

function fakeCluster(): ClusterPort {
  const unused = async (): Promise<never> => {
    throw new Error("not used by the watchman");
  };
  return {
    listLive: async () => live,
    get: unused,
    events: unused,
    pods: unused,
    rollouts: unused,
    usage: async () => [],
    patch: unused,
    apply: unused,
    hpaTargets: unused,
    argoStatus: unused,
    argoRefresh: unused,
    argoSync: async () => undefined,
  };
}

function fakeGit(): GitHostPort {
  const unused = async (): Promise<never> => {
    throw new Error("not used by the watchman");
  };
  return {
    syncFleet: async () => SHA,
    renderDesired: async () => allDesired() as Record<string, any>[],
    worktree: unused,
    commitAndPush: unused,
    findPr: unused,
    openPr: unused,
    mergePr: unused,
    closePr: unused,
    prChecks: unused,
    createIssue: unused,
  };
}

async function makeDeps(): Promise<WatchDeps> {
  const mailbox = new CaseMailbox(path.join(dir, "mailbox.json"));
  const sessionId = await mailbox.open(NIGHT);
  return {
    cluster: fakeCluster(),
    githost: fakeGit(),
    mailbox,
    seen: new SeenStore(path.join(dir, "seen.json")),
    log: new RunLog(path.join(dir, "logs"), NIGHT, { now: () => clock }),
    namespaces: ["boutique"],
    sessionId,
    now: () => clock,
  };
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "retcon-watch-"));
  live = allLive();
  clock = new Date("2026-12-21T22:00:00Z");
  deps = await makeDeps();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("watchTick", () => {
  it("delivers every case on the first tick", async () => {
    const r = await watchTick(deps);
    expect(r.gitSha).toBe(SHA);
    expect(r.cases).toHaveLength(6);
    expect(r.delivered).toHaveLength(6);
    expect(r.repeats).toEqual([]);
    expect(deps.seen.all().every((e) => e.delivered && e.status === "open")).toBe(true);
    expect(await deps.mailbox.pending(deps.sessionId)).toBe(6);
    const text = readFileSync(path.join(dir, "logs", `night-${NIGHT}.log`), "utf8");
    expect(text).toMatch(/watchman\s+drift on Deployment\/cartservice: \d+ field\(s\) by \S+ → case [0-9a-f]{16}/);
    expect(text).toContain("tick: 6 open, 6 new, 0 resolved @ 0123456");
  });

  it("words an extra object and a missing one for what they are", async () => {
    live = live.filter((o) => !(o.kind === "Deployment" && o.metadata.name === "cartservice"));
    await watchTick(deps);
    const text = readFileSync(path.join(dir, "logs", `night-${NIGHT}.log`), "utf8");
    expect(text).toMatch(/drift on HorizontalPodAutoscaler\/frontend: exists live but not in Git \(created by unknown\) → case/);
    expect(text).toMatch(/drift on Deployment\/cartservice: is in Git but missing live → case/);
    expect(text).not.toContain("0 field(s)");
  });

  it("only counts repeats on the second tick", async () => {
    const first = await watchTick(deps);
    clock = new Date("2026-12-21T22:05:00Z");
    const second = await watchTick(deps);
    expect(second.delivered).toEqual([]);
    expect(second.repeats.sort()).toEqual(first.delivered.sort());
    for (const e of deps.seen.all()) {
      expect(e.ticks).toBe(2);
      expect(e.firstSeen).toBe("2026-12-21T22:00:00.000Z");
      expect(e.lastSeen).toBe("2026-12-21T22:05:00.000Z");
    }
    expect(await deps.mailbox.pending(deps.sessionId)).toBe(6);
    const text = readFileSync(path.join(dir, "logs", `night-${NIGHT}.log`), "utf8");
    expect(text).not.toContain("still drifting");
  });

  it("logs a repeat at most once per hour", async () => {
    await watchTick(deps);
    clock = new Date("2026-12-21T23:10:00Z");
    await watchTick(deps);
    clock = new Date("2026-12-21T23:20:00Z");
    await watchTick(deps);
    const text = readFileSync(path.join(dir, "logs", `night-${NIGHT}.log`), "utf8");
    const first = new Date("2026-12-21T22:00:00Z");
    const local = `${String(first.getHours()).padStart(2, "0")}:${String(first.getMinutes()).padStart(2, "0")}`;
    expect(text.match(new RegExp(`still drifting since ${local}$`, "gm"))).toHaveLength(6);
    expect(text).not.toMatch(/\d{4}-\d\d-\d\dT/);
  });

  it("reports a case as resolved once live matches Git again", async () => {
    const first = await watchTick(deps);
    const cart = first.cases.find((c) => c.ref.name === "cartservice")!;
    live = live.map((o) => (o.kind === "Deployment" && o.metadata.name === "cartservice" ? matchingLive(o) : o));
    clock = new Date("2026-12-21T22:10:00Z");
    const third = await watchTick(deps);
    expect(third.resolved).toEqual([cart.caseId]);
    expect(deps.seen.get(cart.caseId)?.status).toBe("resolved");
    expect(third.cases).toHaveLength(5);
    const text = readFileSync(path.join(dir, "logs", `night-${NIGHT}.log`), "utf8");
    expect(text).toContain(`case ${cart.caseId} resolved (live matches Git again)`);
  });

  it("delivers a drift that comes back after it resolved as a new episode, but not an unresolved one", async () => {
    const first = await watchTick(deps);
    const cart = first.cases.find((c) => c.ref.name === "cartservice")!;
    const drifted = live;
    live = live.map((o) => (o.kind === "Deployment" && o.metadata.name === "cartservice" ? matchingLive(o) : o));
    clock = new Date("2026-12-21T22:10:00Z");
    await watchTick(deps);
    live = drifted;
    clock = new Date("2026-12-21T22:20:00Z");
    const third = await watchTick(deps);
    expect(third.delivered).toEqual([`${cart.caseId}-e2`]);
    expect(await deps.mailbox.pending(deps.sessionId)).toBe(7);
    expect(await deps.mailbox.caseById(deps.sessionId, `${cart.caseId}-e2`)).toMatchObject({ caseId: `${cart.caseId}-e2`, ref: cart.ref });
    clock = new Date("2026-12-21T22:30:00Z");
    const fourth = await watchTick(deps);
    expect(fourth.delivered).toEqual([]);
    expect(fourth.repeats).toContain(cart.caseId);
    expect(deps.seen.get(cart.caseId)).toMatchObject({ episode: 2, delivered: true });
  });
});

function matchingLive(obj: Record<string, any>): Record<string, any> {
  const desired = (allDesired() as Record<string, any>[]).find((d) => d.kind === "Deployment" && d.metadata.name === obj.metadata.name)!;
  return { ...desired, metadata: { ...desired.metadata, managedFields: obj.metadata.managedFields } };
}

describe("SeenStore", () => {
  it("persists across instances and reopens a resolved case", async () => {
    const [c] = buildCases(allDesired(), live, SHA, "t0");
    const file = path.join(dir, "persist.json");
    const a = new SeenStore(file);
    expect(a.upsert(c, "t0").isNew).toBe(true);
    expect(a.resolveMissing(new Set(), "t1").map((e) => e.caseId)).toEqual([c.caseId]);
    expect(a.resolveMissing(new Set(), "t2")).toEqual([]);
    const b = new SeenStore(file);
    expect(b.get(c.caseId)?.status).toBe("resolved");
    const again = b.upsert(c, "t3");
    expect(again.isNew).toBe(false);
    expect(again.entry).toMatchObject({ status: "open", ticks: 2, firstSeen: "t0", lastSeen: "t3" });
  });

  it("counts episodes and loads an old file without one as episode 1", () => {
    const [c] = buildCases(allDesired(), live, SHA, "t0");
    const file = path.join(dir, "episodes.json");
    const a = new SeenStore(file);
    expect(a.upsert(c, "t0").entry.episode).toBe(1);
    a.markDelivered(c.caseId);
    expect(a.upsert(c, "t1").entry).toMatchObject({ episode: 1, delivered: true });
    a.resolveMissing(new Set(), "t2");
    expect(a.upsert(c, "t3").entry).toMatchObject({ episode: 2, delivered: false, status: "open" });
    const old = a.all().map(({ episode: _episode, ...rest }) => rest);
    writeFileSync(file, JSON.stringify(old));
    expect(new SeenStore(file).get(c.caseId)?.episode).toBe(1);
  });

  it("refuses to mark an unknown case delivered", () => {
    expect(() => deps.seen.markDelivered("nope")).toThrow(/unknown case/);
  });
});

describe("CaseMailbox", () => {
  const sample = () => buildCases(allDesired(), live, SHA, "2026-12-21T22:00:00.000Z")[0];

  it("reuses the open session for a night", async () => {
    expect(await deps.mailbox.open(NIGHT)).toBe(deps.sessionId);
    expect(await deps.mailbox.open("2026-12-22")).not.toBe(deps.sessionId);
  });

  it("delivers idempotently, claims once and counts pending down after ack", async () => {
    const c = sample();
    const first = await deps.mailbox.deliver(deps.sessionId, c);
    const second = await deps.mailbox.deliver(deps.sessionId, c);
    expect(first.duplicate).toBe(false);
    expect(second).toEqual({ deliveryId: first.deliveryId, duplicate: true });
    expect(await deps.mailbox.pending(deps.sessionId)).toBe(1);

    const claimed = await deps.mailbox.claim(deps.sessionId, "worker-1", 60_000);
    expect(claimed?.deliveryId).toBe(first.deliveryId);
    expect(claimed?.c).toEqual(c);
    expect(await deps.mailbox.claim(deps.sessionId, "worker-2", 60_000)).toBeNull();

    await deps.mailbox.ack(first.deliveryId, { status: "handled", summary: "kept", evidenceRefs: ["pr#1"] });
    expect(await deps.mailbox.pending(deps.sessionId)).toBe(0);
    expect(await deps.mailbox.claim(deps.sessionId, "worker-1", 60_000)).toBeNull();
  });

  it("makes an unacknowledged claim claimable again after the lease expires", async () => {
    await deps.mailbox.deliver(deps.sessionId, sample());
    const a = await deps.mailbox.claim(deps.sessionId, "worker-1", 200);
    expect(a).not.toBeNull();
    expect(await deps.mailbox.claim(deps.sessionId, "worker-2", 200)).toBeNull();
    await new Promise((r) => setTimeout(r, 1200));
    const b = await deps.mailbox.claim(deps.sessionId, "worker-2", 60_000);
    expect(b?.deliveryId).toBe(a?.deliveryId);
    await deps.mailbox.ack(b!.deliveryId, { status: "failed", summary: "boom", evidenceRefs: [] });
    expect(await deps.mailbox.pending(deps.sessionId)).toBe(0);
  });

  it("rejects an ack for an unknown delivery", async () => {
    await expect(deps.mailbox.ack("nope", { status: "handled", summary: "", evidenceRefs: [] })).rejects.toThrow(/unknown delivery/);
  });
});
