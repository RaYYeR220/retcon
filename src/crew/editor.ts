import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agent, createOmega } from "@future-agi/omega-core";
import type { ModelProvider } from "@future-agi/omega-core";
import type { EffectsLedger } from "../durability/effects.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { GitHostPort } from "../ports/githost.ts";
import { checkNumbers } from "../report/checker.ts";
import { escalationReason, hhmm, refOf } from "../report/facts.ts";
import type { Facts } from "../report/facts.ts";
import { nightFacts } from "../report/facts.ts";
import { summaryProblem } from "../report/summary-check.ts";
import { renderHtml } from "../report/render-html.ts";
import { renderMarkdown } from "../report/render-md.ts";

export const FALLBACK_NOTE = "Report prose fell back to the template because the model cited numbers that are not in the night's records.";

const MAX_WORDS = 90;
const DISCORD_LIMIT = 1800;

const INSTRUCTIONS = [
  "You are the night editor of an overnight crew that finds configuration drift between a Git repository and a live Kubernetes cluster.",
  `Write ONE paragraph of at most ${MAX_WORDS} words for the person who reads it at 07:00. Second person, plain words.`,
  "Start with the most important thing that needs the reader. If nothing does, say so first.",
  "Use only the facts in the JSON you are given. Every number you write must appear in that JSON (times as HH:MM). Do not invent, round or add numbers.",
  "The JSON holds only the current state of each case. Write past tense for things already done (\"was put back\", \"was kept in PR #3\").",
  "Something may be said to need the reader only if it is listed under needsYou. Never name a pod or resource that is not in the JSON.",
  "Reply with the paragraph only: no heading, no list, no markdown.",
].join("\n");

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Deterministic prose from the counts. */
export function templateProse(facts: Facts): string {
  const c = facts.cases;
  const total = c.merged.length + c.reverted.length + c.ignored.length + c.escalated.length;
  const needs = c.escalated.length > 0 ? `${plural(c.escalated.length, "case")} need${c.escalated.length === 1 ? "s" : ""} you. ` : "Nothing needs you. ";
  const ran = facts.hoursRun > 0 ? ` over ${facts.hoursRun} hours` : "";
  const counts = `The crew looked at ${plural(total, "case")}${ran}: kept ${c.merged.length} in Git, put back ${c.reverted.length}, ignored ${c.ignored.length}, escalated ${c.escalated.length}.`;
  const restarts = facts.restarts.length > 0 ? ` The process restarted ${plural(facts.restarts.length, "time")} and carried on.` : "";
  const spent = ` It spent $${facts.budget.spentUsd.toFixed(2)} of $${facts.budget.capUsd.toFixed(2)}.`;
  return `${needs}${counts}${restarts}${spent}`;
}

/** The facts the model sees: short keys, HH:MM times, no raw sha or log text. */
function compactFacts(f: Facts): string {
  const brief = (o: Facts["cases"]["merged"][number]) => ({ ref: refOf(o.ref), intent: o.intent || undefined, pr: o.pr?.number, rounds: o.rounds.length, why: o.finalAction === "escalated" ? escalationReason(o) : o.rationale });
  return JSON.stringify({
    night: f.night,
    hoursRun: f.hoursRun,
    ticks: f.ticks,
    kept: f.cases.merged.map(brief),
    putBack: f.cases.reverted.map(brief),
    ignored: f.cases.ignored.map(brief),
    needsYou: f.cases.escalated.map(brief),
    repeats: f.repeats.map((r) => ({ ref: r.ref, times: r.ticks, from: hhmm(r.firstSeen), to: hhmm(r.lastSeen) })),
    restarts: f.restarts.map((r) => ({ stoppedAt: hhmm(r.killedAt), backAt: hhmm(r.resumedAt), resumed: r.resumedCases })),
    sonar: f.sonar,
    coder: f.coder,
    budget: f.budget,
    wentWrong: f.wentWrong,
  });
}

function textOf(content: string | readonly { type: string; text?: string }[]): string {
  if (typeof content === "string") return content.trim();
  return content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("").trim();
}

const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

function complaints(prose: string, facts: Facts): string[] {
  const { unknown } = checkNumbers(prose, facts);
  const problems: string[] = [];
  if (prose === "") problems.push("The paragraph was empty.");
  if (unknown.length > 0) problems.push(`These numbers are not in the facts: ${unknown.join(", ")}. Remove them or use only numbers from the facts.`);
  if (wordCount(prose) > MAX_WORDS) problems.push(`The paragraph has more than ${MAX_WORDS} words.`);
  return problems;
}

async function askModel(model: ModelProvider, request: string): Promise<string> {
  const editor = agent({ id: "night-editor", name: "Night editor", instructions: INSTRUCTIONS, model: model.id });
  const app = createOmega({ providers: [model], agents: [editor] });
  const result = await app.run("night-editor", request);
  return textOf(result.content as string | { type: string; text?: string }[]);
}

