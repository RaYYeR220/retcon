import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Outcome } from "./case-workflow.ts";

export type NightStatus = {
  night: string;
  byAction: Record<string, number>;
  cases: number;
  openDeliveries: number;
  budget: { spentUsd: number; capUsd: number } | null;
};

function readJsonLines<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as T);
}

function readBudget(file: string): NightStatus["budget"] {
  if (!existsSync(file)) return null;
  const { spentUsd, capUsd } = JSON.parse(readFileSync(file, "utf8")) as { spentUsd: number; capUsd: number };
  return { spentUsd, capUsd };
}

/** What a night looks like on disk: cases by final action, deliveries still open, and the budget. */
export function nightStatus(runsDir: string, night: string, openDeliveries: number): NightStatus {
  const dir = path.join(runsDir, night);
  const outcomes = readJsonLines<Outcome>(path.join(dir, "outcomes.jsonl"));
  const byAction: Record<string, number> = {};
  for (const o of outcomes) byAction[o.finalAction] = (byAction[o.finalAction] ?? 0) + 1;
  return { night, byAction, cases: outcomes.length, openDeliveries, budget: readBudget(path.join(dir, "budget.json")) };
}

export function formatStatus(s: NightStatus): string {
  const actions = Object.entries(s.byAction).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  const budget = s.budget ? `$${s.budget.spentUsd.toFixed(2)} of $${s.budget.capUsd.toFixed(2)}` : "no spend recorded";
  return [`Night ${s.night}`, `  cases settled: ${s.cases} (${actions})`, `  open deliveries: ${s.openDeliveries}`, `  budget: ${budget}`].join("\n");
}
