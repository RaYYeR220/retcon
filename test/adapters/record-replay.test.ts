import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { argsKey, jsonlSink, loadRecords, recording } from "../../src/adapters/record.ts";
import type { CallRecord } from "../../src/adapters/record.ts";
import { ReplayMiss, replaying } from "../../src/adapters/replay.ts";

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

describe("replaying", () => {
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
});
