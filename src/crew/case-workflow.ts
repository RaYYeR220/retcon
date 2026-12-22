import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createOmega, createWorkflowCheckpointer, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge } from "@future-agi/omega-core";
import type { JsonObject, JsonValue, ToolDefinition, TraceSink } from "@future-agi/omega-core";
import type { DriftCase, ResourceRef, Verdict } from "../domain/types.ts";
import type { EffectsLedger } from "../durability/effects.ts";
import type { NightBudget } from "../durability/budget.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { ClockPort } from "../ports/clock.ts";
import type { ClusterPort } from "../ports/cluster.ts";
import type { CoderPort } from "../ports/coder.ts";
import type { GitHostPort, Pr } from "../ports/githost.ts";
import type { SonarPort } from "../ports/sonar.ts";
import { abandon, awaitGate, mergeWhenGreen, refutationFor } from "./gatekeeper.ts";
import type { GateResult } from "./gatekeeper.ts";
import type { Finding } from "./investigator.ts";
import { revert, verify } from "./reconciler.ts";
import type { VerifyResult } from "./reconciler.ts";
import type { SeenStore } from "./seen.ts";
import { codify } from "./surgeon.ts";
import type { CodifyResult } from "./surgeon.ts";

export type CrewDeps = {
  cluster: ClusterPort;
  githost: GitHostPort;
  sonar: SonarPort;
  coder: CoderPort;
  clock: ClockPort;
  log: RunLog;
  ledger: EffectsLedger;
  budget: NightBudget;
  seen: SeenStore;
  investigateFn: (c: DriftCase) => Promise<Finding>;
  hpaTargets: ResourceRef[];
  fleetPath: string;
  argo: { namespace: string; app: string };
  gate: { timeoutMs: number; pollMs: number };
  verify: { settleMs: number; syncTimeoutMs: number; pollMs: number };
  /** Where `record` appends the case outcome (`runs/<night>/outcomes.jsonl`). */
  outcomesFile: string;
  /** Optional Omega trace sink for the case workflows. */
  trace?: TraceSink;
};

export type Outcome = {
  caseId: string;
  ref: ResourceRef;
  verdict: Verdict;
  finalAction: "merged" | "reverted" | "ignored" | "escalated";
  by: "rule" | "agent";
  intent: string;
  rationale: string;
  evidenceRefs: string[];
  /** Field paths that drifted; absent in records written before this field existed. */
  changedPaths?: string[];
  pr: { number: number; url: string } | null;
  rounds: {
    round: number;
    headSha: string;
    gate: string;
    issues: { rule: string; line: number | null; message: string }[];
    coder: { ok: boolean; classification?: string; costUsd: number | null; inputTokens: number; outputTokens: number };
  }[];
  /** Why the case was handed to a person; set only when `finalAction` is "escalated". */
  escalation?: string;
  mergeSha: string | null;
  verify: VerifyResult | null;
  startedAt: string;
  finishedAt: string;
};

type Obj = Record<string, any>;
type Nodes = Record<string, { content?: any } | undefined>;
type Round = 1 | 2 | 3;

const ROUNDS: Round[] = [1, 2, 3];
const BUDGET_ESTIMATE_USD = 0.5;
const MS_PER_MINUTE = 60_000;
const NODES_ARG: JsonObject = { nodes: "{{nodes}}" };

const out = (nodes: Nodes, id: string): Obj | undefined => nodes[id]?.content ?? undefined;
const toJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value ?? null)) as JsonValue;

function makeTool(name: string, description: string, run: (nodes: Nodes) => Promise<unknown>): ToolDefinition {
  return tool({
    name,
    description,
    inputSchema: { type: "object", properties: { nodes: { type: "object" } }, additionalProperties: true },
    annotations: { idempotent: true },
    execute: async (input: JsonObject) => toJson(await run((input.nodes ?? {}) as Nodes)),
  } as any) as unknown as ToolDefinition;
}

function findingOf(nodes: Nodes): Finding {
  return out(nodes, "investigate") as unknown as Finding;
}

function prOf(nodes: Nodes, round: Round): { pr: Pr; headSha: string } {
  const done = out(nodes, `codify_${round}`) as unknown as CodifyResult;
  return { pr: done.pr as Pr, headSha: done.headSha as string };
}

function gateResult(nodes: Nodes, round: Round): GateResult {
  return out(nodes, `gate_${round}`) as unknown as GateResult;
}

function passingRound(nodes: Nodes): Round {
  const won = ROUNDS.filter((n) => out(nodes, `gate_${n}`)?.status === "PASS");
  const round = won.at(-1);
  if (round === undefined) throw new Error("no round passed the quality gate");
  return round;
}

