import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { endOfNight, FALLBACK_NOTE, publishReport, templateProse, writeReport } from "../../src/crew/editor.ts";
import { EffectsLedger } from "../../src/durability/effects.ts";
import { RunLog } from "../../src/durability/runlog.ts";
import type { GitHostPort } from "../../src/ports/githost.ts";
import { checkNumbers, numbersIn } from "../../src/report/checker.ts";
import { nightFacts } from "../../src/report/facts.ts";
import type { Facts } from "../../src/report/facts.ts";
import { renderHtml } from "../../src/report/render-html.ts";
import { renderMarkdown } from "../../src/report/render-md.ts";

const FIXTURES = path.join(import.meta.dirname, "..", "fixtures", "night-sample");
const NIGHT = "2026-12-20";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "retcon-report-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sample = (): Facts => nightFacts(FIXTURES, NIGHT);
const logIn = (): RunLog => new RunLog(path.join(dir, "logs"), NIGHT);

function fakeGithost(): GitHostPort & { issues: { title: string; body: string }[] } {
  const issues: { title: string; body: string }[] = [];
  const unused = async (): Promise<never> => {
    throw new Error("not used by the editor");
  };
  return {
    issues,
    syncFleet: unused,
    renderDesired: unused,
    worktree: unused,
    commitAndPush: unused,
    findPr: unused,
    openPr: unused,
    mergePr: unused,
    closePr: unused,
    prChecks: unused,
    createIssue: async (title, body) => {
      issues.push({ title, body });
      return `https://github.com/acme/fleet/issues/${issues.length}`;
    },
  };
}

describe("nightFacts", () => {
  it("counts the night from its files", () => {
    const f = sample();
    expect(f.cases.merged.map((o) => o.ref.name)).toEqual(["cartservice"]);
    expect(f.cases.reverted.map((o) => o.ref.name)).toEqual(["shippingservice"]);
    expect(f.cases.ignored.map((o) => o.ref.name)).toEqual(["frontend"]);
    expect(f.cases.escalated.map((o) => o.ref.name)).toEqual(["adservice"]);
    expect(f.ticks).toBe(6);
    expect(f.hoursRun).toBe(8.9);
    expect(f.repeats).toEqual([expect.objectContaining({ caseId: "front1", ref: "Deployment/frontend", ticks: 23 })]);
    expect(f.coder).toEqual({ runs: 2, ok: 2, inputTokens: 17000, outputTokens: 1900, costUsd: 0.38 });
    expect(f.budget).toEqual({ capUsd: 5, spentUsd: 0.38 });
  });

  it("counts the issues the coder fixed after a failed gate", () => {
    expect(sample().sonar).toEqual({ issuesFound: 1, issuesFixedByCoder: 1, rules: ["kubernetes:S6864"] });
  });

  it("reads the restart from the log", () => {
    const [restart] = sample().restarts;
    expect(restart?.resumedCases).toEqual(["cartservice"]);
    expect(restart?.killedAt).toBe("2026-12-21T03:12:44");
    expect(restart?.resumedAt).toBe("2026-12-21T03:13:02");
  });

  it("lists what went wrong in the promised order", () => {
    const wrong = sample().wentWrong;
    expect(wrong).toHaveLength(3);
    expect(wrong[0]).toMatch(/^Deployment\/adservice escalated: two managers/);
    expect(wrong[1]).toBe("PR #41 round 1: kubernetes:S6864");
    expect(wrong[2]).toBe("process restarted at 03:13 (it stopped at 03:12)");
  });

  it("flags an unhealthy verify and an exhausted budget, and tolerates a missing night", () => {
    const empty = nightFacts(dir, "2030-01-01");
    expect(empty).toMatchObject({ startedAt: null, ticks: 0, hoursRun: 0, wentWrong: [] });
    const f = sample();
    f.cases.merged[0]!.verify = { converged: true, healthy: false, restartsBefore: 0, restartsAfter: 3, detail: "restarts 0 → 3" };
    const text = renderMarkdown(f, "x");
    expect(text).toContain("verify: NOT healthy");
  });
});

