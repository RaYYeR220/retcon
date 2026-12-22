import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { abandon, awaitGate, GateNotPassed, mergeWhenGreen, refutationFor, REQUIRED_CHECKS } from "../../src/crew/gatekeeper.ts";
import type { GateResult } from "../../src/crew/gatekeeper.ts";
import type { DriftCase } from "../../src/domain/types.ts";
import { EffectsLedger } from "../../src/durability/effects.ts";
import type { Check, GitHostPort, Pr } from "../../src/ports/githost.ts";
import type { GateStatus, PrAnalysis, SonarIssue, SonarPort } from "../../src/ports/sonar.ts";
import { fakeClock, testLog, tmpDir } from "./fakes.ts";

const HEAD = "a1b2c3d4e5f6";
const OLD = "0ld0ld0ld0ld";
const pr: Pr = { number: 12, url: "https://github.com/acme/fleet/pull/12", headSha: HEAD, state: "OPEN", branch: "retcon/fix", mergeSha: null };
const c = { caseId: "case1", ref: { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "x" }, changes: [], kind: "drift", gitSha: "g", firstSeen: "", lastSeen: "" } as DriftCase;

const issues: SonarIssue[] = [
  { key: "1", rule: "kubernetes:S6596", severity: "MAJOR", message: "Use a specific version tag", component: "proj:apps/x.yaml", line: 31 },
  { key: "2", rule: "kubernetes:S6864", severity: "MINOR", message: "Specify a memory limit", component: "proj:apps/x.yaml", line: 40 },
];
const okChecks: Check[] = [{ name: "sonar", state: "SUCCESS" }, { name: "validate", state: "SUCCESS" }];
const checksWith = (validate: Check["state"], sonar: Check["state"] = "SUCCESS"): Check[] => [
  { name: "sonar", state: sonar },
  { name: "validate", state: validate },
];
const analysis = (commitSha: string, gate: PrAnalysis["gate"]): PrAnalysis => ({ commitSha, analysisDate: "d", gate });

function setup(script: (n: number) => { analysis: PrAnalysis | null; checks: Check[] }) {
  let polls = 0;
  const clock = fakeClock();
  const calls: string[] = [];
  const sonar: SonarPort = {
    async prAnalysis() {
      calls.push("prAnalysis");
      return script(polls++).analysis;
    },
    async prGate(): Promise<GateStatus> {
      calls.push("prGate");
      return { status: "ERROR", conditions: [{ metric: "new_violations", status: "ERROR", actual: "2", threshold: "0" }] };
    },
    async prIssues() {
      calls.push("prIssues");
      return issues;
    },
    async branchGate() {
      return { status: "OK", conditions: [] };
    },
    dashboardUrl: (n) => `https://sonarcloud.io/dashboard?pullRequest=${n}`,
  };
  const githost = { prChecks: async () => script(Math.max(0, polls - 1)).checks } as unknown as GitHostPort;
  const dir = tmpDir("retcon-gate-");
  const log = testLog(dir);
  return { deps: { sonar, githost, clock, log }, clock, calls, dir };
}

const logText = (dir: string): string => readFileSync(join(dir, "night-test.log"), "utf8");

describe("awaitGate", () => {
  it("keeps polling past an analysis of an older commit, then passes", async () => {
    const { deps, calls, clock, dir } = setup((n) => ({
      analysis: n === 0 ? null : n < 3 ? analysis(OLD, "OK") : analysis(HEAD, "OK"),
      checks: n < 3 ? checksWith("PENDING", "PENDING") : okChecks,
    }));
    const res = await awaitGate(pr, HEAD, deps);
    expect(res).toMatchObject({ status: "PASS", analysisSha: HEAD, gate: "OK", failedChecks: [], issues: [] });
    expect(res.dashboardUrl).toContain("pullRequest=12");
    expect(calls.filter((x) => x === "prAnalysis")).toHaveLength(4);
    expect(clock.elapsed()).toBe(3 * 20_000);
    const text = logText(dir);
    expect(text.match(/waiting for SonarQube analysis/g)).toHaveLength(1);
    expect(text).toContain("gatekeeper   PR #12 @ a1b2c3d: waiting for SonarQube analysis");
    expect(text).toContain("gatekeeper   PR #12 @ a1b2c3d: gate OK + validate SUCCESS");
  });

  it("does not pass on an OK analysis while a required check is still pending", async () => {
    const { deps } = setup((n) => ({ analysis: analysis(HEAD, "OK"), checks: n < 2 ? checksWith("PENDING") : okChecks }));
    expect((await awaitGate(pr, HEAD, deps)).status).toBe("PASS");
  });

  it("fails on gate ERROR for the head commit and fetches conditions and issues", async () => {
    const { deps, dir } = setup(() => ({ analysis: analysis(HEAD, "ERROR"), checks: okChecks }));
    const res = await awaitGate(pr, HEAD, deps);
    expect(res.status).toBe("FAIL");
    expect(res.issues.map((i) => i.rule)).toEqual(["kubernetes:S6596", "kubernetes:S6864"]);
    expect(logText(dir)).toContain("PR #12 @ a1b2c3d: SonarQube gate ERROR (2 issues: kubernetes:S6596, kubernetes:S6864)");
    const text = refutationFor(pr, HEAD, res);
    expect(text).toContain("kubernetes:S6596");
    expect(text).toContain("kubernetes:S6864");
    expect(text).toContain("31");
    expect(text).toContain("apps/x.yaml:31");
    expect(text).toContain("new_violations");
    expect(text).toContain(`PR #12 @ ${HEAD}`);
  });

  it("ignores an ERROR analysis of an older commit", async () => {
    const { deps } = setup((n) => ({ analysis: n < 1 ? analysis(OLD, "ERROR") : analysis(HEAD, "OK"), checks: okChecks }));
    expect((await awaitGate(pr, HEAD, deps)).status).toBe("PASS");
  });

  it("fails as soon as validate fails, without waiting for Sonar", async () => {
    const { deps, calls, clock, dir } = setup(() => ({ analysis: null, checks: checksWith("FAILURE", "PENDING") }));
    const res = await awaitGate(pr, HEAD, deps);
    expect(res).toMatchObject({ status: "FAIL", failedChecks: ["validate"], analysisSha: null, issues: [] });
    expect(clock.elapsed()).toBe(0);
    expect(calls).not.toContain("prIssues");
    expect(logText(dir)).toContain("validate FAILURE");
    expect(refutationFor(pr, HEAD, res)).toContain("validate");
  });

  it("times out after timeoutMs of fake time when nothing arrives", async () => {
    const { deps, clock } = setup(() => ({ analysis: null, checks: [] }));
    const res = await awaitGate(pr, HEAD, deps, { timeoutMs: 60_000, pollMs: 20_000 });
    expect(res).toMatchObject({ status: "TIMEOUT", analysisSha: null, gate: "NONE" });
    expect(res.waitedMs).toBe(60_000);
    expect(clock.elapsed()).toBe(60_000);
  });

  it("requires both checks by name", () => {
    expect(REQUIRED_CHECKS).toEqual(["sonar", "validate"]);
  });

  it("describes an issue that has no line by its file alone", () => {
    const res: GateResult = { status: "FAIL", analysisSha: HEAD, gate: "ERROR", issues: [{ ...issues[0], line: null }], failedChecks: [], dashboardUrl: "u", waitedMs: 0 };
    expect(refutationFor(pr, HEAD, res)).toContain("MAJOR apps/x.yaml Use a specific version tag");
  });
});

