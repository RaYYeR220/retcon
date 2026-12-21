import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NightBudget, omegaLedgerFor } from "../../src/durability/budget.ts";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "retcon-budget-"));
  file = path.join(dir, "state", "budget.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("NightBudget", () => {
  it("starts empty and tracks spend against the cap", () => {
    const b = new NightBudget(file, 10);
    expect(b.spent()).toBe(0);
    expect(b.remaining()).toBe(10);
    b.spend(2.5, "detective");
    expect(b.spent()).toBe(2.5);
    expect(b.remaining()).toBe(7.5);
  });

  it("persists across instances, so a crash does not reset it", () => {
    new NightBudget(file, 10).spend(4, "a");
    const b = new NightBudget(file, 10);
    expect(b.spent()).toBe(4);
    b.spend(1, "b");
    expect(new NightBudget(file, 10).spent()).toBe(5);
  });

  it("canSpend is false past the cap and remaining never goes negative", () => {
    const b = new NightBudget(file, 3);
    expect(b.canSpend(3)).toBe(true);
    expect(b.canSpend(3.01)).toBe(false);
    b.spend(2, "a");
    expect(b.canSpend(1)).toBe(true);
    expect(b.canSpend(1.5)).toBe(false);
    b.spend(5, "overshoot");
    expect(b.remaining()).toBe(0);
    expect(b.canSpend(0.01)).toBe(false);
  });

  it("rejects negative or non-finite spend", () => {
    const b = new NightBudget(file, 3);
    expect(() => b.spend(-1, "x")).toThrow(RangeError);
    expect(() => b.spend(Number.NaN, "x")).toThrow(RangeError);
    expect(b.spent()).toBe(0);
  });

  it("keeps an item trail and takes the cap from the constructor", () => {
    const now = new Date(2026, 0, 1);
    new NightBudget(file, 10, { now: () => now }).spend(1, "first");
    const b = new NightBudget(file, 20);
    expect(b.remaining()).toBe(19);
    expect(b.items()).toEqual([{ at: now.toISOString(), what: "first", usd: 1 }]);
  });
});

describe("omegaLedgerFor", () => {
  const prices = { m: { inputPerMillionUsd: 10, outputPerMillionUsd: 20 } };
  const provider = {
    id: "m",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 100 },
  } as never;

  it("adds every settled call's USD to the night budget", async () => {
    const budget = new NightBudget(file, 1);
    const ledger = omegaLedgerFor(budget, prices);
    expect(ledger.id).toBe("night");
    expect(ledger.policy.maxRunUsd).toBe(1);
    const reservation = await ledger.reserve(provider, { messages: [] } as never);
    await ledger.settle(reservation, "completed", { inputTokens: 100, outputTokens: 50, totalTokens: 150 });
    expect(budget.spent()).toBeCloseTo(0.002, 9);
    expect(budget.remaining()).toBeCloseTo(0.998, 9);
  });

  it("ignores calls that cost nothing", async () => {
    const budget = new NightBudget(file, 1);
    const ledger = omegaLedgerFor(budget, prices);
    const reservation = await ledger.reserve(provider, { messages: [] } as never);
    await ledger.settle(reservation, "not_dispatched");
    expect(budget.spent()).toBe(0);
    expect(budget.items()).toEqual([]);
  });
});
