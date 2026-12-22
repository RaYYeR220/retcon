import { buildReconciliationPrompt, makeVerifiedHandoff } from "@future-agi/omega-core";
import { clip } from "../domain/sonar.ts";
import type { DriftCase } from "../domain/types.ts";
import type { EffectsLedger } from "../durability/effects.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { ClockPort } from "../ports/clock.ts";
import type { Check, GitHostPort, Pr } from "../ports/githost.ts";
import type { GateCondition, PrAnalysis, SonarIssue, SonarPort } from "../ports/sonar.ts";

export type GateResult = {
  status: "PASS" | "FAIL" | "TIMEOUT";
  analysisSha: string | null;
  gate: string;
  issues: SonarIssue[];
  failedChecks: string[];
  dashboardUrl: string;
  waitedMs: number;
  conditions?: GateCondition[];
  /** What SonarQube says about the rules the issues broke; absent when none were read. */
  rules?: RuleNote[];
};

export type RuleNote = { key: string; name: string; why: string };

const MAX_RULES = 5;
const WHY_CHARS = 300;

export const REQUIRED_CHECKS = ["sonar", "validate"];

export class GateNotPassed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateNotPassed";
  }
}

type GateDeps = { sonar: SonarPort; githost: GitHostPort; clock: ClockPort; log: RunLog };
type Poll = { analysis: PrAnalysis | null; checks: Check[] };
type Verdict = { status: GateResult["status"]; fetchDetails: boolean } | null;

const sha7 = (sha: string): string => sha.slice(0, 7);

function requiredStates(checks: Check[]): Map<string, Check["state"] | undefined> {
  return new Map(REQUIRED_CHECKS.map((name) => [name, checks.find((c) => c.name === name)?.state]));
}

function failedRequired(checks: Check[]): string[] {
  return [...requiredStates(checks)].filter(([, state]) => state === "FAILURE").map(([name]) => name);
}

function allRequiredGreen(checks: Check[]): boolean {
  return [...requiredStates(checks).values()].every((state) => state === "SUCCESS");
}

function judge(poll: Poll, headSha: string): Verdict {
  const mine = poll.analysis?.commitSha === headSha ? poll.analysis : null;
  if (mine?.gate === "ERROR") return { status: "FAIL", fetchDetails: true };
  if (failedRequired(poll.checks).length > 0) return { status: "FAIL", fetchDetails: mine !== null };
  if (mine?.gate === "OK" && allRequiredGreen(poll.checks)) return { status: "PASS", fetchDetails: false };
  return null;
}

function issueSummary(issues: SonarIssue[]): string {
  const n = issues.length;
  return `${n} issue${n === 1 ? "" : "s"}: ${issues.map((i) => i.rule).join(", ")}`;
}

function describe(pr: Pr, headSha: string, status: string, failed: string[], issues: SonarIssue[]): string {
  const head = `PR #${pr.number} @ ${sha7(headSha)}:`;
  if (status === "PASS") return `${head} gate OK + validate SUCCESS`;
  if (status === "FAIL" && failed.length > 0) return `${head} required check ${failed.join(", ")} FAILURE`;
  if (status === "FAIL") return `${head} SonarQube gate ERROR (${issueSummary(issues)})`;
  if (status === "TIMEOUT") return `${head} timed out waiting for the quality gate`;
  return `${head} waiting for SonarQube analysis`;
}

async function readPoll(pr: Pr, deps: GateDeps): Promise<Poll> {
  const [analysis, checks] = await Promise.all([deps.sonar.prAnalysis(pr.number), deps.githost.prChecks(pr.number)]);
  return { analysis, checks };
}

class Narrator {
  private last = "";
  private readonly log: RunLog;
  constructor(log: RunLog) {
    this.log = log;
  }
  say(message: string): void {
    if (message === this.last) return;
    this.last = message;
    this.log.line("gatekeeper", message);
  }
}

/** The explanation of each distinct rule among the issues (at most five); a rule SonarQube cannot explain is left out. */
async function readRules(issues: SonarIssue[], deps: GateDeps): Promise<RuleNote[]> {
  const keys = [...new Set(issues.map((i) => i.rule))].slice(0, MAX_RULES);
  const settled = await Promise.allSettled(keys.map((k) => deps.sonar.rule(k)));
  const rules = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
  if (rules.length > 0) {
    const sources = [...new Set(rules.map((r) => r.source ?? "rest"))].join("+");
    deps.log.line("gatekeeper", `read ${rules.length} rule(s) from SonarQube (${sources})`);
  }
  return rules.map((r) => ({ key: r.key, name: r.name, why: clip(r.why, WHY_CHARS) }));
}

async function finish(pr: Pr, headSha: string, poll: Poll, verdict: NonNullable<Verdict>, deps: GateDeps) {
  const detail = verdict.fetchDetails
    ? await Promise.all([deps.sonar.prGate(pr.number), deps.sonar.prIssues(pr.number)])
    : null;
  const rules = detail ? await readRules(detail[1], deps) : [];
  return {
    rules,
    analysisSha: poll.analysis?.commitSha === headSha ? headSha : null,
    gate: poll.analysis?.gate ?? "NONE",
    issues: detail ? detail[1] : [],
    conditions: detail ? detail[0].conditions : [],
    failedChecks: failedRequired(poll.checks),
  };
}

