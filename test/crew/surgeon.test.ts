import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Finding } from "../../src/crew/investigator.ts";
import { branchFor, codify, fileFor } from "../../src/crew/surgeon.ts";
import { buildCases } from "../../src/domain/cases.ts";
import type { DriftCase, ResourceRef } from "../../src/domain/types.ts";
import { EffectsLedger } from "../../src/durability/effects.ts";
import type { CoderPort, CoderResult, CoderTask } from "../../src/ports/coder.ts";
import type { GitHostPort, Pr } from "../../src/ports/githost.ts";
import { allDesired, allLive } from "../domain/helpers.ts";
import { testLog, tmpDir } from "./fakes.ts";

const FLEET = "apps/boutique";
const BASE = "basesha0000000";
const cartservice = buildCases(allDesired(), allLive(), BASE, "2026-12-21T10:00:00Z").find((c) => c.kind === "drift" && c.ref.name === "cartservice")!;

const FINDING: Finding = {
  verdict: "KEEP",
  intent: "raise cartservice memory limit to 160Mi",
  rationale: "OOMKilled before the change, none after.",
  evidenceRefs: ["event:OOMKilled 02:11:07", "pod:cartservice-abc restarts 6→6 after change"],
  by: "agent",
};

type Calls = { worktree: [string, string][]; commits: string[][]; openPr: string[][]; findPr: number };

function fakeHost(opts: { sha?: string | null; existingPr?: () => Pr | null; failOpen?: boolean } = {}): GitHostPort & { calls: Calls } {
  const calls: Calls = { worktree: [], commits: [], openPr: [], findPr: 0 };
  let opened: Pr | null = null;
  const unused = async (): Promise<never> => {
    throw new Error("not used by the surgeon");
  };
  return {
    calls,
    syncFleet: unused,
    renderDesired: unused,
    mergePr: unused,
    closePr: unused,
    prChecks: unused,
    createIssue: unused,
    worktree: async (branch, base) => {
      calls.worktree.push([branch, base]);
      return "/tmp/wt";
    },
    commitAndPush: async (dir, branch, message) => {
      calls.commits.push([dir, branch, message]);
      return opts.sha === undefined ? "abcdef1234567890" : opts.sha;
    },
    findPr: async () => {
      calls.findPr += 1;
      return opened ?? opts.existingPr?.() ?? null;
    },
    openPr: async (branch, title, body) => {
      calls.openPr.push([branch, title, body]);
      if (opts.failOpen) throw new Error("crash before the PR was recorded");
      opened = { number: 7, url: "https://example.test/pull/7", headSha: "abcdef1234567890", state: "OPEN", branch, mergeSha: null };
      return opened;
    },
  };
}

function result(over: Partial<CoderResult> = {}): CoderResult {
  return {
    ok: true,
    classification: "ok",
    summary: "Raised the memory limit to 160Mi.",
    sessionId: null,
    usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
    costUsd: null,
    resultFile: "",
    durationMs: 1,
    ...over,
  };
}

function fakeCoder(res: CoderResult = result()): CoderPort & { tasks: CoderTask[] } {
  const tasks: CoderTask[] = [];
  return {
    tasks,
    run: async (task) => {
      tasks.push(task);
      return res;
    },
  };
}

describe("fileFor / branchFor", () => {
  const ref = (kind: string, name: string): ResourceRef => ({ apiVersion: "v1", kind, namespace: "boutique", name });

  it("maps the cartservice Deployment to its file", () => {
    expect(fileFor(cartservice.ref, FLEET)).toBe("apps/boutique/cartservice.yaml");
  });

  it("maps Service and ServiceAccount to the service's file", () => {
    expect(fileFor(ref("Service", "cartservice"), FLEET)).toBe("apps/boutique/cartservice.yaml");
    expect(fileFor(ref("ServiceAccount", "cartservice"), FLEET)).toBe("apps/boutique/cartservice.yaml");
  });

  it("maps the frontend HPA to frontend-hpa.yaml", () => {
    expect(fileFor(ref("HorizontalPodAutoscaler", "frontend"), FLEET)).toBe("apps/boutique/frontend-hpa.yaml");
  });

  it("names the branch after the case", () => {
    expect(branchFor("abc123")).toBe("retcon/abc123");
  });
});

