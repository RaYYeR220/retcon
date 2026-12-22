import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The date (YYYY-MM-DD) the night started: before noon local time it is still last evening's night. */
export function nightId(d: Date): string {
  const start = d.getHours() < 12 ? new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1) : d;
  return `${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}`;
}

/** Local `HH:MM:SS` (or `HH:MM`) of a moment, the way the human log prints every time. */
export function clockOf(when: Date | string, withSeconds = true): string {
  const d = typeof when === "string" ? new Date(when) : when;
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return withSeconds ? `${hm}:${pad2(d.getSeconds())}` : hm;
}

const SYSTEM_CLOCK = { now: () => new Date() };

/** Human log (`night-<id>.log`) and structured log (`night-<id>.jsonl`) for one night. */
export class RunLog {
  private readonly textFile: string;
  private readonly jsonFile: string;
  private readonly clock: { now(): Date };

  constructor(dir: string, night: string, clock: { now(): Date } = SYSTEM_CLOCK) {
    mkdirSync(dir, { recursive: true });
    this.textFile = path.join(dir, `night-${night}.log`);
    this.jsonFile = path.join(dir, `night-${night}.jsonl`);
    this.clock = clock;
  }

  line(role: string, message: string, data: Record<string, unknown> = {}): void {
    const now = this.clock.now();
    appendFileSync(this.textFile, `${clockOf(now)}  ${role.padEnd(11)}  ${message}\n`);
    appendFileSync(this.jsonFile, `${JSON.stringify({ at: now.toISOString(), role, message, ...data })}\n`);
  }
}