function lastCodify(nodes: Nodes): { round: Round; result: Obj } | null {
  const rounds = ROUNDS.filter((n) => out(nodes, `codify_${n}`) !== undefined);
  const round = rounds.at(-1);
  return round === undefined ? null : { round, result: out(nodes, `codify_${round}`) as Obj };
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Why the last gate round ended the case: it never reported, or it failed (with the rule keys and checks that failed). */
function gateReason(nodes: Nodes, timeoutMs: number): string {
  const gates = ROUNDS.map((n) => out(nodes, `gate_${n}`)).filter((g): g is Obj => g !== undefined);
  if (gates.at(-1)?.status === "TIMEOUT") {
    return `the quality gate did not report within ${plural(Math.max(1, Math.round(timeoutMs / MS_PER_MINUTE)), "minute")}`;
  }
  const failures = gates.filter((g) => g.status === "FAIL");
  const keys = [...new Set(failures.flatMap((g) => [...((g.issues ?? []) as Obj[]).map((i) => String(i.rule)), ...((g.failedChecks ?? []) as string[])]))];
  return `the quality gate failed ${plural(failures.length, "time")}${keys.length > 0 ? ` (${keys.join(", ")})` : ""}`;
}

function escalateReason(nodes: Nodes): string {
  const abandoned = out(nodes, "abandon");
  if (abandoned) return String(abandoned.reason);
  const last = lastCodify(nodes);
  if (last?.result.status === "budget") return "night budget exhausted";
  if (last?.result.status === "coder-failed") return `the coding agent could not finish (${last.result.coder?.classification ?? "unknown"})`;
  if (last?.result.status === "no-change") return "the coding agent finished without changing anything";
  return "escalated";
}

function escalationOf(nodes: Nodes, action: Outcome["finalAction"]): { escalation?: string } {
  if (action !== "escalated") return {};
  const escalated = out(nodes, "escalate");
  return { escalation: escalated ? String(escalated.reason) : findingOf(nodes).rationale };
}

function roundsOf(nodes: Nodes): Outcome["rounds"] {
  const rounds: Outcome["rounds"] = [];
  for (const n of ROUNDS) {
    const done = out(nodes, `codify_${n}`);
    if (!done?.coder) continue;
    const gate = out(nodes, `gate_${n}`);
    const issues: Obj[] = gate?.issues ?? [];
    rounds.push({
      round: n,
      headSha: done.headSha ?? "",
      gate: gate?.gate ?? "NONE",
      issues: issues.map((i) => ({ rule: i.rule, line: i.line ?? null, message: i.message })),
      coder: { ok: done.coder.ok, classification: done.coder.classification, costUsd: done.coder.costUsd ?? null, inputTokens: done.coder.usage.inputTokens, outputTokens: done.coder.usage.outputTokens },
    });
  }
  return rounds;
}

function finalActionOf(nodes: Nodes): Outcome["finalAction"] {
  if (out(nodes, "verify_merge")) return "merged";
  if (out(nodes, "verify_revert")) return "reverted";
  const noted = out(nodes, "note");
  return noted && noted.verdict === "IGNORE" ? "ignored" : "escalated";
}

function buildOutcome(c: DriftCase, nodes: Nodes, finishedAt: string): Outcome {
  const finding = findingOf(nodes);
  const lastPr = lastCodify(nodes)?.result.pr as Pr | null | undefined;
  const finalAction = finalActionOf(nodes);
  return {
    caseId: c.caseId,
    ref: c.ref,
    verdict: finding.verdict,
    finalAction,
    by: finding.by,
    intent: finding.intent,
    rationale: finding.rationale,
    evidenceRefs: finding.evidenceRefs,
    changedPaths: c.changes.map((ch) => ch.path),
    ...escalationOf(nodes, finalAction),
    pr: lastPr ? { number: lastPr.number, url: lastPr.url } : null,
    rounds: roundsOf(nodes),
    mergeSha: (out(nodes, "merge")?.mergeSha as string | undefined) ?? null,
    verify: (out(nodes, "verify_merge") ?? out(nodes, "verify_revert") ?? null) as VerifyResult | null,
    startedAt: String((out(nodes, "investigate") as Obj).startedAt),
    finishedAt,
  };
}

function appendOutcome(file: string, outcome: Outcome): void {
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(outcome)}\n`);
}

function codifyTool(c: DriftCase, deps: CrewDeps, round: Round): ToolDefinition {
  return makeTool(`codify_${round}`, `Have the coding agent write the keeper into Git (round ${round}).`, async (nodes) => {
    const resumed = deps.ledger.has(`codify:${c.caseId}:r${round}`);
    if (!resumed && !deps.budget.canSpend(BUDGET_ESTIMATE_USD)) return { status: "budget", pr: null, headSha: null, coder: null, replayed: false };
    const refutation = round === 1 ? "" : refutationFor(prOf(nodes, (round - 1) as Round).pr, prOf(nodes, (round - 1) as Round).headSha, gateResult(nodes, (round - 1) as Round));
    const surgeon = { githost: deps.githost, coder: deps.coder, ledger: deps.ledger, log: deps.log, fleetPath: deps.fleetPath, baseSha: c.gitSha };
    const done = await codify(c, findingOf(nodes), round, refutation, surgeon);
    const cost = done.coder?.costUsd;
    if (!done.replayed && cost) deps.budget.spend(cost, `coder ${c.caseId} r${round}`);
    return done;
  });
}

function gateTool(deps: CrewDeps, round: Round): ToolDefinition {
  return makeTool(`gate_${round}`, `Wait for the SonarQube Cloud gate and required checks (round ${round}).`, async (nodes) => {
    const { pr, headSha } = prOf(nodes, round);
    return awaitGate(pr, headSha, { sonar: deps.sonar, githost: deps.githost, clock: deps.clock, log: deps.log }, deps.gate);
  });
}

function mergeTool(c: DriftCase, deps: CrewDeps): ToolDefinition {
  return makeTool("merge", "Merge the pull request whose head passed the gate.", async (nodes) => {
    const round = passingRound(nodes);
    const { pr, headSha } = prOf(nodes, round);
    const done = await mergeWhenGreen(c, pr, headSha, gateResult(nodes, round), { githost: deps.githost, ledger: deps.ledger, log: deps.log });
    return { ...done, round, headSha, pr };
  });
}

function verifyDeps(deps: CrewDeps) {
  return { cluster: deps.cluster, githost: deps.githost, clock: deps.clock, log: deps.log, argo: deps.argo, hpaTargets: deps.hpaTargets, ledger: deps.ledger };
}

function terminalTools(c: DriftCase, deps: CrewDeps): ToolDefinition[] {
  return [
    makeTool("abandon", "Close the pull request after three rounds without a passing gate.", async (nodes) => {
      const { pr } = prOf(nodes, 3);
      const reason = gateReason(nodes, deps.gate.timeoutMs);
      await abandon(c, pr, reason, { githost: deps.githost, ledger: deps.ledger, log: deps.log });
      return { reason };
    }),
    makeTool("verify_merge", "Check that the cluster converged to the merged commit.", async (nodes) => {
      const mergeSha = String(out(nodes, "merge")?.mergeSha);
      return verify(c, { kind: "merge", mergeSha }, verifyDeps(deps), deps.verify);
    }),
    makeTool("revert", "Patch the live resource back to Git.", async () => revert(c, { cluster: deps.cluster, githost: deps.githost, ledger: deps.ledger, log: deps.log, hpaTargets: deps.hpaTargets })),
    makeTool("verify_revert", "Check that the live resource matches Git again.", async () => verify(c, { kind: "revert" }, verifyDeps(deps), deps.verify)),
    makeTool("note", "Record a verdict that needs no action.", async (nodes) => {
      const finding = findingOf(nodes);
      return { verdict: finding.verdict, reason: finding.rationale };
    }),
    makeTool("escalate", "Hand the case to a human.", async (nodes) => ({ verdict: "ESCALATE", reason: escalateReason(nodes) })),
    makeTool("record", "Append the case outcome to outcomes.jsonl, once.", async (nodes) => {
      const done = await deps.ledger.once(`outcome:${c.caseId}`, "outcome", async () => {
        const outcome = buildOutcome(c, nodes, deps.clock.now().toISOString());
        appendOutcome(deps.outcomesFile, outcome);
        return outcome;
      });
      return done.value;
    }),
  ];
}

function caseTools(c: DriftCase, deps: CrewDeps): ToolDefinition[] {
  const investigate = makeTool("investigate", "Decide what to do with the drift case.", async () => {
    const startedAt = deps.clock.now().toISOString();
    return { ...(await deps.investigateFn(c)), startedAt };
  });
  const rounds = ROUNDS.flatMap((n) => [codifyTool(c, deps, n), gateTool(deps, n)]);
  return [investigate, ...rounds, mergeTool(c, deps), ...terminalTools(c, deps)];
}

const verdictIs = (...verdicts: Verdict[]) => ({ any: verdicts.map((v) => ({ path: "output.content.verdict", equals: v })) });
const passed = { path: "output.content.status", equals: "PASS" };
const prReady = { path: "output.content.status", equals: "pr-ready" };

function edges() {
  const fallback = { kind: "fallback" as const };
  return [
    workflowEdge("input", "investigate"),
    workflowEdge("investigate", "codify_1", { kind: "branch", condition: verdictIs("KEEP", "KEEP_CLEAN") }),
    workflowEdge("investigate", "revert", { kind: "branch", condition: verdictIs("REVERT") }),
    workflowEdge("investigate", "note", { kind: "branch", condition: verdictIs("IGNORE", "ESCALATE") }),
    workflowEdge("codify_1", "gate_1", { kind: "branch", condition: prReady }),
    workflowEdge("codify_1", "escalate", fallback),
    workflowEdge("gate_1", "merge", { kind: "branch", condition: passed }),
    workflowEdge("gate_1", "codify_2", fallback),
    workflowEdge("codify_2", "gate_2", { kind: "branch", condition: prReady }),
    workflowEdge("codify_2", "escalate", fallback),
    workflowEdge("gate_2", "merge", { kind: "branch", condition: passed }),
    workflowEdge("gate_2", "codify_3", fallback),
    workflowEdge("codify_3", "gate_3", { kind: "branch", condition: prReady }),
    workflowEdge("codify_3", "escalate", fallback),
    workflowEdge("gate_3", "merge", { kind: "branch", condition: passed }),
    workflowEdge("gate_3", "abandon", fallback),
    workflowEdge("abandon", "escalate"),
    workflowEdge("merge", "verify_merge"),
    workflowEdge("verify_merge", "record"),
    workflowEdge("revert", "verify_revert"),
    workflowEdge("verify_revert", "record"),
    workflowEdge("note", "record"),
    workflowEdge("escalate", "record"),
    workflowEdge("record", "output"),
  ];
}

const TOOL_NODES = ["investigate", "codify_1", "gate_1", "codify_2", "gate_2", "codify_3", "gate_3", "merge", "verify_merge", "revert", "verify_revert", "note", "abandon", "escalate", "record"];

/** One Omega graph per drift case. `record` has several incoming edges, but only one branch ever runs: Omega's join waits only for sources that can still be scheduled. */
export function caseWorkflow(c: DriftCase, deps: CrewDeps) {
  const tools = caseTools(c, deps);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const steps = TOOL_NODES.map((id) => toolStep(id, byName.get(id) as ToolDefinition, { arguments: NODES_ARG }));
  const workflow = defineWorkflow({
    id: "retcon-case",
    name: "Retcon case",
    steps: [inputStep("input"), ...steps, outputStep("output")],
    edges: edges(),
    entryNodeIds: ["input"],
    outputNodeId: "output",
  });
  return { workflow, tools };
}

type App = ReturnType<typeof createOmega>;
type Checkpointer = ReturnType<typeof createWorkflowCheckpointer>;

async function announceResume(app: App, checkpointer: Checkpointer, c: DriftCase, deps: CrewDeps): Promise<void> {
  const snapshot = await app.getWorkflowState(c.caseId, { checkpointer });
  if (!snapshot) return;
  const steps = (snapshot.state.steps as Obj[] | undefined) ?? [];
  const finished = steps.filter((s) => s.status === "succeeded").length;
  deps.log.line("system", `case ${c.caseId}: resumed at ${snapshot.nextNodeIds[0] ?? "end"} (${finished} finished steps replayed)`, { caseId: c.caseId });
}

function failureOf(run: { status: string; steps: readonly { status: string; nodeId: string; error?: string }[] }, c: DriftCase): Error {
  const failed = run.steps.find((s) => s.status === "failed");
  const why = failed ? `${failed.nodeId}: ${failed.error ?? "failed"}` : run.status;
  return new Error(`case ${c.caseId} did not finish: ${why}`);
}

export async function runCase(c: DriftCase, deps: CrewDeps, store: Parameters<typeof createWorkflowCheckpointer>[0]["store"]): Promise<Outcome> {
  const prior = deps.ledger.get(`outcome:${c.caseId}`);
  if (prior) return prior.value as Outcome;
  const { workflow, tools } = caseWorkflow(c, deps);
  const app = createOmega({ tools, ...(deps.trace ? { trace: deps.trace } : {}) });
  const checkpointer = createWorkflowCheckpointer({ store, maxCheckpoints: Infinity });
  await announceResume(app, checkpointer, c, deps);
  const run = await app.runWorkflow(workflow, toJson(c) as JsonObject, { threadId: c.caseId, checkpointer });
  if (run.status !== "succeeded") throw failureOf(run, c);
  const recorded = deps.ledger.get(`outcome:${c.caseId}`);
  if (!recorded) throw new Error(`case ${c.caseId} finished without an outcome`);
  return recorded.value as Outcome;
}
