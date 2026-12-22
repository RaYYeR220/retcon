import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HealthLog, sampleHealth } from "../../src/crew/health.ts";
import type { HealthObservation } from "../../src/crew/health.ts";
import type { ResourceRef } from "../../src/domain/types.ts";
import type { ClusterPort, PodStatus } from "../../src/ports/cluster.ts";

const ref: ResourceRef = { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "cartservice" };
const other: ResourceRef = { ...ref, name: "emailservice" };
const NOW = new Date("2026-12-21T03:00:00Z");

const obs = (o: Partial<HealthObservation> = {}): HealthObservation => ({ at: "2026-12-21T02:00:00Z", ref, pod: "cart-a", restarts: 0, lastTermination: null, ready: true, ...o });
const oom = (finishedAt: string) => ({ reason: "OOMKilled", finishedAt });

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "retcon-health-"));
  file = path.join(dir, "runs", "night", "health.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("HealthLog", () => {
  it("dedupes unchanged samples, records a new pod, a restart and a new termination once", () => {
    const log = new HealthLog(file, () => NOW);
    expect(log.record(obs())).toBe("changed");
    expect(log.record(obs({ at: "2026-12-21T02:01:00Z" }))).toBe("unchanged");
    expect(log.record(obs({ pod: "cart-b" }))).toBe("changed");
    expect(log.record(obs({ restarts: 1, lastTermination: oom("2026-12-21T02:02:00Z") }))).toBe("terminated");
    expect(log.record(obs({ restarts: 1, lastTermination: oom("2026-12-21T02:02:00Z"), at: "2026-12-21T02:03:00Z" }))).toBe("unchanged");
    expect(log.record(obs({ restarts: 2, lastTermination: oom("2026-12-21T02:05:00Z") }))).toBe("terminated");
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(4);
  });

  it("survives a reload without re-recording what it already saw", () => {
    const first = new HealthLog(file, () => NOW);
    first.record(obs({ restarts: 1, lastTermination: oom("2026-12-21T02:02:00Z") }));
    const second = new HealthLog(file, () => NOW);
    expect(second.record(obs({ restarts: 1, lastTermination: oom("2026-12-21T02:02:00Z") }))).toBe("unchanged");
    expect(second.history(ref)).toHaveLength(1);
    expect(second.record(obs({ restarts: 2, lastTermination: oom("2026-12-21T02:09:00Z") }))).toBe("terminated");
  });

  it("summarises terminations in time order, scoped to one workload and a window", () => {
    const log = new HealthLog(file, () => NOW);
    log.record(obs({ pod: "cart-b", restarts: 2, lastTermination: oom("2026-12-21T02:20:00Z"), at: "2026-12-21T02:21:00Z" }));
    log.record(obs({ pod: "cart-a", restarts: 1, lastTermination: oom("2026-12-21T02:10:00Z"), at: "2026-12-21T02:11:00Z" }));
    log.record(obs({ ref: other, pod: "mail-a", restarts: 1, lastTermination: oom("2026-12-21T02:15:00Z") }));
    log.record(obs({ pod: "cart-c", restarts: 0, at: "2026-12-21T02:40:00Z" }));
    expect(log.summary(ref)).toEqual({
      terminations: [
        { reason: "OOMKilled", at: "2026-12-21T02:10:00Z", pod: "cart-a" },
        { reason: "OOMKilled", at: "2026-12-21T02:20:00Z", pod: "cart-b" },
      ],
      lastRestartAt: "2026-12-21T02:20:00Z",
      currentRestarts: 0,
      peakMemoryMi: null,
    });
    expect(log.history(ref, 30 * 60_000).map((o) => o.pod)).toEqual(["cart-c"]);
    expect(log.summary({ ...ref, name: "none" })).toEqual({ terminations: [], lastRestartAt: null, currentRestarts: 0, peakMemoryMi: null });
  });

  it("reports the peak memory over the window and records a higher reading of an otherwise unchanged pod", () => {
    const log = new HealthLog(file, () => NOW);
    expect(log.record(obs({ memoryMi: 20 }))).toBe("changed");
    expect(log.record(obs({ at: "2026-12-21T02:01:00Z", memoryMi: 20 }))).toBe("unchanged");
    expect(log.record(obs({ at: "2026-12-21T02:02:00Z", memoryMi: 44.5 }))).toBe("changed");
    expect(log.record(obs({ at: "2026-12-21T02:03:00Z", memoryMi: 10 }))).toBe("unchanged");
    expect(log.summary(ref).peakMemoryMi).toBe(44.5);
    expect(log.summary(ref, 10 * 60_000).peakMemoryMi).toBeNull();
  });
});

describe("sampleHealth", () => {
  const pod = (name: string, extra: Partial<PodStatus> = {}): PodStatus => ({ name, ready: true, restarts: 0, lastTermination: null, imageIDs: [], startedAt: null, ...extra });

  it("records pods, counts new records, reports terminations and skips a failing ref", async () => {
    const cluster = {
      usage: async () => [{ pod: "cart-a", container: "server", memoryMi: 40, cpuMilli: 5 }, { pod: "cart-a", container: "side", memoryMi: 12, cpuMilli: 1 }],
      pods: async (r: ResourceRef) => {
        if (r.name === "emailservice") throw new Error("boom");
        return [pod("cart-a", { restarts: 1, lastTermination: oom("2026-12-21T02:02:00Z") })];
      },
    } as unknown as ClusterPort;
    const log = new HealthLog(file, () => NOW);
    const terminations: string[] = [];
    const errors: string[] = [];
    const hooks = { onTermination: (o: HealthObservation) => void terminations.push(o.pod), onError: (r: ResourceRef) => void errors.push(r.name) };
    expect(await sampleHealth(cluster, [other, ref], log, () => NOW, hooks)).toBe(1);
    expect(await sampleHealth(cluster, [other, ref], log, () => NOW, hooks)).toBe(0);
    expect(terminations).toEqual(["cart-a"]);
    expect(errors).toEqual(["emailservice", "emailservice"]);
    expect(log.history(ref)[0].at).toBe(NOW.toISOString());
    expect(log.history(ref)[0].memoryMi).toBe(40);
    expect(await sampleHealth(cluster, [ref], log, () => NOW)).toBe(0);
  });
});