type Draft = { prose: string; problems: string[] };

async function draft(model: ModelProvider, facts: Facts, retryNote: string | null): Promise<Draft> {
  const base = `Facts:\n${compactFacts(facts)}`;
  const prose = await askModel(model, retryNote === null ? base : `${base}\n\nYour last attempt was rejected. ${retryNote}`);
  return { prose, problems: complaints(prose, facts) };
}

async function modelProse(model: ModelProvider, facts: Facts, log: RunLog): Promise<string | null> {
  let note: string | null = null;
  for (const attempt of [1, 2]) {
    const { prose, problems } = await draft(model, facts, note);
    if (problems.length === 0) return prose;
    note = problems.join(" ");
    log.line("editor", `report prose attempt ${attempt} rejected: ${note}`);
  }
  return null;
}

type Written = { prose: string; checked: boolean; markdown: string; html: string };

function assemble(facts: Facts, prose: string, checked: boolean): Written {
  const shown = checked ? facts : { ...facts, wentWrong: [...facts.wentWrong, FALLBACK_NOTE] };
  return { prose, checked, markdown: renderMarkdown(shown, prose), html: renderHtml(shown, prose) };
}

async function tryModel(model: ModelProvider, facts: Facts, log: RunLog): Promise<string | null | undefined> {
  try {
    return await modelProse(model, facts, log);
  } catch (error) {
    log.line("editor", `the model failed, using the template: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

export async function writeReport(facts: Facts, deps: { model: ModelProvider | null; log: RunLog }): Promise<Written> {
  const template = templateProse(facts);
  if (deps.model === null) return assemble(facts, template, true);
  const prose = await tryModel(deps.model, facts, deps.log);
  if (prose === undefined) return assemble(facts, template, true);
  if (prose === null) return assemble(facts, template, false);
  const problem = summaryProblem(prose, facts, compactFacts(facts));
  if (problem) {
    deps.log.line("editor", `report prose replaced by the template: ${problem}`);
    return assemble(facts, template, true);
  }
  return assemble(facts, prose, true);
}

type PublishDeps = { githost: GitHostPort; runsDir: string; nightDir?: string; discordWebhook?: string; fetchImpl?: typeof fetch; ledger: EffectsLedger };

function writeFiles(md: string, html: string, dir: string): string[] {
  mkdirSync(dir, { recursive: true });
  const files = [path.join(dir, "report.md"), path.join(dir, "report.html")];
  writeFileSync(files[0] as string, md);
  writeFileSync(files[1] as string, html);
  return files;
}

/** `<runsDir>/<night>`, unless the night's files live somewhere else. */
function nightDirOf(night: string, deps: { runsDir: string; nightDir?: string }): string {
  return deps.nightDir ?? path.join(deps.runsDir, night);
}

async function postDiscord(night: string, md: string, deps: PublishDeps & { discordWebhook: string }): Promise<void> {
  await deps.ledger.once(`report-discord:${night}`, "discord", async () => {
    const send = deps.fetchImpl ?? fetch;
    const res = await send(deps.discordWebhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: md.slice(0, DISCORD_LIMIT) }) });
    if (!res.ok) throw new Error(`Discord webhook answered ${res.status}`);
    return { posted: true };
  });
}

export async function publishReport(night: string, md: string, html: string, deps: PublishDeps): Promise<{ issueUrl: string | null; files: string[] }> {
  const files = writeFiles(md, html, nightDirOf(night, deps));
  const issue = await deps.ledger.once(`report-issue:${night}`, "issue", () => deps.githost.createIssue(`Night shift report — ${night}`, md));
  if (deps.discordWebhook) await postDiscord(night, md, { ...deps, discordWebhook: deps.discordWebhook });
  return { issueUrl: issue.value, files };
}

type EndDeps = { runsDir: string; nightDir?: string; githost: GitHostPort; model: ModelProvider | null; log: RunLog; ledger: EffectsLedger; discordWebhook?: string; publish: boolean };

export async function endOfNight(night: string, deps: EndDeps): Promise<{ markdown: string; issueUrl: string | null }> {
  const facts = nightFacts(deps.runsDir, night, deps.nightDir);
  const report = await writeReport(facts, { model: deps.model, log: deps.log });
  if (!deps.publish) {
    writeFiles(report.markdown, report.html, nightDirOf(night, deps));
    return { markdown: report.markdown, issueUrl: null };
  }
  const published = await publishReport(night, report.markdown, report.html, deps);
  deps.log.line("editor", `report for ${night} written${published.issueUrl ? `, issue ${published.issueUrl}` : ""}`);
  return { markdown: report.markdown, issueUrl: published.issueUrl };
}