describe("checkNumbers", () => {
  it("finds integers, decimals, money, hours and times", () => {
    expect(numbersIn("PR #41 cost $1.23 over 6h at 03:12, rule kubernetes:S6864 sha 9f8e7d6")).toEqual(["41", "1.23", "6", "03:12"]);
  });

  it("accepts the template prose", () => {
    const f = sample();
    expect(checkNumbers(templateProse(f), f)).toEqual({ ok: true, unknown: [] });
  });

  it("accepts times, PR numbers and rounded hours from the facts", () => {
    expect(checkNumbers("PR #41 merged; it stopped at 03:12 after 8.9 hours and $0.38.", sample()).ok).toBe(true);
  });

  it("rejects a count the records do not hold", () => {
    expect(checkNumbers("You have 3 kept changes.", sample())).toEqual({ ok: false, unknown: ["3"] });
  });
});

describe("renderers", () => {
  it("renders the sections in order and ties the gate to its commit", () => {
    const md = renderMarkdown(sample(), "One case needs you.");
    const order = ["# Night shift report — 2026-12-20", "## What went wrong", "## Needs you", "## Kept (merged into Git)", "## Put back (reverted to Git)", "## Ignored", "## Restarts", "## Cost"];
    const at = order.map((h) => md.indexOf(h));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const merge = md.split("\n").find((l) => l.includes("merged as 9f8e7d6"));
    expect(merge).toContain("SonarQube gate OK on 2222222");
    expect(md).toContain("round 1: gate ERROR (kubernetes:S6864) → round 2: gate OK");
    expect(md).toContain("[PR #41](https://github.com/acme/fleet/pull/41)");
    expect(md).toContain("03:12 process stopped. 03:13 picked up again; resumed cartservice, nothing finished was redone.");
    expect(md).toContain("Deployment/frontend — replicas are owned by the autoscaler: seen 23 times, 00:12–06:41");
    expect(md.match(/seen 23 times/g)).toHaveLength(1);
  });

  it("says nothing went wrong and drops empty sections", () => {
    const quiet: Facts = { ...sample(), cases: { merged: [], reverted: [], ignored: [], escalated: [] }, repeats: [], restarts: [], wentWrong: [], coder: { runs: 0, ok: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }, budget: { capUsd: 0, spentUsd: 0 } };
    const md = renderMarkdown(quiet, "Quiet night.");
    expect(md).toContain("Nothing went wrong.");
    expect(md).not.toContain("## Needs you");
    expect(md).not.toContain("## Cost");
  });

  it("renders a self-contained, escaped page with the headline row", () => {
    const html = renderHtml(sample(), "Tom & <Jerry>");
    expect(html).toContain("<span>needs you</span>");
    expect(html).toContain("Shift 22:00 → 06:54 · 8.9 h · longest stretch without a restart 5.2 h (22:00 → 03:13) · 6 checks");
    expect(html).toContain("Tom &amp; &lt;Jerry&gt;");
    expect(html).toContain("#3b5bdb");
    expect(html).toContain('<a href="https://github.com/acme/fleet/pull/41">PR #41</a>');
    expect(html).not.toMatch(/<script|<link|https:\/\/fonts/);
  });
});

describe("writeReport", () => {
  it("uses the template without a model", async () => {
    const f = sample();
    const out = await writeReport(f, { model: null, log: logIn() });
    expect(out).toMatchObject({ prose: templateProse(f), checked: true });
    expect(out.markdown).not.toContain(FALLBACK_NOTE);
  });

  it("keeps model prose whose numbers are all in the facts", async () => {
    const model = scriptedModel({ turns: ["You have 1 case to look at: adservice. It was 03:12 when the process stopped."] });
    const out = await writeReport(sample(), { model, log: logIn() });
    expect(out.checked).toBe(true);
    expect(out.prose).toContain("adservice");
    expect(model.calls).toBe(1);
  });

  it("retries once, naming the bad numbers, and then takes the model's corrected prose", async () => {
    const model = scriptedModel({ turns: ["You kept 3 changes.", "You kept 1 change."] });
    const f = sample();
    const out = await writeReport(f, { model, log: logIn() });
    expect(out).toMatchObject({ prose: "You kept 1 change.", checked: true });
    expect(JSON.stringify(model.requests[1]?.messages)).toContain("not in the facts: 3");
  });

  it("falls back to the template and says so when the model cites a wrong number twice", async () => {
    const model = scriptedModel({ turns: ["You kept 3 changes.", "Still 3 changes kept."] });
    const f = sample();
    const out = await writeReport(f, { model, log: logIn() });
    expect(out.checked).toBe(false);
    expect(out.prose).toBe(templateProse(f));
    expect(out.markdown).toContain(FALLBACK_NOTE);
    expect(out.html).toContain("Report prose fell back");
    expect(model.calls).toBe(2);
  });

  it("rejects an overlong paragraph", async () => {
    const long = Array.from({ length: 100 }, () => "word").join(" ");
    const model = scriptedModel({ turns: [long, "You have 1 case to check."] });
    const out = await writeReport(sample(), { model, log: logIn() });
    expect(out.prose).toBe("You have 1 case to check.");
    expect(JSON.stringify(model.requests[1]?.messages)).toContain("more than 90 words");
  });

  it("uses the template when the model errors", async () => {
    const model = scriptedModel({ turns: [new Error("boom")] });
    const f = sample();
    const out = await writeReport(f, { model, log: logIn() });
    expect(out).toMatchObject({ prose: templateProse(f), checked: true });
    expect(readFileSync(path.join(dir, "logs", `night-${NIGHT}.log`), "utf8")).toContain("boom");
  });
});

