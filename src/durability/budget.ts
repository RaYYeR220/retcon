import { createSpendBudgetLedger } from "@future-agi/omega-core";
import type { OmegaModelPrice, OmegaSpendLedgerEvent } from "@future-agi/omega-core";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export type BudgetItem = { at: string; what: string; usd: number };
type BudgetState = { capUsd: number; spentUsd: number; items: BudgetItem[] };

const SYSTEM_CLOCK = { now: () => new Date() };

/** Per-night USD cap persisted to disk so that a crash cannot reset what was already spent. */
export class NightBudget {
  private readonly file: string;
  private readonly capUsd: number;
  private readonly clock: { now(): Date };

  constructor(file: string, capUsd: number, clock: { now(): Date } = SYSTEM_CLOCK) {
    this.file = file;
    this.capUsd = capUsd;
    this.clock = clock;
  }

  spend(usd: number, what: string): void {
    if (!Number.isFinite(usd) || usd < 0) throw new RangeError(`spend must be a non-negative finite number, got ${usd}`);
    const state = this.load();
    state.spentUsd += usd;
    state.items.push({ at: this.clock.now().toISOString(), what, usd });
    this.save(state);
  }

  spent(): number {
    return this.load().spentUsd;
  }

  remaining(): number {
    return Math.max(0, this.capUsd - this.spent());
  }

  canSpend(estimateUsd: number): boolean {
    return estimateUsd <= this.remaining();
  }

  items(): BudgetItem[] {
    return this.load().items;
  }

  private load(): BudgetState {
    if (!existsSync(this.file)) return { capUsd: this.capUsd, spentUsd: 0, items: [] };
    const saved = JSON.parse(readFileSync(this.file, "utf8")) as BudgetState;
    return { capUsd: this.capUsd, spentUsd: saved.spentUsd, items: saved.items };
  }

  private save(state: BudgetState): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.file);
  }
}

/** An Omega hard-spend ledger capped at what is left of the night, feeding every settled call back into it. */
export function omegaLedgerFor(budget: NightBudget, priceTable: Record<string, OmegaModelPrice>) {
  const ledger = createSpendBudgetLedger({
    id: "night",
    policy: { maxRunUsd: budget.remaining(), priceTable, mode: "block" },
  });
  ledger.subscribe((event: OmegaSpendLedgerEvent) => {
    if (event.kind !== "settled") return;
    const usd = event.settlement.chargedSpend.usd;
    if (usd > 0) budget.spend(usd, event.settlement.reservation.providerId);
  });
  return ledger;
}
