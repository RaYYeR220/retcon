import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { argsKey, existingRecords, jsonlSink, loadRecords, recording } from "../../src/adapters/record.ts";
import type { CallRecord } from "../../src/adapters/record.ts";
import { ReplayExhausted, ReplayMiss, replaying } from "../../src/adapters/replay.ts";

class FakePort {
  label = "fake";
  private n = 0;
  async next(arg: unknown): Promise<{ n: number; arg: unknown }> {
    this.n += 1;
    return { n: this.n, arg };
  }
  async boom(): Promise<never> {
    throw new Error("kaboom");
  }
  url(pr: number): string {
    return `https://dash/${pr}`;
  }
  explode(): never {
    throw new Error("sync kaboom");
  }
}

const fixedClock = (() => {
  let t = Date.UTC(2026, 0, 1);
  return { now: () => new Date((t += 5)) };
})();

function record(port: FakePort): { proxy: FakePort; recs: CallRecord[] } {
  const recs: CallRecord[] = [];
  return { proxy: recording(port, "fake", (r) => recs.push(r), fixedClock), recs };
}

describe("recording", () => {
  it("passes through results, errors and non-function properties", async () => {
    const { proxy, recs } = record(new FakePort());
    expect(proxy.label).toBe("fake");
    expect(await proxy.next("a")).toEqual({ n: 1, arg: "a" });
    await expect(proxy.boom()).rejects.toThrow("kaboom");
    expect(proxy.url(7)).toBe("https://dash/7");
    expect(() => proxy.explode()).toThrow("sync kaboom");
    expect(recs.map((r) => [r.method, r.ok, r.sync ?? false])).toEqual([
      ["next", true, false],
      ["boom", false, false],
      ["url", true, true],
      ["explode", false, true],
    ]);
    expect(recs[1].error).toBe("kaboom");
    expect(recs[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it("counts seq per (port, method, argsKey)", async () => {
    const { proxy, recs } = record(new FakePort());
    await proxy.next("a");
    await proxy.next("a");
    await proxy.next("b");
    expect(recs.map((r) => r.seq)).toEqual([0, 1, 0]);
  });
});

describe("recording after a restart", () => {
  it("continues each key's seq after the initial records", async () => {
    const first = record(new FakePort());
    await first.proxy.next("a");
    await first.proxy.next("a");
    await first.proxy.next("b");
    const recs: CallRecord[] = [];
    const second = recording(new FakePort(), "fake", (r) => recs.push(r), fixedClock, first.recs);
    await second.next("a");
    await second.next("b");
    await second.next("c");
    expect(recs.map((r) => r.seq)).toEqual([2, 1, 0]);
  });

  it("ignores initial records of another port", async () => {
    const first = record(new FakePort());
    await first.proxy.next("a");
    const recs: CallRecord[] = [];
    await recording(new FakePort(), "other", (r) => recs.push(r), fixedClock, first.recs).next("a");
    expect(recs[0].seq).toBe(0);
  });
});

describe("replaying", () => {
  it("follows time when two processes shared seq numbers", async () => {
    const rec = (seq: number, at: string, result: string): CallRecord => ({ port: "p", method: "m", argsKey: "[]", seq, at, ok: true, result, durationMs: 0 });
    const records = [
      rec(0, "2026-01-01T01:00:00Z", "p1-a"),
      rec(1, "2026-01-01T01:40:00Z", "p1-b"),
      rec(0, "2026-01-01T03:20:00Z", "p2-a"),
      rec(2, "2026-01-01T02:00:00Z", "p1-c"),
      rec(1, "2026-01-01T03:30:00Z", "p2-b"),
      rec(2, "2026-01-01T03:40:00Z", "p2-c"),
    ];
    const replay = replaying<{ m(): Promise<string> }>("p", records);
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) seen.push(await replay.m());
    expect(seen).toEqual(["p1-a", "p1-b", "p1-c", "p2-a", "p2-b", "p2-c"]);
  });

  it("skips every record before `from`, counting it as consumed", async () => {
    const rec = (at: string, result: string): CallRecord => ({ port: "p", method: "m", argsKey: "[]", seq: 0, at, ok: true, result, durationMs: 0 });
    const records = [rec("2026-01-01T01:00:00Z", "a"), rec("2026-01-01T02:00:00Z", "b"), rec("2026-01-01T03:00:00Z", "c")];
    const replay = replaying<{ m(): Promise<string> }>("p", records, { from: new Date("2026-01-01T02:00:00Z") });
    expect(await replay.m()).toBe("b");
    expect(await replay.m()).toBe("c");
    expect(() => replay.m()).toThrow(ReplayMiss);
    expect(() => replaying<{ m(): Promise<string> }>("p", records, { from: new Date("2026-01-02T00:00:00Z") }).m()).toThrow(ReplayMiss);
  });

  it("breaks a tie in time by seq", async () => {
    const rec = (seq: number, result: string): CallRecord => ({ port: "p", method: "m", argsKey: "[]", seq, at: "2026-01-01T01:00:00Z", ok: true, result, durationMs: 0 });
    const replay = replaying<{ m(): Promise<string> }>("p", [rec(1, "b"), rec(0, "a")]);
    expect([await replay.m(), await replay.m()]).toEqual(["a", "b"]);
  });

  it("returns identical calls in order, and sync records synchronously", async () => {
    const { proxy, recs } = record(new FakePort());
    await proxy.next("a");
    await proxy.next("a");
    proxy.url(3);
    const replay = replaying<FakePort>("fake", [...recs].reverse());
    expect(await replay.next("a")).toEqual({ n: 1, arg: "a" });
    expect(await replay.next("a")).toEqual({ n: 2, arg: "a" });
    expect(replay.url(3)).toBe("https://dash/3");
  });

  it("throws ReplayMiss for an unrecorded call or an exhausted sequence", async () => {
    const { proxy, recs } = record(new FakePort());
    await proxy.next("a");
    const replay = replaying<FakePort>("fake", recs);
    await replay.next("a");
    expect(() => replay.next("a")).toThrow(ReplayMiss);
    try {
      replay.next("zzz");
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ReplayMiss);
      expect((e as ReplayMiss).port).toBe("fake");
      expect((e as ReplayMiss).method).toBe("next");
      expect((e as ReplayMiss).argsKey).toBe(argsKey(["zzz"]));
    }
    expect(() => replaying<FakePort>("other", recs).next("a")).toThrow(ReplayMiss);
  });

  it("throws ReplayExhausted only once its clock is past the method's last record", () => {
    const rec = (at: string): CallRecord => ({ port: "p", method: "m", argsKey: "[]", seq: 0, at, ok: true, result: 1, durationMs: 0, sync: true });
    const records = [rec("2026-01-01T01:00:00Z")];
    let now = new Date("2026-01-01T01:00:00Z");
    const replay = replaying<{ m(): number; other(): number }>("p", records, { now: () => now });
    expect(replay.m()).toBe(1);
    expect(() => replay.m()).toThrow(ReplayMiss);
    expect(() => replay.m()).not.toThrow(ReplayExhausted);
    now = new Date("2026-01-01T01:00:01Z");
    expect(() => replay.m()).toThrow(ReplayExhausted);
    expect(() => replay.other()).toThrow(ReplayMiss);
    expect(() => replay.other()).not.toThrow(ReplayExhausted);
  });

  it("replays errors as rejections, or sync throws for sync records", async () => {
    const { proxy, recs } = record(new FakePort());
    await proxy.boom().catch(() => undefined);
    expect(() => proxy.explode()).toThrow();
    const replay = replaying<FakePort>("fake", recs);
    await expect(replay.boom()).rejects.toThrow("kaboom");
    expect(() => replay.explode()).toThrow("sync kaboom");
  });

  it("waits durationMs / speed through opts.delay", async () => {
    const waits: number[] = [];
    const recs: CallRecord[] = [
      { port: "p", method: "m", argsKey: "[]", seq: 0, at: "x", ok: true, result: 1, durationMs: 1000 },
    ];
    const replay = replaying<{ m(): Promise<number> }>("p", recs, {
      delay: async (ms) => void waits.push(ms),
      speed: 4,
    });
    expect(await replay.m()).toBe(1);
    expect(waits).toEqual([250]);
    const slow = replaying<{ m(): Promise<number> }>("p", recs, { delay: async (ms) => void waits.push(ms) });
    await slow.m();
    expect(waits).toEqual([250, 1000]);
  });

  it("is not thenable and ignores symbol properties", () => {
    const replay = replaying<Record<string, unknown>>("p", []);
    expect(replay.then).toBeUndefined();
    expect((replay as unknown as Record<symbol, unknown>)[Symbol.iterator]).toBeUndefined();
  });
});

describe("keyOf", () => {
  type Task = { caseId: string; round: number; prompt: string };
  type Coder = { run(task: Task): Promise<string> };
  const keyOf = { run: ([t]: unknown[]) => [{ caseId: (t as Task).caseId, round: (t as Task).round }] };
  const coder: Coder = { run: async (t) => `done ${t.caseId}` };

  async function recorded(): Promise<CallRecord[]> {
    const recs: CallRecord[] = [];
    await recording(coder, "coder", (r) => recs.push(r), fixedClock, [], keyOf).run({ caseId: "c1", round: 1, prompt: "first prompt" });
    return recs;
  }

  it("replays a call whose data differs but whose key is the same", async () => {
    const recs = await recorded();
    const replay = replaying<Coder>("coder", recs, { keyOf });
    expect(await replay.run({ caseId: "c1", round: 1, prompt: "another prompt" })).toBe("done c1");
  });

  it("misses on a different round", async () => {
    const replay = replaying<Coder>("coder", await recorded(), { keyOf });
    expect(() => replay.run({ caseId: "c1", round: 2, prompt: "first prompt" })).toThrow(ReplayMiss);
  });

  it("records the full args, truncated to 20000 characters", async () => {
    const recs = await recorded();
    expect(JSON.parse(recs[0].args as string)).toEqual([{ caseId: "c1", round: 1, prompt: "first prompt" }]);
    const big: CallRecord[] = [];
    await recording(coder, "coder", (r) => big.push(r), fixedClock).run({ caseId: "c", round: 1, prompt: "x".repeat(30_000) });
    expect((big[0].args as string).length).toBe(20_000);
  });

  it("keys the raw args for methods without a key function", async () => {
    const recs: CallRecord[] = [];
    await recording(new FakePort(), "fake", (r) => recs.push(r), fixedClock, [], keyOf).next("a");
    expect(recs[0].argsKey).toBe(argsKey(["a"]));
  });
});

describe("argsKey", () => {
  it("sorts object keys and is stable", () => {
    expect(argsKey([{ b: 1, a: { d: 1, c: 2 } }])).toBe(argsKey([{ a: { c: 2, d: 1 }, b: 1 }]));
    expect(argsKey([{ a: 1 }])).not.toBe(argsKey([{ a: 2 }]));
  });

  it("serialises odd values deterministically", () => {
    const key = argsKey([undefined, new Date(0), 5n, () => 1, null, [undefined]]);
    expect(key).toBe('[null,"1970-01-01T00:00:00.000Z","5","<function>",null,[null]]');
  });

  it("normalises temp paths across separator styles", () => {
    const tmp = os.tmpdir();
    const win = path.join(tmp, "abc", "f.json");
    const posix = tmp.replace(/\\/g, "/") + "/abc/f.json";
    expect(argsKey([win])).toBe(argsKey([posix]));
    expect(argsKey([win])).toBe('["<tmp>/abc/f.json"]');
    expect(argsKey([`--file ${win} --x`])).toBe('["--file <tmp>/abc/f.json --x"]');
  });

  it("normalises runs/ and .retcon/ directories, keeping the tail", () => {
    expect(argsKey(["/home/u/proj/runs/2026-01-01/a.json"])).toBe('["<runs>/2026-01-01/a.json"]');
    expect(argsKey(["C:\\Users\\x\\proj\\.retcon\\state\\b.json"])).toBe('["<retcon>/state/b.json"]');
    expect(argsKey(["relative/runs/x"])).toBe('["relative/runs/x"]');
  });

  it("handles a 50,000-character adversarial string quickly", () => {
    const started = Date.now();
    const nasty = `${"/\\".repeat(25_000)}x`;
    argsKey([nasty, "/runs/".repeat(8000), "=/a".repeat(16_000)]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("stays fast on 200,000-character adversarial strings", () => {
    const started = Date.now();
    argsKey([`${"/\\".repeat(100_000)}x`, "/runs/".repeat(33_000), "=/a".repeat(66_000), " C:/a".repeat(40_000)]);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("replaces strings over 4000 chars with a sha256 prefix", () => {
    const long = "x".repeat(4001);
    expect(argsKey([long])).toMatch(/^\["sha256:[0-9a-f]{16}"\]$/);
    expect(argsKey(["x".repeat(4000)])).toBe(`["${"x".repeat(4000)}"]`);
  });
});

describe("jsonl persistence", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("round-trips records through jsonlSink and loadRecords", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "retcon-rec-"));
    dirs.push(dir);
    const file = path.join(dir, "nested", "calls.jsonl");
    const proxy = recording(new FakePort(), "fake", jsonlSink(file), fixedClock);
    await proxy.next("a");
    await proxy.next("a");
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    const replay = replaying<FakePort>("fake", loadRecords(file));
    expect(await replay.next("a")).toEqual({ n: 1, arg: "a" });
    expect(await replay.next("a")).toEqual({ n: 2, arg: "a" });
  });

  it("keeps numbering when a second process re-opens the same file, even after a torn last line", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "retcon-rec-"));
    dirs.push(dir);
    const file = path.join(dir, "calls.jsonl");
    expect(existingRecords(file)).toEqual([]);
    await recording(new FakePort(), "fake", jsonlSink(file), fixedClock).next("a");
    appendFileSync(file, '{"port":"fake","meth');
    const again = recording(new FakePort(), "fake", jsonlSink(file), fixedClock, existingRecords(file));
    await again.next("a");
    expect(loadRecords(file).map((r) => r.seq)).toEqual([0, 1]);
  });

  it("ends a complete last line that lacks its newline before appending", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "retcon-rec-"));
    dirs.push(dir);
    const file = path.join(dir, "calls.jsonl");
    writeFileSync(file, JSON.stringify({ port: "fake", method: "next", argsKey: '["a"]', seq: 0, at: "2026-01-01T00:00:00Z", ok: true, durationMs: 0 }));
    await recording(new FakePort(), "fake", jsonlSink(file), fixedClock, existingRecords(file)).next("a");
    expect(loadRecords(file).map((r) => r.seq)).toEqual([0, 1]);
  });
});
