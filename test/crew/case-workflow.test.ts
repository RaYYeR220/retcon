import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SqliteWorkflowRunStore } from "@future-agi/omega-core";
import { describe, expect, it } from "vitest";
import { caseWorkflow, runCase } from "../../src/crew/case-workflow.ts";
import type { CrewDeps } from "../../src/crew/case-workflow.ts";
import type { Finding } from "../../src/crew/investigator.ts";
import { SeenStore } from "../../src/crew/seen.ts";
import { NightBudget } from "../../src/durability/budget.ts";
import { EffectsLedger } from "../../src/durability/effects.ts";
import type { DriftCase } from "../../src/domain/types.ts";
import type { CoderPort } from "../../src/ports/coder.ts";
import type { Pr } from "../../src/ports/githost.ts";
import { fakeClock, testLog, tmpDir } from "./fakes.ts";

const ref = { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "cart" };
const drift = (id: string): DriftCase => ({ caseId: id, ref, changes: [], kind: "drift", gitSha: "g1", firstSeen: "t", lastSeen: "t" });
const finding = (verdict: Finding["verdict"]): Finding => ({ verdict, intent: "bump memory", rationale: "because", evidenceRefs: ["ev1"], by: "agent" });

function setup(verdict: Finding["verdict"], gates: ("OK" | "ERROR")[]) {
  const dir = tmpDir("retcon-case-");
  const counts = { coder: 0, merge: 0, close: 0, open: 0, patch: 0, investigate: 0, refutations: [] as string[] };
  let pr: Pr | null = null;
  const heads: string[] = [];
  const coder: CoderPort = {
    async run(task) {
      counts.coder++;
      counts.refutations.push(task.prompt);
      return { ok: true, classification: "success", summary: "done", sessionId: null, usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 }, costUsd: 0.1, resultFile: "r", durationMs: 1 };
    },
  };
  const githost = {
    worktree: async () => dir,
    commitAndPush: async () => {
      heads.push(`head${heads.length + 1}`);
      return heads.at(-1) as string;
    },
    findPr: async () => pr,
    openPr: async (branch: string) => {
      counts.open++;
      pr = { number: 7, url: "https://github.com/a/b/pull/7", headSha: "head1", state: "OPEN", branch, mergeSha: null };
      return pr;
    },
    mergePr: async () => {
      counts.merge++;
      return "mergesha";
    },
    closePr: async () => {
      counts.close++;
    },
    prChecks: async () => [{ name: "sonar", state: "SUCCESS" }, { name: "validate", state: "SUCCESS" }],
    renderDesired: async () => [{ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "cart", namespace: "boutique" }, spec: {} }],
  };
  const sonar = {
    prAnalysis: async () => ({ commitSha: heads.at(-1) as string, analysisDate: "d", gate: gates[heads.length - 1] ?? "OK" }),
    prGate: async () => ({ status: "ERROR", conditions: [] }),
    prIssues: async () => [{ key: "1", rule: "kubernetes:S6596", severity: "MAJOR", message: "tag", component: "p:f.yaml", line: 3 }],
    branchGate: async () => ({ status: "OK", conditions: [] }),
    rule: async (key: string) => ({ key, name: key, severity: "MAJOR", type: "CODE_SMELL", why: "" }),
    dashboardUrl: (n: number) => `https://sonarcloud.io/d?pullRequest=${n}`,
  };
  const cluster = {
    get: async () => ({ spec: {} }),
    patch: async () => {
      counts.patch++;
    },
    apply: async () => undefined,
    pods: async () => [],
    rollouts: async () => [],
    usage: async () => [],
    argoRefresh: async () => undefined,
    argoSync: async () => undefined,
    argoStatus: async () => ({ revision: "mergesha", sync: "Synced", health: "Healthy" }),
  };
  const deps = {
    cluster,
    githost,
    sonar,
    coder,
    clock: fakeClock(),
    log: testLog(dir),
    ledger: new EffectsLedger(join(dir, "effects.jsonl")),
    budget: new NightBudget(join(dir, "budget.json"), 8),
    seen: new SeenStore(join(dir, "seen.json")),
    investigateFn: async () => {
      counts.investigate++;
      return finding(verdict);
    },
    hpaTargets: [],
    fleetPath: "apps/boutique",
    argo: { namespace: "argocd", app: "boutique" },
    gate: { timeoutMs: 60_000, pollMs: 1000 },
    verify: { settleMs: 1, syncTimeoutMs: 1000, pollMs: 1 },
    outcomesFile: join(dir, "outcomes.jsonl"),
  } as unknown as CrewDeps;
  return { deps, counts, dir };
}

async function run(deps: CrewDeps, c: DriftCase, dir: string) {
  process.env.OMEGA_TOOL_JOURNAL_DIR = join(dir, "journal");
  const store = await SqliteWorkflowRunStore.open(join(dir, "runs.sqlite"));
  try {
    return await runCase(c, deps, store);
  } finally {
    store.close();
  }
}

describe("case workflow", () => {
  it("merges after gate_1 fails and gate_2 passes, passing the rule key to round 2", async () => {
    const { deps, counts, dir } = setup("KEEP", ["ERROR", "OK"]);
    const outcome = await run(deps, drift("c1"), dir);
    expect(outcome.finalAction).toBe("merged");
    expect(outcome.rounds).toHaveLength(2);
    expect(counts.refutations[1]).toContain("kubernetes:S6596");
    expect(counts.open).toBe(1);
    expect(counts.merge).toBe(1);
    expect(outcome.mergeSha).toBe("mergesha");
    expect(readFileSync(join(dir, "outcomes.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("reverts without calling the coder", async () => {
    const { deps, counts, dir } = setup("REVERT", []);
    const outcome = await run(deps, drift("c2"), dir);
    expect(outcome.finalAction).toBe("reverted");
    expect(counts.coder).toBe(0);
    expect(counts.patch).toBe(0);
  });

  it("escalates after three failed gates and closes the PR once", async () => {
    const { deps, counts, dir } = setup("KEEP", ["ERROR", "ERROR", "ERROR"]);
    const outcome = await run(deps, drift("c3"), dir);
    expect(outcome.finalAction).toBe("escalated");
    expect(outcome.rounds).toHaveLength(3);
    expect(counts.close).toBe(1);
    expect(counts.merge).toBe(0);
  });

  it("records exactly once when only one branch ran", async () => {
    const { deps, dir } = setup("IGNORE", []);
    const outcome = await run(deps, drift("c4"), dir);
    expect(outcome.finalAction).toBe("ignored");
    const lines = readFileSync(join(dir, "outcomes.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(deps.ledger.all().filter((r) => r.key === "outcome:c4")).toHaveLength(1);
  });

  it("escalates with the budget reason when the night budget is spent", async () => {
    const { deps, counts, dir } = setup("KEEP", []);
    deps.budget.spend(8, "all");
    const outcome = await run(deps, drift("c5"), dir);
    expect(outcome.finalAction).toBe("escalated");
    expect(counts.coder).toBe(0);
  });

  it("builds a workflow with one record node", () => {
    const { deps } = setup("KEEP", []);
    const { workflow, tools } = caseWorkflow(drift("c6"), deps);
    expect(workflow.workflow.nodes.filter((n) => n.id === "record")).toHaveLength(1);
    expect(tools.length).toBeGreaterThan(10);
  });
});
