import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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

function atOf(line: string): Date | null {
  if (line.trim() === "") return null;
  try {
    const at = (JSON.parse(line) as { at?: unknown }).at;
    const t = typeof at === "string" ? Date.parse(at) : Number.NaN;
    return Number.isFinite(t) ? new Date(t) : null;
  } catch {
    return null; // a torn last line from a process killed mid-write
  }
}

/** When the previous process of this night last logged something, or null when there is no log yet: where a restart carries on from. */
export function resumePoint(dir: string, night: string): Date | null {
  const file = path.join(dir, `night-${night}.jsonl`);
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = atOf(lines[i] as string);
    if (at) return at;
  }
  return null;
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