const DEFAULT_GATE_OPTS = { timeoutMs: 20 * 60_000, pollMs: 20_000 } as const;

export async function awaitGate(
  pr: Pr,
  headSha: string,
  deps: GateDeps,
  opts: { timeoutMs: number; pollMs: number } = DEFAULT_GATE_OPTS,
): Promise<GateResult> {
  const started = deps.clock.now().getTime();
  const narrator = new Narrator(deps.log);
  const dashboardUrl = deps.sonar.dashboardUrl(pr.number);
  for (;;) {
    const poll = await readPoll(pr, deps);
    const waitedMs = deps.clock.now().getTime() - started;
    const verdict = judge(poll, headSha) ?? (waitedMs >= opts.timeoutMs ? { status: "TIMEOUT" as const, fetchDetails: false } : null);
    if (verdict) {
      const fin = await finish(pr, headSha, poll, verdict, deps);
      narrator.say(describe(pr, headSha, verdict.status, fin.failedChecks, fin.issues));
      return { status: verdict.status, dashboardUrl, waitedMs, ...fin };
    }
    narrator.say(describe(pr, headSha, "WAITING", [], []));
    await deps.clock.sleep(opts.pollMs);
  }
}

function fileOf(component: string): string {
  const cut = component.indexOf(":");
  return cut >= 0 ? component.slice(cut + 1) : component;
}

function issueLine(i: SonarIssue): string {
  const where = i.line === null ? fileOf(i.component) : `${fileOf(i.component)}:${i.line}`;
  return `${i.rule} ${i.severity} ${where} ${i.message}`;
}

function conditionLine(c: GateCondition): string {
  return `condition ${c.metric} ${c.status} actual=${c.actual ?? "n/a"} threshold=${c.threshold ?? "n/a"}`;
}

function observedOutput(r: GateResult): string {
  const failedConditions = (r.conditions ?? []).filter((c) => c.status !== "OK").map(conditionLine);
  const failedChecks = r.failedChecks.map((name) => `check ${name} FAILURE`);
  return [...r.issues.map(issueLine), ...failedConditions, ...failedChecks].join("\n");
}

function rulesSection(rules: RuleNote[]): string {
  if (rules.length === 0) return "";
  const lines = rules.map((r) => `${r.key} — ${r.name}: ${clip(r.why, WHY_CHARS)}`);
  return `\n\nWhat SonarQube says about these rules\n${lines.join("\n")}`;
}

/** The text the coding agent gets next round, built from the Omega verified-handoff refutation. */
export function refutationFor(pr: Pr, headSha: string, r: GateResult): string {
  const command = `SonarQube Cloud quality gate on PR #${pr.number} @ ${headSha}`;
  const observed = observedOutput(r);
  const handoff = makeVerifiedHandoff({
    verified: false,
    scoredHandoff: { verificationCommand: command, observedOutput: observed },
    refutation: {
      role: "SonarQube Cloud",
      reason: "The change does not pass the quality gate.",
      evidence: `${command}\n${observed}`,
    },
  });
  const context = `PR #${pr.number} (${pr.url}) at commit ${headSha}. Quality gate report: ${r.dashboardUrl}${rulesSection(r.rules ?? [])}`;
  return buildReconciliationPrompt(handoff, context, { maxFieldChars: 8000 });
}

export async function mergeWhenGreen(
  c: DriftCase,
  pr: Pr,
  headSha: string,
  gate: GateResult,
  deps: { githost: GitHostPort; ledger: EffectsLedger; log: RunLog },
): Promise<{ mergeSha: string; replayed: boolean }> {
  if (gate.status !== "PASS" || gate.analysisSha !== headSha) {
    throw new GateNotPassed(`PR #${pr.number} @ ${sha7(headSha)} has not passed the quality gate (${gate.status})`);
  }
  const found = async (): Promise<string | null> => {
    const existing = await deps.githost.findPr(pr.branch);
    return existing?.state === "MERGED" ? existing.mergeSha : null;
  };
  const done = await deps.ledger.once(`merge:${c.caseId}`, "merge-pr", () => deps.githost.mergePr(pr.number, headSha), found);
  deps.log.line("gatekeeper", `merged PR #${pr.number} → ${sha7(done.value)}`);
  return { mergeSha: done.value, replayed: done.replayed };
}

export async function abandon(
  c: DriftCase,
  pr: Pr,
  reason: string,
  deps: { githost: GitHostPort; ledger: EffectsLedger; log: RunLog },
): Promise<void> {
  const close = async (): Promise<boolean> => {
    await deps.githost.closePr(pr.number, `Retcon closed this: ${reason}. The drift will be reverted to match main.`);
    return true;
  };
  const found = async (): Promise<boolean | null> => ((await deps.githost.findPr(pr.branch))?.state === "CLOSED" ? true : null);
  const done = await deps.ledger.once(`abandon:${c.caseId}`, "close-pr", close, found);
  if (!done.replayed) deps.log.line("gatekeeper", `closed PR #${pr.number}: ${reason}`);
}
