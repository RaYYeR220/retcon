import { tool } from "@future-agi/omega-core";
import type { JsonValue } from "@future-agi/omega-core";
import { ENV_VALUE, SECRET_NAME } from "../domain/policy.ts";
import type { DriftCase, FieldChange, ResourceRef } from "../domain/types.ts";
import { clockOf } from "../durability/runlog.ts";
import type { ClusterPort } from "../ports/cluster.ts";
import type { HealthLog } from "./health.ts";
import type { SeenStore } from "./seen.ts";

export const REDACTED = "<redacted>";
const MAX_EVENTS = 30;
const MAX_MESSAGE = 200;
const HEALTH_WINDOW_MS = 3 * 3_600_000;
const MAX_OBSERVATIONS = 20;
const MAX_ROLLOUTS = 5;

export type ChangeView = { path: string; git: JsonValue; live: JsonValue; manager: string | null; operation: string | null; time: string | null };

/** Local `HH:MM:SS` of an ISO time (process TZ), the only form of a time the model sees; anything that is not a date passes through. */
export function localTime<T extends string | null | undefined>(iso: T): T | string {
  if (typeof iso !== "string" || iso === "") return iso;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : clockOf(d);
}

const plain = (v: unknown): JsonValue => (v === undefined ? null : (JSON.parse(JSON.stringify(v)) as JsonValue));

function secretEnvPath(path: string): boolean {
  const m = ENV_VALUE.exec(path);
  return m !== null && SECRET_NAME.test(m[1]);
}

function literalSecrets(c: DriftCase): string[] {
  const found: string[] = [];
  for (const ch of c.changes) {
    if (!secretEnvPath(ch.path)) continue;
    for (const v of [ch.desired, ch.live]) if (typeof v === "string" && v !== "") found.push(v);
  }
  return found;
}

function scrubString(s: string, secrets: string[]): string {
  return secrets.reduce((text, secret) => text.split(secret).join(REDACTED), s);
}

function isSecretEnvEntry(v: Record<string, unknown>): boolean {
  return typeof v.name === "string" && SECRET_NAME.test(v.name) && typeof v.value === "string";
}

function scrub(v: JsonValue, secrets: string[]): JsonValue {
  if (typeof v === "string") return scrubString(v, secrets);
  if (Array.isArray(v)) return v.map((item) => scrub(item, secrets));
  if (v === null || typeof v !== "object") return v;
  const entry = v as Record<string, JsonValue>;
  const hide = isSecretEnvEntry(entry);
  return Object.fromEntries(Object.entries(entry).map(([k, val]) => [k, hide && k === "value" ? REDACTED : scrub(val, secrets)]));
}

function sideView(ch: FieldChange, value: unknown, secrets: string[]): JsonValue {
  if (value === undefined || value === null) return null;
  return secretEnvPath(ch.path) ? REDACTED : scrub(plain(value), secrets);
}

/** The case's changes as the model may see them: secret env values are replaced by "<redacted>". */
export function changeViews(c: DriftCase): ChangeView[] {
  const secrets = literalSecrets(c);
  return c.changes.map((ch) => ({
    path: ch.path,
    git: sideView(ch, ch.desired, secrets),
    live: sideView(ch, ch.live, secrets),
    manager: ch.manager,
    operation: ch.operation,
    time: ch.time,
  }));
}

function eventTime(e: Record<string, any>): string {
  return String(e.lastTimestamp ?? e.eventTime ?? e.firstTimestamp ?? e.metadata?.creationTimestamp ?? "");
}

function eventView(e: Record<string, any>, secrets: string[]): JsonValue {
  const message = scrubString(String(e.message ?? ""), secrets).slice(0, MAX_MESSAGE);
  return { time: localTime(eventTime(e)), type: String(e.type ?? ""), reason: String(e.reason ?? ""), message };
}

type Termination = { reason: string; finishedAt: string } | null;
const termView = (t: Termination): JsonValue => (t === null ? null : { reason: t.reason, finishedAt: localTime(t.finishedAt) });

const sameRef = (a: ResourceRef, b: ResourceRef): boolean =>
  a.apiVersion === b.apiVersion && a.kind === b.kind && a.namespace === b.namespace && a.name === b.name;

