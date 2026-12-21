import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The date (YYYY-MM-DD) the night started: before noon local time it is still last evening's night. */
export function nightId(d: Date): string {
  const start = d.getHours() < 12 ? new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1) : d;
  return `${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}`;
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
    const time = `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
    appendFileSync(this.textFile, `${time}  ${role.padEnd(11)}  ${message}\n`);
    appendFileSync(this.jsonFile, `${JSON.stringify({ at: now.toISOString(), role, message, ...data })}\n`);
  }
}
