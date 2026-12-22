import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSlash, trimTrailing } from "../domain/trim.ts";

export type CallRecord = {
  port: string;
  method: string;
  argsKey: string;
  /** The call's full arguments as JSON (truncated), for inspection; not part of the call's identity. */
  args?: unknown;
  seq: number;
  at: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  durationMs: number;
  sync?: boolean;
};

const MAX_STRING = 4000;
const BOUNDARY = String.raw`(?<=^|[\s"'=])`;
const TAIL = String.raw`([^\s"']*)`;
const RUNS_RE = new RegExp(String.raw`${BOUNDARY}(?:[A-Za-z]:)?[\\/](?:[^\s"'\\/]+[\\/])*?(runs|\.retcon)[\\/]${TAIL}`, "g");

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tmpRegExp(): RegExp {
  const root = trimTrailing(os.tmpdir(), isSlash);
  const body = root.split(/[\\/]+/).map(escapeRegExp).join(String.raw`[\\/]+`);
  return new RegExp(`${body}(?:[\\\\/]+${TAIL}|(?=[\\s"']|$))`, process.platform === "win32" ? "gi" : "g");
}

const TMP_RE = tmpRegExp();

function slashes(s: string): string {
  return s.replace(/\\/g, "/");
}

function hashString(s: string): string {
  return `sha256:${createHash("sha256").update(s).digest("hex").slice(0, 16)}`;
}

function normaliseString(s: string): string {
  // Length check first: oversized strings never reach the (backtracking) path regexes.
  if (s.length > MAX_STRING) return hashString(s);
  const out = s
    .replace(TMP_RE, (_m, tail: string | undefined) => `<tmp>/${slashes(tail ?? "")}`)
    .replace(RUNS_RE, (_m, marker: string, tail: string) => `<${marker.replace(".", "")}>/${slashes(tail)}`);
  return out.length <= MAX_STRING ? out : hashString(out);
}

function stable(value: unknown, stack: object[]): unknown {
  if (typeof value === "string") return normaliseString(value);
  if (value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function") return "<function>";
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (stack.includes(value)) return "<circular>";
  const next = [...stack, value];
  if (Array.isArray(value)) return value.map((v) => stable(v, next));
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([k, v]) => [k, stable(v, next)]));
}

function stringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stringify).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const parts = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}:${stringify(v)}`);
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Stable JSON of call arguments with volatile paths and oversized strings normalised. */
export function argsKey(args: unknown[]): string {
  return stringify(stable(args, []));
}

/** Per method: the part of the arguments that identifies a call; the rest is data and never decides a replay match. */
export type KeyOf = Record<string, (args: unknown[]) => unknown[]>;

/** The key of a call: from `keyOf[method]` when given for that method, else from the raw args. */
export function callKey(method: string, args: unknown[], keyOf?: KeyOf): string {
  const pick = keyOf !== undefined && Object.hasOwn(keyOf, method) ? keyOf[method] : undefined;
  return argsKey(pick ? pick(args) : args);
}

const MAX_ARGS = 20_000;

function argsJson(args: unknown[]): string {
  let text: string;
  try {
    text = JSON.stringify(args) ?? "null";
  } catch (e) {
    text = JSON.stringify(`<unserialisable: ${messageOf(e)}>`);
  }
  return text.length <= MAX_ARGS ? text : text.slice(0, MAX_ARGS);
}

type Clock = { now(): Date };
const SYSTEM_CLOCK: Clock = { now: () => new Date() };

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isPromise(v: unknown): v is Promise<unknown> {
  return typeof (v as { then?: unknown } | null)?.then === "function";
}

type Context = { name: string; sink: (rec: CallRecord) => void; clock: Clock; seqs: Map<string, number>; keyOf?: KeyOf };

function seqId(name: string, method: string, key: string): string {
  return `${name}\0${method}\0${key}`;
}

/** The next free `seq` per key after `initial`: a restarted process carries on where the first one stopped. */
function seqsAfter(name: string, initial: CallRecord[]): Map<string, number> {
  const seqs = new Map<string, number>();
  for (const rec of initial) {
    if (rec.port !== name) continue;
    const id = seqId(name, rec.method, rec.argsKey);
    seqs.set(id, Math.max(seqs.get(id) ?? 0, rec.seq + 1));
  }
  return seqs;
}

function nextSeq(ctx: Context, method: string, key: string): number {
  const id = seqId(ctx.name, method, key);
  const seq = ctx.seqs.get(id) ?? 0;
  ctx.seqs.set(id, seq + 1);
  return seq;
}

function invoke(ctx: Context, target: object, method: string, fn: (...a: unknown[]) => unknown, args: unknown[]): unknown {
  const key = callKey(method, args, ctx.keyOf);
  const seq = nextSeq(ctx, method, key);
  const full = argsJson(args);
  const started = ctx.clock.now();
  const emit = (outcome: Partial<CallRecord>): void => {
    const durationMs = Math.max(0, ctx.clock.now().getTime() - started.getTime());
    ctx.sink({ port: ctx.name, method, argsKey: key, args: full, seq, at: started.toISOString(), ok: true, durationMs, ...outcome });
  };
  const fail = (e: unknown, sync: boolean): void => emit({ ok: false, error: messageOf(e), ...(sync ? { sync } : {}) });
  let out: unknown;
  try {
    out = fn.apply(target, args);
  } catch (e) {
    fail(e, true);
    throw e;
  }
  if (isPromise(out)) {
    return out.then(
      (result) => {
        emit({ result });
        return result;
      },
      (e: unknown) => {
        fail(e, false);
        throw e;
      },
    );
  }
  emit({ result: out, sync: true });
  return out;
}

/**
 * Wrap a port so every method call is emitted to `sink`; behaviour is otherwise unchanged.
 * `initial` are the records already written by an earlier process of the same night: numbering continues after them.
 */
export function recording<T extends object>(port: T, name: string, sink: (rec: CallRecord) => void, clock: Clock = SYSTEM_CLOCK, initial: CallRecord[] = [], keyOf?: KeyOf): T {
  const ctx: Context = { name, sink, clock, seqs: seqsAfter(name, initial), ...(keyOf ? { keyOf } : {}) };
  return new Proxy(port, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== "function" || typeof prop !== "string") return value;
      return (...args: unknown[]) => invoke(ctx, target, prop, value as (...a: unknown[]) => unknown, args);
    },
  });
}

function isJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

/** A process killed mid-write leaves a final line without its newline: cut it when torn, end it when whole, so the next record starts on a line of its own. */
function mendTail(file: string): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  if (text === "" || text.endsWith("\n")) return;
  const cut = text.lastIndexOf("\n") + 1;
  if (isJson(text.slice(cut))) appendFileSync(file, "\n");
  else truncateSync(file, Buffer.byteLength(text.slice(0, cut)));
}

/** Append one JSON line per record to `file`; records already in the file are kept. */
export function jsonlSink(file: string): (rec: CallRecord) => void {
  mkdirSync(path.dirname(file), { recursive: true });
  mendTail(file);
  return (rec) => appendFileSync(file, `${JSON.stringify(rec)}\n`);
}

/** The records an earlier process of the same night already wrote to `file`; none when it does not exist yet. */
export function existingRecords(file: string): CallRecord[] {
  return existsSync(file) ? loadRecords(file) : [];
}

/** Read records back; a torn final line (crash mid-write) is ignored. */
export function loadRecords(file: string): CallRecord[] {
  const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
  return lines.flatMap((line, i) => {
    try {
      return [JSON.parse(line) as CallRecord];
    } catch (e) {
      if (i === lines.length - 1) return [];
      throw e;
    }
  });
}
