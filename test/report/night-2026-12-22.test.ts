import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { templateProse } from "../../src/crew/editor.ts";
import { nightFacts } from "../../src/report/facts.ts";
import { renderMarkdown } from "../../src/report/render-md.ts";
import { summaryProblem } from "../../src/report/summary-check.ts";
import { dedupeReasons } from "../../src/domain/reasons.ts";

const FIXTURE = path.join(import.meta.dirname, "..", "fixtures", "night-2026-12-22");
const NIGHT = "2026-12-22";

let runs: string;
beforeAll(() => {
  runs = mkdtempSync(path.join(tmpdir(), "retcon-night-"));
  cpSync(FIXTURE, path.join(runs, NIGHT), { recursive: true });
});
afterAll(() => rmSync(runs, { recursive: true, force: true }));

const facts = () => nightFacts(runs, NIGHT);
const markdown = (): string => renderMarkdown(facts(), templateProse(facts()));
const section = (md: string, title: string): string => md.split(/^## /m).find((s) => s.startsWith(title)) ?? "";

describe("the night of 2026-12-22", () => {
  it("lists only the current state under Needs you and Kept", () => {
    const md = markdown();
    const needs = section(md, "Needs you");
    expect([...needs.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1])).toEqual(["Deployment/netshoot"]);
    expect(section(md, "Kept")).toMatch(/cartservice.*PR #3/);
  });

  it("keeps both earlier cartservice escalations under What went wrong with their later verdict", () => {
    const lines = section(markdown(), "What went wrong").split("\n").filter((l) => l.includes("cartservice escalated"));
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).toContain("later: KEEP_CLEAN (PR #3)");
  });

  it("does not call the night unattended and never says NOT healthy", () => {
    const md = markdown();
    expect(md).toContain("longest stretch without a restart");
    expect(md).not.toContain("h unattended");
    expect(md).not.toContain("NOT healthy");
    expect(md).toContain("verify: healthy, not yet converged (spec.replicas) at the check; live matched Git at");
  });

  it("lists only ignored cases under Ignored, one line for frontend, with every frontend sighting", () => {
    const lines = section(markdown(), "Ignored").split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Deployment/frontend");
    const seen = JSON.parse(readFileSync(path.join(FIXTURE, "seen.json"), "utf8")) as { ref: { name: string }; ticks: number }[];
    const total = seen.filter((e) => e.ref.name === "frontend").reduce((n, e) => n + e.ticks, 0);
    expect(lines[0]).toContain(`seen ${total} times`);
    expect(section(markdown(), "Ignored")).not.toContain("cartservice");
  });

  it("states a reason once", () => {
    expect(markdown()).not.toContain("hostPath on volume hostlogs; hostPath on volume hostlogs");
    expect(dedupeReasons("a; b; a")).toBe("a; b");
  });

  it("rejects a summary that says a superseded case needs you or names an unknown pod", () => {
    const f = facts();
    const shown = JSON.stringify({ needsYou: ["Deployment/netshoot"] });
    expect(summaryProblem("Cartservice needs you: fix it.", f, shown)).not.toBeNull();
    expect(summaryProblem("Netshoot needs you; pod 8kgj4 was bad.", f, shown)).not.toBeNull();
    expect(summaryProblem("Netshoot needs you.", f, "netshoot")).toBeNull();
  });
});
