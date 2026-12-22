import { callKey } from "./record.ts";
import type { CallRecord, KeyOf } from "./record.ts";

export class ReplayMiss extends Error {
  readonly port: string;
  readonly method: string;
  readonly argsKey: string;
  constructor(port: string, method: string, argsKey: string) {
    super(`no recorded call for ${port}.${method}(${argsKey})`);
    this.name = "ReplayMiss";
    this.port = port;
    this.method = method;
    this.argsKey = argsKey;
  }
}

/** A call the recording has no more answers for, made after the recording's last call to that method: the recording simply ended. */
export class ReplayExhausted extends ReplayMiss {
  constructor(port: string, method: string, argsKey: string) {
    super(port, method, argsKey);
    this.name = "ReplayExhausted";
  }
}

/** `delay(ms, recordedMs)`: `ms` is the recorded duration divided by `speed`; `recordedMs` is the duration as recorded. */
export type ReplayOptions = {
  delay?: (ms: number, recordedMs: number) => Promise<void>;
  speed?: number;
  keyOf?: KeyOf;
  /** A restart: records that began before this moment were already served by the process that died, so they count as consumed. */
  from?: Date;
  /** The replay's own (virtual) time: with it, a call past the last record of its method is `ReplayExhausted`, not a plain miss. */
  now?: () => Date;
};

type Queue = { records: CallRecord[]; next: number };

function queueId(method: string, key: string): string {
  return `${method}\0${key}`;
}

function skipped(rec: CallRecord, from: Date | undefined): boolean {
  if (from === undefined) return false;
  const t = Date.parse(rec.at);
  return Number.isFinite(t) && t < from.getTime();
}

function buildQueues(name: string, records: CallRecord[], from?: Date): Map<string, Queue> {
  const queues = new Map<string, Queue>();
  for (const rec of records) {
    if (rec.port !== name || skipped(rec, from)) continue;
    const id = queueId(rec.method, rec.argsKey);
    const q = queues.get(id) ?? { records: [], next: 0 };
    q.records.push(rec);
    queues.set(id, q);
  }
  for (const q of queues.values()) q.records.sort(byTimeThenSeq);
  return queues;
}

function instant(rec: CallRecord): number {
  const t = Date.parse(rec.at);
  return Number.isFinite(t) ? t : 0;
}

/** The order the calls happened in: a restarted process may have reused `seq` numbers, `at` never repeats backwards. */
function byTimeThenSeq(a: CallRecord, b: CallRecord): number {
  return instant(a) - instant(b) || a.seq - b.seq;
}

function settle(rec: CallRecord): unknown {
  if (rec.ok) return rec.result;
  throw new Error(rec.error ?? "recorded call failed");
}

async function settleLater(rec: CallRecord, opts: ReplayOptions): Promise<unknown> {
  if (opts.delay) await opts.delay(rec.durationMs / (opts.speed ?? 1), rec.durationMs);
  return settle(rec);
}

/** When each method of the port was last called in the whole recording, as epoch ms. */
function lastCallOf(name: string, records: CallRecord[]): Map<string, number> {
  const last = new Map<string, number>();
  for (const rec of records) {
    if (rec.port !== name) continue;
    last.set(rec.method, Math.max(last.get(rec.method) ?? Number.NEGATIVE_INFINITY, instant(rec)));
  }
  return last;
}

/** A port whose methods return previously recorded results, in the order the calls happened. */
export function replaying<T extends object>(name: string, records: CallRecord[], opts: ReplayOptions = {}): T {
  const queues = buildQueues(name, records, opts.from);
  const lastCall = lastCallOf(name, records);
  const missFor = (method: string, key: string): ReplayMiss => {
    const last = lastCall.get(method);
    const ended = last !== undefined && opts.now !== undefined && opts.now().getTime() > last;
    return ended ? new ReplayExhausted(name, method, key) : new ReplayMiss(name, method, key);
  };
  const take = (method: string, args: unknown[]): CallRecord => {
    const key = callKey(method, args, opts.keyOf);
    const q = queues.get(queueId(method, key));
    const rec = q?.records[q.next];
    if (!q || !rec) throw missFor(method, key);
    q.next += 1;
    return rec;
  };
  return new Proxy({} as T, {
    get(_t, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      return (...args: unknown[]) => {
        const rec = take(prop, args);
        return rec.sync ? settle(rec) : settleLater(rec, opts);
      };
    },
  });
}
