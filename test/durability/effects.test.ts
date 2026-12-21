import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EffectsLedger } from "../../src/durability/effects.ts";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "retcon-fx-"));
  file = path.join(dir, "sub", "effects.jsonl");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("EffectsLedger", () => {
  it("runs fn exactly once across two instances on the same file", async () => {
    const a = new EffectsLedger(file);
    const b = new EffectsLedger(file);
    let runs = 0;
    const fn = async () => ({ pr: ++runs });
    const first = await a.once("pr:1", "open-pr", fn);
    const second = await b.once("pr:1", "open-pr", fn);
    expect(runs).toBe(1);
    expect(first).toEqual({ value: { pr: 1 }, replayed: false, via: "ran" });
    expect(second).toEqual({ value: { pr: 1 }, replayed: true, via: "ledger" });
    expect(b.has("pr:1")).toBe(true);
  });

  it("uses find without running fn and records via=found", async () => {
    const a = new EffectsLedger(file);
    let ran = false;
    const out = await a.once("k", "kind", async () => { ran = true; return 1; }, async () => 42);
    expect(ran).toBe(false);
    expect(out).toEqual({ value: 42, replayed: true, via: "found" });
    expect(a.get("k")).toMatchObject({ key: "k", kind: "kind", value: 42, via: "found" });
    const again = await new EffectsLedger(file).once("k", "kind", async () => 0);
    expect(again).toEqual({ value: 42, replayed: true, via: "ledger" });
  });

  it("falls through to fn when find returns null", async () => {
    const a = new EffectsLedger(file);
    const out = await a.once("k", "kind", async () => "v", async () => null);
    expect(out).toEqual({ value: "v", replayed: false, via: "ran" });
    expect(a.all().map((r) => r.key)).toEqual(["k"]);
  });

  it("does not record when fn throws, and starts empty without a file", async () => {
    const a = new EffectsLedger(file);
    expect(a.all()).toEqual([]);
    await expect(a.once("k", "kind", async () => { throw new Error("no"); })).rejects.toThrow("no");
    expect(a.has("k")).toBe(false);
    expect(a.get("k")).toBeUndefined();
  });

  it("skips a torn trailing line left by a crash", async () => {
    const a = new EffectsLedger(file);
    await a.once("one", "k", async () => 1);
    appendFileSync(file, '{"key":"two","ki');
    const b = new EffectsLedger(file);
    expect(b.all().map((r) => r.key)).toEqual(["one"]);
  });
});