/** Read-only evidence tools bound to one case. Every result is plain JSON with secret values redacted. */
export function evidenceTools(cluster: ClusterPort, seen: SeenStore, c: DriftCase, health: HealthLog) {
  const secrets = literalSecrets(c);
  return [
    tool({
      name: "get_pod_status",
      description: "Pods of the workload: ready, restart count, last termination (reason, finishedAt), start time and image IDs.",
      annotations: { readOnly: true },
      execute: async () => {
        const pods = await cluster.pods(c.ref);
        return plain(pods.map((p) => ({ name: p.name, ready: p.ready, restarts: p.restarts, lastTermination: termView(p.lastTermination), startedAt: localTime(p.startedAt), imageIDs: p.imageIDs })));
      },
    }),
    tool({
      name: "get_events",
      description: "The last 30 Kubernetes events of the workload and its pods, oldest first: time, type, reason, message.",
      annotations: { readOnly: true },
      execute: async () => {
        const events = await cluster.events(c.ref);
        const sorted = [...events].sort((a, b) => eventTime(a).localeCompare(eventTime(b)));
        return sorted.slice(-MAX_EVENTS).map((e) => eventView(e, secrets));
      },
    }),
    tool({
      name: "get_health_history",
      description: "The crew's own health record of the workload over the last 3 hours, kept even after old pods are gone: every pod termination seen (reason, time, pod), the last restart time, the current restart count, the peak memory usage in Mi (peakMemoryMi), and the last 20 observations.",
      annotations: { readOnly: true },
      execute: () => {
        const summary = health.summary(c.ref, HEALTH_WINDOW_MS);
        const observations = health.history(c.ref, HEALTH_WINDOW_MS).slice(-MAX_OBSERVATIONS).map(({ at, pod, restarts, lastTermination, ready, memoryMi }) => ({ at: localTime(at), pod, restarts, lastTermination: termView(lastTermination), ready, memoryMi: memoryMi ?? null }));
        const terminations = summary.terminations.map((t) => ({ ...t, at: localTime(t.at) }));
        return plain({ terminations, lastRestartAt: localTime(summary.lastRestartAt), currentRestarts: summary.currentRestarts, peakMemoryMi: summary.peakMemoryMi, observations });
      },
    }),
    tool({
      name: "get_usage",
      description: "Memory (Mi) and CPU (millicores) usage per container of the workload's pods right now, and the peak memory in Mi the crew recorded over the last 3 hours (peakMemoryMi, null when none). Current is empty when the metrics API is unavailable.",
      annotations: { readOnly: true },
      execute: async () => {
        const current = await cluster.usage(c.ref);
        return plain({ current, peakMemoryMi: health.summary(c.ref, HEALTH_WINDOW_MS).peakMemoryMi });
      },
    }),
    tool({
      name: "get_rollout_history",
      description: "The workload's ReplicaSets, newest first (up to 5): when each template version was created, its revision, container resources and image. The newest createdAt is when the live template last changed.",
      annotations: { readOnly: true },
      execute: async () => plain((await cluster.rollouts(c.ref)).slice(0, MAX_ROLLOUTS).map((r) => ({ ...r, createdAt: localTime(r.createdAt) }))),
    }),
    tool({
      name: "get_change_owner",
      description: "For each drifting field: who changed it (field manager), with which operation and when.",
      annotations: { readOnly: true },
      execute: () => changeViews(c).map(({ path, manager, operation, time }) => ({ path, manager, operation, time: localTime(time) })),
    }),
    tool({
      name: "get_past_cases",
      description: "Earlier sightings of drift on this same resource: first and last seen, how many ticks, status.",
      annotations: { readOnly: true },
      execute: () => seen.all().filter((e) => sameRef(e.ref, c.ref)).map((e) => ({ caseId: e.caseId, firstSeen: localTime(e.firstSeen), lastSeen: localTime(e.lastSeen), ticks: e.ticks, status: e.status })),
    }),
    tool({
      name: "get_live_vs_git",
      description: "The drifting fields with the value in Git and the value live.",
      annotations: { readOnly: true },
      execute: () => changeViews(c).map(({ path, git, live }) => ({ path, git, live })),
    }),
  ];
}
