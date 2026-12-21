import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ResourceRef } from "../domain/types.ts";
import type { ClusterPort } from "../ports/cluster.ts";

export type HealthObservation = {
  at: string;
  ref: ResourceRef;
  pod: string;
  restarts: number;
  lastTermination: { reason: string; finishedAt: string } | null;
  ready: boolean;
};

export type HealthSummary = {
  terminations: { reason: string; at: string; pod: string }[];
  lastRestartAt: string | null;
  currentRestarts: number;
};

/** What `record` did with an observation: nothing new, a changed pod, or a termination never seen before. */
export type Recorded = "unchanged" | "changed" | "terminated";

export type SampleHooks = {
  onTermination?: (obs: HealthObservation) => void;
  onError?: (ref: ResourceRef, error: unknown) => void;
};

const refKey = (ref: ResourceRef): string => `${ref.namespace}/${ref.kind}/${ref.name}`;
const podKey = (obs: HealthObservation): string => `${refKey(obs.ref)}/${obs.pod}`;
const stateOf = (obs: HealthObservation): string => `${obs.restarts}|${obs.lastTermination?.finishedAt ?? ""}`;

function readObservations(file: string): HealthObservation[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as HealthObservation);
}

/** The crew's own record of workload health, kept because the pod that shows an incident is gone within seconds of the fix. */
export class HealthLog {
  private readonly file: string;
  private readonly now: () => Date;
  private readonly observations: HealthObservation[];
  private readonly latest = new Map<string, HealthObservation>();

  constructor(file: string, now: () => Date = () => new Date()) {
    this.file = file;
    this.now = now;
    this.observations = readObservations(file);
    for (const obs of this.observations) this.latest.set(podKey(obs), obs);
  }

  record(obs: HealthObservation): Recorded {
    const before = this.latest.get(podKey(obs));
    if (before && stateOf(before) === stateOf(obs)) return "unchanged";
    mkdirSync(path.dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(obs)}\n`);
    this.observations.push(obs);
    this.latest.set(podKey(obs), obs);
    const finished = obs.lastTermination?.finishedAt;
    return finished !== undefined && finished !== before?.lastTermination?.finishedAt ? "terminated" : "changed";
  }

  /** Observations of one workload, oldest first; `windowMs` keeps only those recorded within that long before now. */
  history(ref: ResourceRef, windowMs?: number): HealthObservation[] {
    const cutoff = windowMs === undefined ? Number.NEGATIVE_INFINITY : this.now().getTime() - windowMs;
    return this.observations.filter((o) => refKey(o.ref) === refKey(ref) && Date.parse(o.at) >= cutoff);
  }

  summary(ref: ResourceRef, windowMs?: number): HealthSummary {
    const seen = this.history(ref, windowMs);
    const unique = new Map<string, HealthSummary["terminations"][number]>();
    for (const o of seen) {
      if (o.lastTermination) unique.set(`${o.pod}|${o.lastTermination.finishedAt}`, { reason: o.lastTermination.reason, at: o.lastTermination.finishedAt, pod: o.pod });
    }
    const terminations = [...unique.values()].sort((a, b) => a.at.localeCompare(b.at));
    const last = seen.at(-1);
    return { terminations, lastRestartAt: terminations.at(-1)?.at ?? null, currentRestarts: last?.restarts ?? 0 };
  }
}

async function sampleOne(cluster: ClusterPort, ref: ResourceRef, log: HealthLog, at: string, hooks: SampleHooks): Promise<number> {
  let written = 0;
  for (const pod of await cluster.pods(ref)) {
    const obs: HealthObservation = { at, ref, pod: pod.name, restarts: pod.restarts, lastTermination: pod.lastTermination, ready: pod.ready };
    const result = log.record(obs);
    if (result !== "unchanged") written += 1;
    if (result === "terminated") hooks.onTermination?.(obs);
  }
  return written;
}

/** Record the pods of every ref; returns how many new records were written. A ref that fails is reported and skipped. */
export async function sampleHealth(cluster: ClusterPort, refs: ResourceRef[], log: HealthLog, now: () => Date, hooks: SampleHooks = {}): Promise<number> {
  let written = 0;
  for (const ref of refs) {
    try {
      written += await sampleOne(cluster, ref, log, now().toISOString(), hooks);
    } catch (error) {
      hooks.onError?.(ref, error);
    }
  }
  return written;
}