describe("codify", () => {
  let dir: string;
  let c: DriftCase;
  beforeEach(() => {
    dir = tmpDir("retcon-surgeon-");
    c = cartservice;
  });

  const deps = (githost: GitHostPort, coder: CoderPort, ledger = new EffectsLedger(join(dir, "effects.jsonl"))) => ({
    githost,
    coder,
    ledger,
    log: testLog(dir),
    fleetPath: FLEET,
    baseSha: BASE,
  });

  it("round 1: worktree from baseSha, one coder run, one push, one PR", async () => {
    const githost = fakeHost();
    const coder = fakeCoder();
    const out = await codify(c, FINDING, 1, "", deps(githost, coder));
    expect(out.status).toBe("pr-ready");
    expect(out.pr?.number).toBe(7);
    expect(out.headSha).toBe("abcdef1234567890");
    expect(out.replayed).toBe(false);
    expect(githost.calls.worktree).toEqual([[branchFor(c.caseId), BASE]]);
    expect(coder.tasks).toHaveLength(1);
    const prompt = coder.tasks[0].prompt;
    expect(prompt).toContain(FINDING.intent);
    expect(prompt).toContain("apps/boutique/cartservice.yaml");
    expect(prompt).toContain("kubectl kustomize apps/boutique");
    expect(prompt).not.toContain("{{");
    expect(prompt).not.toContain("The quality gate rejected");
    for (const ch of c.changes) expect(prompt).toContain(`${ch.path}: `);
    expect(prompt).toContain(JSON.stringify(c.changes[0].live));
    expect(githost.calls.commits).toHaveLength(1);
    expect(githost.calls.commits[0][2]).toBe(`Retcon: ${FINDING.intent} (case ${c.caseId}, round 1)`);
    expect(githost.calls.openPr).toHaveLength(1);
    const [, title, body] = githost.calls.openPr[0];
    expect(title).toBe(`Retcon: ${FINDING.intent}`);
    expect(body).toContain(FINDING.rationale);
    expect(body).toContain("event:OOMKilled 02:11:07");
    expect(body).toContain("| path | git | live | manager | time |");
    expect(body).toContain("Opened by Retcon. It merges only when SonarQube Cloud and validate pass on this exact commit.");
  });

  it("a crash before the PR was recorded opens no second PR and does not rerun the coder", async () => {
    const file = join(dir, "effects.jsonl");
    const crashing = fakeHost({ failOpen: true });
    const coder = fakeCoder();
    await expect(codify(c, FINDING, 1, "", deps(crashing, coder, new EffectsLedger(file)))).rejects.toThrow("crash");

    const existing: Pr = { number: 7, url: "u", headSha: "abcdef1234567890", state: "OPEN", branch: branchFor(c.caseId), mergeSha: null };
    const after = fakeHost({ existingPr: () => existing });
    const out = await codify(c, FINDING, 1, "", deps(after, coder, new EffectsLedger(file)));
    expect(out.status).toBe("pr-ready");
    expect(out.pr).toEqual(existing);
    expect(out.headSha).toBe("abcdef1234567890");
    expect(after.calls.openPr).toHaveLength(0);
    expect(coder.tasks).toHaveLength(1);
  });

  it("a finished round is replayed from the ledger", async () => {
    const file = join(dir, "effects.jsonl");
    const githost = fakeHost();
    const coder = fakeCoder();
    await codify(c, FINDING, 1, "", deps(githost, coder, new EffectsLedger(file)));
    const again = await codify(c, FINDING, 1, "", deps(githost, coder, new EffectsLedger(file)));
    expect(again.replayed).toBe(true);
    expect(again.status).toBe("pr-ready");
    expect(coder.tasks).toHaveLength(1);
    expect(githost.calls.openPr).toHaveLength(1);
  });

  it("round 2: worktree on the branch, refutation in the prompt, same PR", async () => {
    const githost = fakeHost();
    const coder = fakeCoder();
    const ledger = new EffectsLedger(join(dir, "effects.jsonl"));
    const first = await codify(c, FINDING, 1, "", deps(githost, coder, ledger));
    const second = await codify(c, FINDING, 2, "Sonar: 1 new bug in cartservice.yaml", deps(githost, coder, ledger));
    expect(githost.calls.worktree[1]).toEqual([branchFor(c.caseId), branchFor(c.caseId)]);
    const prompt = coder.tasks[1].prompt;
    expect(prompt).toContain("The quality gate rejected the previous attempt");
    expect(prompt).toContain("Sonar: 1 new bug in cartservice.yaml");
    expect(coder.tasks[1].round).toBe(2);
    expect(githost.calls.openPr).toHaveLength(1);
    expect(second.pr?.number).toBe(first.pr?.number);
    expect(second.status).toBe("pr-ready");
  });

  it("falls back to the PR head when there is nothing new to commit", async () => {
    const existing: Pr = { number: 9, url: "u", headSha: "1111111222", state: "OPEN", branch: branchFor(c.caseId), mergeSha: null };
    const githost = fakeHost({ sha: null, existingPr: () => existing });
    const out = await codify(c, FINDING, 2, "x", deps(githost, fakeCoder()));
    expect(out.status).toBe("pr-ready");
    expect(out.headSha).toBe("1111111222");
    expect(githost.calls.openPr).toHaveLength(0);
  });

  it("is no-change when nothing was committed and no PR exists", async () => {
    const githost = fakeHost({ sha: null });
    const out = await codify(c, FINDING, 1, "", deps(githost, fakeCoder()));
    expect(out).toMatchObject({ status: "no-change", pr: null, headSha: null });
    expect(githost.calls.openPr).toHaveLength(0);
  });

  it("coder failure: no commit, no PR", async () => {
    const githost = fakeHost();
    const coder = fakeCoder(result({ ok: false, classification: "timeout", summary: "" }));
    const out = await codify(c, FINDING, 1, "", deps(githost, coder));
    expect(out.status).toBe("coder-failed");
    expect(out.pr).toBeNull();
    expect(out.headSha).toBeNull();
    expect(out.coder?.classification).toBe("timeout");
    expect(githost.calls.commits).toHaveLength(0);
    expect(githost.calls.openPr).toHaveLength(0);
  });
});
