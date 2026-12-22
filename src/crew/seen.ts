import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DriftCase, ResourceRef } from "../domain/types.ts";

export type SeenEntry = {
  caseId: string;
  ref: ResourceRef;
  kind: DriftCase["kind"];
  firstSeen: string;
  lastSeen: string;
  ticks: number;
  status: "open" | "resolved";
  delivered: boolean;
  /** 1 on first sight; incremented when a resolved drift is seen again. */
  episode: number;
};

/** A resolved entry seen again starts a new episode that must be delivered again. */
function reseen(prev: SeenEntry, now: string): SeenEntry {
  const next = { ...prev, lastSeen: now, ticks: prev.ticks + 1, status: "open" as const };
  return prev.status === "resolved" ? { ...next, episode: prev.episode + 1, delivered: false } : next;
}

/** Which drift cases the watchman has seen, kept in a JSON file that is replaced atomically on every change. */
export class SeenStore {
  private readonly file: string;
  private readonly entries = new Map<string, SeenEntry>();

  constructor(file: string) {
    this.file = file;
    if (!existsSync(file)) return;
    const list = JSON.parse(readFileSync(file, "utf8")) as SeenEntry[];
    for (const e of list) this.entries.set(e.caseId, { ...e, episode: e.episode ?? 1 });
  }

  get(caseId: string): SeenEntry | undefined {
    return this.entries.get(caseId);
  }

  all(): SeenEntry[] {
    return [...this.entries.values()];
  }

  upsert(c: DriftCase, now: string): { entry: SeenEntry; isNew: boolean } {
    const prev = this.entries.get(c.caseId);
    const entry: SeenEntry = prev ? reseen(prev, now) : { caseId: c.caseId, ref: c.ref, kind: c.kind, firstSeen: now, lastSeen: now, ticks: 1, status: "open", delivered: false, episode: 1 };
    this.entries.set(c.caseId, entry);
    this.save();
    return { entry, isNew: prev === undefined };
  }

  markDelivered(caseId: string): void {
    const entry = this.entries.get(caseId);
    if (!entry) throw new Error(`unknown case ${caseId}`);
    entry.delivered = true;
    this.save();
  }

  resolveMissing(presentIds: Set<string>, _now: string): SeenEntry[] {
    const resolved: SeenEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.status !== "open" || presentIds.has(entry.caseId)) continue;
      entry.status = "resolved";
      resolved.push(entry);
    }
    if (resolved.length > 0) this.save();
    return resolved;
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.all(), null, 2));
    renameSync(tmp, this.file);
  }
}