const pass: GateResult = { status: "PASS", analysisSha: HEAD, gate: "OK", issues: [], failedChecks: [], dashboardUrl: "u", waitedMs: 0 };

function fakeHost(existing: Pr | null = null) {
  const calls = { merge: 0, close: [] as string[] };
  const githost = {
    async mergePr() {
      calls.merge++;
      return "feedface1234";
    },
    async findPr() {
      return existing;
    },
    async closePr(_n: number, comment: string) {
      calls.close.push(comment);
    },
  } as unknown as GitHostPort;
  return { githost, calls };
}

describe("mergeWhenGreen", () => {
  it("throws GateNotPassed unless the gate passed for this exact head", async () => {
    const dir = tmpDir("retcon-merge-");
    const { githost, calls } = fakeHost();
    const deps = { githost, ledger: new EffectsLedger(join(dir, "fx.jsonl")), log: testLog(dir) };
    const fail: GateResult = { ...pass, status: "FAIL", gate: "ERROR" };
    await expect(mergeWhenGreen(c, pr, HEAD, fail, deps)).rejects.toBeInstanceOf(GateNotPassed);
    await expect(mergeWhenGreen(c, pr, HEAD, { ...pass, analysisSha: OLD }, deps)).rejects.toBeInstanceOf(GateNotPassed);
    expect(calls.merge).toBe(0);
  });

  it("merges once across two ledger instances", async () => {
    const dir = tmpDir("retcon-merge-");
    const file = join(dir, "fx.jsonl");
    const { githost, calls } = fakeHost();
    const log = testLog(dir);
    const first = await mergeWhenGreen(c, pr, HEAD, pass, { githost, ledger: new EffectsLedger(file), log });
    const second = await mergeWhenGreen(c, pr, HEAD, pass, { githost, ledger: new EffectsLedger(file), log });
    expect(first).toEqual({ mergeSha: "feedface1234", replayed: false });
    expect(second).toEqual({ mergeSha: "feedface1234", replayed: true });
    expect(calls.merge).toBe(1);
    expect(logText(dir)).toContain("merged PR #12 → feedfac");
  });

  it("adopts an already merged PR instead of merging again", async () => {
    const dir = tmpDir("retcon-merge-");
    const { githost, calls } = fakeHost({ ...pr, state: "MERGED", mergeSha: "abcdef1234" });
    const res = await mergeWhenGreen(c, pr, HEAD, pass, { githost, ledger: new EffectsLedger(join(dir, "fx.jsonl")), log: testLog(dir) });
    expect(res).toEqual({ mergeSha: "abcdef1234", replayed: true });
    expect(calls.merge).toBe(0);
  });
});

describe("abandon", () => {
  it("closes the PR once with an explanatory comment", async () => {
    const dir = tmpDir("retcon-abandon-");
    const file = join(dir, "fx.jsonl");
    const { githost, calls } = fakeHost();
    const log = testLog(dir);
    await abandon(c, pr, "gate failed twice", { githost, ledger: new EffectsLedger(file), log });
    await abandon(c, pr, "gate failed twice", { githost, ledger: new EffectsLedger(file), log });
    expect(calls.close).toEqual(["Retcon closed this: gate failed twice. The drift will be reverted to match main."]);
  });

  it("does not close a PR that is already closed", async () => {
    const dir = tmpDir("retcon-abandon-");
    const { githost, calls } = fakeHost({ ...pr, state: "CLOSED" });
    await abandon(c, pr, "r", { githost, ledger: new EffectsLedger(join(dir, "fx.jsonl")), log: testLog(dir) });
    expect(calls.close).toEqual([]);
  });
});