describe("publishReport", () => {
  it("creates the issue once across two calls and writes the files", async () => {
    const githost = fakeGithost();
    const ledger = new EffectsLedger(path.join(dir, "effects.jsonl"));
    const deps = { githost, runsDir: dir, ledger };
    const first = await publishReport(NIGHT, "# md", "<p>html</p>", deps);
    const second = await publishReport(NIGHT, "# md", "<p>html</p>", deps);
    expect(githost.issues).toEqual([{ title: "Night shift report — 2026-12-20", body: "# md" }]);
    expect(second.issueUrl).toBe(first.issueUrl);
    expect(readFileSync(first.files[0]!, "utf8")).toBe("# md");
    expect(readFileSync(first.files[1]!, "utf8")).toBe("<p>html</p>");
  });

  it("posts the first 1800 characters to Discord once", async () => {
    const posts: { url: string; body: string }[] = [];
    const fetchImpl = (async (url: string, init: { body: string }) => {
      posts.push({ url, body: init.body });
      return { ok: true, status: 204 };
    }) as unknown as typeof fetch;
    const deps = { githost: fakeGithost(), runsDir: dir, ledger: new EffectsLedger(path.join(dir, "effects.jsonl")), discordWebhook: "https://discord.test/hook", fetchImpl };
    await publishReport(NIGHT, "x".repeat(3000), "<p/>", deps);
    await publishReport(NIGHT, "x".repeat(3000), "<p/>", deps);
    expect(posts).toHaveLength(1);
    expect(JSON.parse(posts[0]!.body).content).toHaveLength(1800);
  });

  it("fails loudly when Discord refuses, so the next call tries again", async () => {
    const fetchImpl = (async () => ({ ok: false, status: 500 })) as unknown as typeof fetch;
    const deps = { githost: fakeGithost(), runsDir: dir, ledger: new EffectsLedger(path.join(dir, "effects.jsonl")), discordWebhook: "https://discord.test/hook", fetchImpl };
    await expect(publishReport(NIGHT, "md", "<p/>", deps)).rejects.toThrow("500");
  });
});

describe("endOfNight", () => {
  it("builds, writes and publishes the report", async () => {
    const githost = fakeGithost();
    const ledger = new EffectsLedger(path.join(dir, "effects.jsonl"));
    cpSync(FIXTURES, path.join(dir, "runs"), { recursive: true });
    const out = await endOfNight(NIGHT, { runsDir: path.join(dir, "runs"), githost, model: null, log: logIn(), ledger, publish: false });
    expect(out.issueUrl).toBeNull();
    expect(readFileSync(path.join(dir, "runs", NIGHT, "report.md"), "utf8")).toBe(out.markdown);
    expect(readFileSync(path.join(dir, "runs", NIGHT, "report.html"), "utf8")).toContain("<");
    expect(out.markdown).toContain("# Night shift report — 2026-12-20");
    expect(githost.issues).toHaveLength(0);
  });

  it("publishes when asked", async () => {
    const githost = fakeGithost();
    const ledger = new EffectsLedger(path.join(dir, "effects.jsonl"));
    cpSync(FIXTURES, path.join(dir, "runs"), { recursive: true });
    const out = await endOfNight(NIGHT, { runsDir: path.join(dir, "runs"), githost, model: null, log: logIn(), ledger, publish: true });
    expect(out.issueUrl).toBe("https://github.com/acme/fleet/issues/1");
    expect(readFileSync(path.join(dir, "runs", NIGHT, "report.md"), "utf8")).toBe(out.markdown);
  });
});
