import { join } from "node:path";
import { SqliteWorkflowRunStore } from "@future-agi/omega-core";
import { HealthLog } from "../../src/crew/health.ts";
import { CaseMailbox } from "../../src/crew/mailbox.ts";
import type { NightDeps } from "../../src/crew/night.ts";
import type { Finding } from "../../src/crew/investigator.ts";
import { SeenStore } from "../../src/crew/seen.ts";
import type { DriftCase } from "../../src/domain/types.ts";
import { NightBudget } from "../../src/durability/budget.ts";
import { EffectsLedger } from "../../src/durability/effects.ts";
import { RunLog } from "../../src/durability/runlog.ts";
import type { ClockPort } from "../../src/ports/clock.ts";
import type { CoderPort } from "../../src/ports/coder.ts";
import type { Pr } from "../../src/ports/githost.ts";
import { allDesired, allLive } from "../domain/helpers.ts";

export const SHA = "0123456789abcdef0123456789abcdef01234567";

export const okCoder: CoderPort = {
  async run() {
    return { ok: true, classification: "success", summary: "done", sessionId: null, usage: { inputTokens: 1, outputTokens: 2, cachedTokens: 0 }, costUsd: 0.1, resultFile: "r", durationMs: 1 };
  },
};

export type RigOptions = {
  dir: string;
  night: string;
  clock: ClockPort;
  coder?: CoderPort;
  investigateFn: (c: DriftCase) => Promise<Finding>;
  /** Live objects the cluster reports; defaults to the fixture cluster, which has six drifting resources. */
  live?: () => Record<string, any>[];
};

/** Fake ports that agree with each other, wired to durability files in `dir`. */
export async function makeRig(o: RigOptions): Promise<NightDeps> {
  const { dir, clock } = o;
  let pr: Pr | null = null;
  let head = 0;
  const githost = {
    syncFleet: async () => SHA,
    // At the watched sha the fixture fleet; at a merge commit, the fleet plus the `cart` deployment a case fixes.
    renderDesired: async (sha: string) => [...(allDesired() as Record<string, any>[]), ...(sha === SHA ? [] : [{ apiVersion: "apps/v1", kind: "Deployment", metadata: { name: "cart", namespace: "boutique" }, spec: {} }])],
    worktree: async () => dir,
    commitAndPush: async () => `head${++head}`,
    findPr: async () => pr,
    openPr: async (branch: string) => {
      pr = { number: 7, url: "https://github.com/a/b/pull/7", headSha: `head${head}`, state: "OPEN", branch, mergeSha: null };
      return pr;
    },
    mergePr: async () => "mergesha",
    closePr: async () => undefined,
    prChecks: async () => [{ name: "sonar", state: "SUCCESS" }, { name: "validate", state: "SUCCESS" }],
    createIssue: async () => "https://github.com/a/b/issues/1",
  };
  const sonar = {
    prAnalysis: async () => ({ commitSha: `head${head}`, analysisDate: "d", gate: "OK" }),
    prGate: async () => ({ status: "OK", conditions: [] }),
    prIssues: async () => [],
    branchGate: async () => ({ status: "OK", conditions: [] }),
    rule: async (key: string) => ({ key, name: key, severity: "MAJOR", type: "CODE_SMELL", why: "" }),
    dashboardUrl: (n: number) => `https://sonarcloud.io/d?pullRequest=${n}`,
  };
  const cluster = {
    listLive: async () => (o.live ? o.live() : allLive()),
    get: async () => ({ spec: {} }),
    events: async () => [],
    pods: async () => [],
    rollouts: async () => [],
    usage: async () => [],
    patch: async () => undefined,
    apply: async () => undefined,
    hpaTargets: async () => [],
    argoStatus: async () => ({ revision: "mergesha", sync: "Synced", health: "Healthy" }),
    argoRefresh: async () => undefined,
    argoSync: async () => undefined,
  };
  return {
    cluster,
    githost,
    sonar,
    coder: o.coder ?? okCoder,
    clock,
    log: new RunLog(dir, o.night, clock),
    ledger: new EffectsLedger(join(dir, "effects.jsonl")),
    budget: new NightBudget(join(dir, "budget.json"), 8, clock),
    seen: new SeenStore(join(dir, "seen.json")),
    health: new HealthLog(join(dir, "health.jsonl"), () => clock.now()),
    investigateFn: o.investigateFn,
    hpaTargets: [],
    fleetPath: "apps/boutique",
    argo: { namespace: "argocd", app: "boutique" },
    gate: { timeoutMs: 60_000, pollMs: 1000 },
    verify: { settleMs: 1, syncTimeoutMs: 1000, pollMs: 1 },
    outcomesFile: join(dir, "outcomes.jsonl"),
    mailbox: new CaseMailbox(join(dir, "mailbox.json"), () => clock.now()),
    store: await SqliteWorkflowRunStore.open(join(dir, "runs.sqlite")),
    runsDir: dir,
    namespaces: ["boutique"],
  } as unknown as NightDeps;
}

export const ref = { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "cart" };
export const driftCase = (id: string): DriftCase => ({ caseId: id, ref, changes: [], kind: "drift", gitSha: "g1", firstSeen: "t", lastSeen: "t" });
export const finding = (verdict: Finding["verdict"]): Finding => ({ verdict, intent: "bump memory", rationale: "because", evidenceRefs: ["ev1"], by: "agent" });
