import { readFileSync } from "node:fs";
import type { DriftCase, ResourceRef } from "../domain/types.ts";
import type { EffectsLedger } from "../durability/effects.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { CoderPort, CoderResult } from "../ports/coder.ts";
import type { GitHostPort, Pr } from "../ports/githost.ts";
import { changeViews } from "./evidence-tools.ts";
import type { ChangeView } from "./evidence-tools.ts";
import type { Finding } from "./investigator.ts";

export type CodifyResult = {
  status: "pr-ready" | "no-change" | "coder-failed";
  pr: Pr | null;
  headSha: string | null;
  coder: CoderResult | null;
  replayed: boolean;
};

export type SurgeonDeps = { githost: GitHostPort; coder: CoderPort; ledger: EffectsLedger; log: RunLog; fleetPath: string; baseSha: string };

type Round = { headSha: string; coder: CoderResult };

const TEMPLATE = readFileSync(new URL("./prompts/surgeon.md", import.meta.url), "utf8");
const LOG_TEXT = 100;
const SHORT_SHA = 7;
const FOOTER = "Opened by Retcon. It merges only when SonarQube Cloud and validate pass on this exact commit.";

export function fileFor(ref: ResourceRef, fleetPath: string): string {
  const suffix = ref.kind === "HorizontalPodAutoscaler" ? "-hpa" : "";
  return `${fleetPath}/${ref.name}${suffix}.yaml`;
}

export function branchFor(caseId: string): string {
  return `retcon/${caseId}`;
}

function renderTemplate(template: string, values: Record<string, string>): string {
  const withBlock = template.replace(/\{\{#refutation\}\}([\s\S]*?)\{\{\/refutation\}\}\n?/, (_m, inner: string) => (values.refutation ? inner : ""));
  return withBlock.replace(/\{\{(\w+)\}\}/g, (m, key: string) => values[key] ?? m);
}

function changeLines(views: ChangeView[]): string {
  return views.map((v) => `- ${v.path}: ${JSON.stringify(v.git)} → ${JSON.stringify(v.live)}`).join("\n");
}

function buildPrompt(c: DriftCase, finding: Finding, refutation: string, fleetPath: string): string {
  const { kind, namespace, name } = c.ref;
  return renderTemplate(TEMPLATE, {
    fleetPath,
    intent: finding.intent,
    resource: `${kind}/${namespace}/${name}`,
    file: fileFor(c.ref, fleetPath),
    changes: changeLines(changeViews(c)),
    refutation: refutation.trim(),
  });
}

const cell = (v: unknown): string => String(typeof v === "string" ? v : JSON.stringify(v)).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

function driftTable(c: DriftCase): string {
  const rows = changeViews(c).map((v) => `| ${[v.path, v.git, v.live, v.manager ?? "unknown", v.time ?? "unknown"].map(cell).join(" | ")} |`);
  return ["| path | git | live | manager | time |", "| --- | --- | --- | --- | --- |", ...rows].join("\n");
}

function prBody(c: DriftCase, finding: Finding): string {
  const { kind, namespace, name } = c.ref;
  const refs = finding.evidenceRefs.map((r) => `- ${r}`).join("\n") || "- none";
  return [
    `## What drifted\n\n\`${kind}/${namespace}/${name}\` differs between Git and the live cluster.\n\n${driftTable(c)}`,
    `## Decision\n\n**${finding.verdict}**: ${finding.rationale}\n\nEvidence:\n${refs}`,
    FOOTER,
  ].join("\n\n");
}

/** Thrown inside the ledger step so that a round that produced nothing is not recorded as done. */
class RoundStopped extends Error {
  readonly result: CodifyResult;
  constructor(result: CodifyResult) {
    super(result.status);
    this.result = result;
  }
}

async function editRound(c: DriftCase, finding: Finding, round: 1 | 2 | 3, refutation: string, deps: SurgeonDeps): Promise<Round> {
  const branch = branchFor(c.caseId);
  const dir = await deps.githost.worktree(branch, round === 1 ? deps.baseSha : branch);
  const prompt = buildPrompt(c, finding, refutation, deps.fleetPath);
  const coder = await deps.coder.run({ dir, prompt, caseId: c.caseId, round });
  if (!coder.ok) {
    deps.log.line("surgeon", `case ${c.caseId} round ${round}: coder failed (${coder.classification})`, { caseId: c.caseId, classification: coder.classification });
    throw new RoundStopped({ status: "coder-failed", pr: null, headSha: null, coder, replayed: false });
  }
  const message = `Retcon: ${finding.intent} (case ${c.caseId}, round ${round})`;
  const headSha = (await deps.githost.commitAndPush(dir, branch, message)) ?? (await deps.githost.findPr(branch))?.headSha ?? null;
  if (headSha === null) {
    deps.log.line("surgeon", `case ${c.caseId} round ${round}: nothing to commit`, { caseId: c.caseId });
    throw new RoundStopped({ status: "no-change", pr: null, headSha: null, coder, replayed: false });
  }
  return { headSha, coder };
}

async function runRound(c: DriftCase, finding: Finding, round: 1 | 2 | 3, refutation: string, deps: SurgeonDeps) {
  try {
    return await deps.ledger.once(`codify:${c.caseId}:r${round}`, "codify", () => editRound(c, finding, round, refutation, deps));
  } catch (error) {
    if (error instanceof RoundStopped) return error.result;
    throw error;
  }
}

/** Have the coding agent write the keeper into Git, push it and make sure one pull request carries it. */
export async function codify(c: DriftCase, finding: Finding, round: 1 | 2 | 3, refutation: string, deps: SurgeonDeps): Promise<CodifyResult> {
  const done = await runRound(c, finding, round, refutation, deps);
  if ("status" in done) return done;
  const branch = branchFor(c.caseId);
  const opened = await deps.ledger.once<Pr>(
    `pr:${c.caseId}`,
    "pr",
    () => deps.githost.openPr(branch, `Retcon: ${finding.intent}`, prBody(c, finding)),
    () => deps.githost.findPr(branch),
  );
  const { headSha, coder } = done.value;
  const summary = coder.summary.slice(0, LOG_TEXT);
  deps.log.line("surgeon", `case ${c.caseId} round ${round}: ${summary} → PR #${opened.value.number} @ ${headSha.slice(0, SHORT_SHA)}`, { caseId: c.caseId, round });
  return { status: "pr-ready", pr: opened.value, headSha, coder, replayed: done.replayed };
}
