import { readFileSync } from "node:fs";
import { agent, createOmega, createSpendBudgetedModelProvider, jsonObjectOutput } from "@future-agi/omega-core";
import type { JsonObject, ModelProvider, OmegaSpendBudgetLedger } from "@future-agi/omega-core";
import { preVerdict } from "../domain/policy.ts";
import type { DriftCase, ResourceRef, Verdict } from "../domain/types.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { ClusterPort } from "../ports/cluster.ts";
import { changeViews, evidenceTools, localTime } from "./evidence-tools.ts";
import type { HealthLog } from "./health.ts";
import type { SeenStore } from "./seen.ts";

export type Finding = { verdict: Verdict; intent: string; rationale: string; evidenceRefs: string[]; by: "rule" | "agent"; rule?: string };

export type InvestigatorDeps = {
  cluster: ClusterPort;
  seen: SeenStore;
  health: HealthLog;
  model: ModelProvider;
  hpaTargets: ResourceRef[];
  log: RunLog;
  ledger?: OmegaSpendBudgetLedger;
};

const VERDICTS: Verdict[] = ["KEEP", "KEEP_CLEAN", "REVERT", "IGNORE", "ESCALATE"];
const INSTRUCTIONS = readFileSync(new URL("./prompts/investigator.md", import.meta.url), "utf8");
const LOG_TEXT = 100;

const MAX_INTENT = 160;
const MAX_RATIONALE = 400;
const MAX_REF = 120;
const MAX_REFS = 8;

/** Cut at a word boundary within `max` characters, ending in an ellipsis; short text is untouched. */
function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > 0 ? head.slice(0, space) : head).trimEnd()}…`;
}

type Answer = { verdict: Verdict; intent: string; rationale: string; evidenceRefs: string[] };

const output = jsonObjectOutput<Answer>(
  {
    verdict: { type: "string", enum: VERDICTS },
    intent: { type: "string" },
    rationale: { type: "string" },
    evidenceRefs: { type: "array", items: { type: "string" } },
  },
  {
    description: "The verdict on this drift case.",
    parse: (v) => {
      const o = v as JsonObject;
      return {
        verdict: o.verdict as Verdict,
        intent: clamp(String(o.intent), MAX_INTENT),
        rationale: clamp(String(o.rationale), MAX_RATIONALE),
        evidenceRefs: (o.evidenceRefs as string[]).slice(0, MAX_REFS).map((r) => clamp(String(r), MAX_REF)),
      };
    },
  },
);

function summary(c: DriftCase): string {
  const lines = changeViews(c).map((v) => `- ${v.path}: git=${JSON.stringify(v.git)} live=${JSON.stringify(v.live)} manager=${v.manager ?? "unknown"} time=${localTime(v.time) ?? "unknown"}`);
  const { kind, namespace, name } = c.ref;
  return [`Drift on ${kind}/${name} in namespace ${namespace} (case ${c.caseId}, ${c.kind}):`, ...lines].join("\n");
}

function guard(answer: Answer): Finding {
  const finding: Finding = { ...answer, by: "agent" };
  const needsEvidence = answer.verdict === "KEEP" || answer.verdict === "KEEP_CLEAN";
  if (!needsEvidence || answer.evidenceRefs.length > 0) return finding;
  return { ...finding, verdict: "ESCALATE", rationale: `no evidence cited: ${answer.rationale}` };
}

function failed(error: unknown): Finding {
  const message = error instanceof Error ? error.message : String(error);
  return { verdict: "ESCALATE", intent: "", rationale: `investigation failed: ${message}`, evidenceRefs: [], by: "agent" };
}

async function ask(c: DriftCase, deps: InvestigatorDeps): Promise<Finding> {
  try {
    const provider = deps.ledger ? createSpendBudgetedModelProvider(deps.model, deps.ledger) : deps.model;
    const investigator = agent({
      id: "investigator",
      name: "Investigator",
      instructions: INSTRUCTIONS,
      model: provider.id,
      tools: evidenceTools(deps.cluster, deps.seen, c, deps.health),
      output,
    });
    const app = createOmega({ providers: [provider], agents: [investigator] });
    const result = await app.runJson<Answer>("investigator", summary(c), { maxRepairs: 1 });
    return guard(result.value);
  } catch (error) {
    return failed(error);
  }
}

/** Decide what to do with one drift case: deterministic rules first, the model only when they have no answer. */
export async function investigate(c: DriftCase, deps: InvestigatorDeps): Promise<Finding> {
  const rule = preVerdict(c, deps.hpaTargets);
  const finding: Finding = rule
    ? { verdict: rule.verdict, intent: "", rationale: rule.detail, evidenceRefs: [], by: "rule", rule: rule.rule }
    : await ask(c, deps);
  const text = (finding.intent || finding.rationale).slice(0, LOG_TEXT);
  deps.log.line("investigator", `${c.ref.name}: ${finding.verdict} — ${text}`, { caseId: c.caseId, by: finding.by });
  return finding;
}
