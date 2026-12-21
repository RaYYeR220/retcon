import { describe, expect, it } from "vitest";
import { SonarError, sonarCloud } from "../../src/adapters/sonarcloud.ts";

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

function fakeFetch(replies: Reply[]) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: init?.headers ?? {} });
    const r = replies[Math.min(calls.length - 1, replies.length - 1)];
    const status = r.status ?? 200;
    return new Response(JSON.stringify(r.body ?? {}), { status, headers: r.headers });
  }) as unknown as typeof fetch;
  const sleep = async (ms: number) => void sleeps.push(ms);
  return { fetchImpl, sleep, calls, sleeps };
}

const base = { host: "https://sonarcloud.io/", projectKey: "org_proj", token: "tok" };

describe("sonarCloud", () => {
  it("retries once after 429 honouring Retry-After, with exactly one sleep", async () => {
    const f = fakeFetch([{ status: 429, headers: { "Retry-After": "7" } }, { body: { projectStatus: { status: "OK", conditions: [] } } }]);
    const gate = await sonarCloud({ ...base, ...f }).prGate(5);
    expect(gate).toEqual({ status: "OK", conditions: [] });
    expect(f.sleeps).toEqual([7000]);
    expect(f.calls).toHaveLength(2);
  });

  it("defaults to 30s when Retry-After is missing or invalid, and gives up after 5 retries", async () => {
    const f = fakeFetch([{ status: 429, headers: { "Retry-After": "soon" } }]);
    const err = await sonarCloud({ ...base, ...f }).prGate(5).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SonarError);
    expect((err as SonarError).status).toBe(429);
    expect(f.sleeps).toEqual([30000, 30000, 30000, 30000, 30000]);
    expect(f.calls).toHaveLength(6);
  });

  it("throws SonarError with status and path on other failures", async () => {
    const f = fakeFetch([{ status: 500 }]);
    const err = await sonarCloud({ ...base, ...f }).prIssues(3).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SonarError);
    expect((err as SonarError).status).toBe(500);
    expect((err as SonarError).path).toContain("/api/issues/search");
  });

  it("sends a Bearer token and trims the host", async () => {
    const f = fakeFetch([{ body: {} }]);
    await sonarCloud({ ...base, ...f }).prAnalysis(1);
    expect(f.calls[0].headers.Authorization).toBe("Bearer tok");
    expect(f.calls[0].url).toBe("https://sonarcloud.io/api/project_pull_requests/list?project=org_proj");
  });

  it("trims a very long run of trailing slashes from the host quickly", async () => {
    const f = fakeFetch([{ body: {} }]);
    const started = Date.now();
    await sonarCloud({ ...base, ...f, host: `https://sonarcloud.io${"/".repeat(50_000)}` }).prAnalysis(1);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(f.calls[0].url).toBe("https://sonarcloud.io/api/project_pull_requests/list?project=org_proj");
  });

  it("prAnalysis returns the matching PR entry", async () => {
    const pullRequests = [
      { key: "4", commit: { sha: "no" }, status: { qualityGateStatus: "OK" } },
      { key: "5", commit: { sha: "abc" }, analysisDate: "2026-01-01T00:00:00+0000", status: { qualityGateStatus: "ERROR" } },
    ];
    const f = fakeFetch([{ body: { pullRequests } }]);
    expect(await sonarCloud({ ...base, ...f }).prAnalysis(5)).toEqual({ commitSha: "abc", analysisDate: "2026-01-01T00:00:00+0000", gate: "ERROR" });
  });

  it("prAnalysis maps odd gate statuses to NONE and unknown PRs to null", async () => {
    const f = fakeFetch([{ body: { pullRequests: [{ key: "5", commit: { sha: "a" }, analysisDate: "d", status: { qualityGateStatus: "WARN" } }] } }]);
    const s = sonarCloud({ ...base, ...f });
    expect((await s.prAnalysis(5))?.gate).toBe("NONE");
    expect(await s.prAnalysis(99)).toBeNull();
    const empty = fakeFetch([{ body: {} }]);
    expect(await sonarCloud({ ...base, ...empty }).prAnalysis(1)).toBeNull();
  });

  it("prGate maps conditions", async () => {
    const conditions = [
      { metricKey: "new_coverage", status: "ERROR", actualValue: "40.0", errorThreshold: "80" },
      { metricKey: "new_violations", status: "OK" },
    ];
    const f = fakeFetch([{ body: { projectStatus: { status: "ERROR", conditions } } }]);
    const gate = await sonarCloud({ ...base, ...f }).prGate(5);
    expect(gate.conditions).toEqual([
      { metric: "new_coverage", status: "ERROR", actual: "40.0", threshold: "80" },
      { metric: "new_violations", status: "OK", actual: null, threshold: null },
    ]);
    expect(f.calls[0].url).toBe("https://sonarcloud.io/api/qualitygates/project_status?projectKey=org_proj&pullRequest=5");
  });

  it("branchGate queries by branch and defaults the status", async () => {
    const f = fakeFetch([{ body: {} }]);
    const gate = await sonarCloud({ ...base, ...f }).branchGate("main/x");
    expect(gate).toEqual({ status: "NONE", conditions: [] });
    expect(f.calls[0].url).toContain("branch=main%2Fx");
  });

  it("prIssues maps fields and falls back to impacts severity", async () => {
    const issues = [
      { key: "k1", rule: "ts:S1", severity: "MAJOR", message: "m", component: "p:src/a.ts", line: 12 },
      { key: "k2", rule: "ts:S2", impacts: [{ severity: "HIGH" }], message: "n", component: "p:src/b.ts" },
      { key: "k3", rule: "ts:S3", message: "o", component: "p:c" },
    ];
    const f = fakeFetch([{ body: { issues } }]);
    const out = await sonarCloud({ ...base, ...f }).prIssues(5);
    expect(out).toEqual([
      { key: "k1", rule: "ts:S1", severity: "MAJOR", message: "m", component: "p:src/a.ts", line: 12 },
      { key: "k2", rule: "ts:S2", severity: "HIGH", message: "n", component: "p:src/b.ts", line: null },
      { key: "k3", rule: "ts:S3", severity: "", message: "o", component: "p:c", line: null },
    ]);
    expect(f.calls[0].url).toBe("https://sonarcloud.io/api/issues/search?componentKeys=org_proj&pullRequest=5&issueStatuses=OPEN,CONFIRMED&ps=500");
  });

  it("prIssues tolerates a missing issues array", async () => {
    const f = fakeFetch([{ body: {} }]);
    expect(await sonarCloud({ ...base, ...f }).prIssues(5)).toEqual([]);
  });

  it("dashboardUrl points at the PR summary", () => {
    expect(sonarCloud(base).dashboardUrl(9)).toBe("https://sonarcloud.io/summary/new_code?id=org_proj&pullRequest=9");
  });

  it("uses global fetch and a real timer sleep by default", async () => {
    const original = globalThis.fetch;
    let n = 0;
    globalThis.fetch = (async () => new Response("{}", n++ === 0 ? { status: 429, headers: { "Retry-After": "0" } } : { status: 200 })) as typeof fetch;
    try {
      expect(await sonarCloud(base).prAnalysis(1)).toBeNull();
      expect(n).toBe(2);
    } finally {
      globalThis.fetch = original;
    }
  });
});
