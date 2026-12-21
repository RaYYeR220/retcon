import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

export type EffectRecord = { key: string; kind: string; at: string; value: unknown; via: "ran" | "found" };

export type OnceResult<T> = { value: T; replayed: boolean; via: "ledger" | "found" | "ran" };

function parseLines(text: string): EffectRecord[] {
  const out: EffectRecord[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line) as EffectRecord);
    } catch {
      continue; // torn trailing write from a crash: the effect is re-checked via `find`
    }
  }
  return out;
}

function appendDurably(file: string, rec: EffectRecord): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, "a");
  try {
    appendFileSync(fd, `${JSON.stringify(rec)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Append-only ledger of external effects, keyed for idempotency and shared through its file. */
export class EffectsLedger {
  private readonly file: string;
  private records = new Map<string, EffectRecord>();

  constructor(file: string) {
    this.file = file;
    this.reload();
  }

  has(key: string): boolean {
    return this.records.has(key);
  }

  get(key: string): EffectRecord | undefined {
    return this.records.get(key);
  }

  all(): EffectRecord[] {
    return [...this.records.values()];
  }

  async once<T>(key: string, kind: string, fn: () => Promise<T>, find?: () => Promise<T | null>): Promise<OnceResult<T>> {
    this.reload();
    const existing = this.records.get(key);
    if (existing) return { value: existing.value as T, replayed: true, via: "ledger" };
    const found = find ? await find() : null;
    if (found !== null) {
      this.append({ key, kind, at: new Date().toISOString(), value: found, via: "found" });
      return { value: found, replayed: true, via: "found" };
    }
    const value = await fn();
    this.append({ key, kind, at: new Date().toISOString(), value, via: "ran" });
    return { value, replayed: false, via: "ran" };
  }

  private append(rec: EffectRecord): void {
    appendDurably(this.file, rec);
    this.records.set(rec.key, rec);
  }

  private reload(): void {
    const next = new Map<string, EffectRecord>();
    if (existsSync(this.file)) {
      for (const rec of parseLines(readFileSync(this.file, "utf8"))) if (!next.has(rec.key)) next.set(rec.key, rec);
    }
    this.records = next;
  }
}
