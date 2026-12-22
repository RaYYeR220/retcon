import { describe, expect, it } from "vitest";
import { sonarHybrid } from "../../src/adapters/sonar-hybrid.ts";
import { ALLOWED_TOOLS, callAllowed, McpToolRefused, sonarMcp } from "../../src/adapters/sonar-mcp.ts";
import type { McpLikeClient } from "../../src/adapters/sonar-mcp.ts";
import { sonarCloud } from "../../src/adapters/sonarcloud.ts";
import type { SonarPort } from "../../src/ports/sonar.ts";

const RULE_TEXT = JSON.stringify({
  key: "kubernetes:S6864",
  name: "Memory limits should be enforced",
  severity: "MAJOR",
  type: "VULNERABILITY",
  htmlDesc: "<h2>Why is this an issue?</h2><p>Without a <code>limit</code>, a container can use <b>all</b> the memory&nbsp;of a node &amp; starve others.</p><h2>How to fix it</h2><p>Set a limit.</p>",
});
const GATE_TEXT = JSON.stringify({ status: "ERROR", conditions: [{ metricKey: "new_violations", status: "ERROR", errorThreshold: "0", actualValue: "2" }, { metricKey: "new_coverage", status: "OK" }] });
const ISSUES_TEXT = JSON.stringify({
  issues: [
    {
      key: "AaKZ6QerdACXL0kDLWBE",
      rule: "typescript:S7737",
      project: "RaYYeR220_retcon",
      component: "RaYYeR220_retcon:src/crew/gatekeeper.ts",
      severity: "MINOR",
      status: "CLOSED",
      message: "Do not use an object literal as default for parameter `opts`.",
      textRange: { startLine: 104, endLine: 104 },
    },
    { key: "i2", rule: "kubernetes:S6864", project: "proj", component: "proj:b.yaml", severity: "MAJOR", status: "OPEN", message: "no range" },
  ],
  paging: { pageIndex: 1, pageSize: 2, total: 12 },
});

type Call = { name: string; args: Record<string, unknown> };

function fakeClient(texts: Record<string, string>, schema: Record<string, string[]> = {}) {
  const calls: Call[] = [];
  const state = { listed: 0, closed: 0 };
  const client: McpLikeClient = {
    async listTools() {
      state.listed++;
      return Object.entries(schema).map(([name, props]) => ({ name, inputSchema: { properties: Object.fromEntries(props.map((p) => [p, {}])) } }));
    },
    async callTool(name, args) {
      calls.push({ name, args });
      return { content: [{ type: "text", text: texts[name] ?? "{}" }] };
    },
    async close() {
      state.closed++;
    },
  };
  return { client, calls, state };
}

const base = { url: "https://mcp.test/mcp", token: "t", org: "o", projectKey: "proj" };

describe("sonarMcp", () => {
  it("parses show_rule into a rule with a plain-text why", async () => {
    const f = fakeClient({ show_rule: RULE_TEXT });
    const rule = await sonarMcp({ ...base, client: f.client }).rule("kubernetes:S6864");
    expect(rule).toEqual({
      key: "kubernetes:S6864",
      name: "Memory limits should be enforced",
      severity: "MAJOR",
      type: "VULNERABILITY",
      why: "Without a limit, a container can use all the memory of a node & starve others.",
      source: "mcp",
    });
    expect(f.calls).toEqual([{ name: "show_rule", args: { key: "kubernetes:S6864" } }]);
  });

  it("cuts a long why to 600 characters", async () => {
    const long = JSON.stringify({ key: "k", name: "n", htmlDesc: `<h2>Why is this an issue?</h2><p>${"word ".repeat(300)}</p>` });
    const rule = await sonarMcp({ ...base, client: fakeClient({ show_rule: long }).client }).rule("k");
    expect(rule.why.length).toBeLessThanOrEqual(600);
    expect(rule.why.endsWith("…")).toBe(true);
  });

  it("reads the quality gate and uses the pullRequest argument the schema names", async () => {
    const f = fakeClient({ get_project_quality_gate_status: GATE_TEXT }, { get_project_quality_gate_status: ["projectKey", "pullRequest"] });
    const gate = await sonarMcp({ ...base, client: f.client }).prGate(1);
    expect(gate).toEqual({
      status: "ERROR",
      conditions: [
        { metric: "new_violations", status: "ERROR", actual: "2", threshold: "0" },
        { metric: "new_coverage", status: "OK", actual: null, threshold: null },
      ],
    });
    expect(f.calls[0]).toEqual({ name: "get_project_quality_gate_status", args: { projectKey: "proj", pullRequest: "1" } });
  });

  it("searches issues with the tool's real input schema and maps the real payload", async () => {
    const f = fakeClient({ search_sonar_issues_in_projects: ISSUES_TEXT });
    const issues = await sonarMcp({ ...base, client: f.client }).prIssues(4);
    expect(issues).toEqual([
      {
        key: "AaKZ6QerdACXL0kDLWBE",
        rule: "typescript:S7737",
        severity: "MINOR",
        message: "Do not use an object literal as default for parameter `opts`.",
        component: "RaYYeR220_retcon:src/crew/gatekeeper.ts",
        line: 104,
      },
      { key: "i2", rule: "kubernetes:S6864", severity: "MAJOR", message: "no range", component: "proj:b.yaml", line: null },
    ]);
    expect(f.calls).toEqual([
      { name: "search_sonar_issues_in_projects", args: { projectKeys: ["proj"], pullRequest: "4", issueStatuses: ["OPEN", "CONFIRMED"], pageSize: 500 } },
    ]);
    expect(f.state.listed).toBe(0);
  });

  it("lists the tools once", async () => {
    const f = fakeClient({ get_project_quality_gate_status: GATE_TEXT }, { get_project_quality_gate_status: ["projectKey", "pullRequest"] });
    const mcp = sonarMcp({ ...base, client: f.client });
    await mcp.prGate(1);
    await mcp.prGate(2);
    expect(f.state.listed).toBe(1);
  });

  it("only ever calls the three allowed tools", async () => {
    const f = fakeClient({});
    await sonarMcp({ ...base, client: f.client }).rule("k");
    await sonarMcp({ ...base, client: f.client }).prGate(1);
    await sonarMcp({ ...base, client: f.client }).prIssues(1);
    expect(new Set(f.calls.map((c) => c.name))).toEqual(new Set(["show_rule", "get_project_quality_gate_status", "search_sonar_issues_in_projects"]));
  });

  it("throws on a tool error, a missing text payload and a non-JSON payload", async () => {
    const bad = (result: object): McpLikeClient => ({ ...fakeClient({}).client, callTool: async () => result });
    await expect(sonarMcp({ ...base, client: bad({ content: [], isError: false }) }).rule("k")).rejects.toThrow(/no text/);
    await expect(sonarMcp({ ...base, client: bad({ content: [{ type: "text", text: "nope" }], isError: true }) }).rule("k")).rejects.toThrow(/failed: nope/);
    await expect(sonarMcp({ ...base, client: bad({ content: [{ type: "text", text: "not json" }] }) }).rule("k")).rejects.toThrow();
    await expect(sonarMcp({ ...base, client: bad({ content: [{ type: "text", text: "3" }] }) }).rule("k")).rejects.toThrow(/non-object/);
  });

  it("closes the client", async () => {
    const f = fakeClient({});
    await sonarMcp({ ...base, client: f.client }).close();
    expect(f.state.closed).toBe(1);
  });
});

describe("the allowlist", () => {
  it("refuses change_sonar_issue_status when something asks for it", async () => {
    const f = fakeClient({});
    for (const tool of ["change_sonar_issue_status", "list_organizations", ""]) {
      await expect(callAllowed(f.client, tool, {})).rejects.toBeInstanceOf(McpToolRefused);
    }
    expect(f.calls).toEqual([]);
    expect(ALLOWED_TOOLS).toEqual(["get_project_quality_gate_status", "search_sonar_issues_in_projects", "show_rule"]);
    await callAllowed(f.client, "show_rule", { key: "k" });
    expect(f.calls).toHaveLength(1);
  });
});

function fakeRest(overrides: Partial<SonarPort> = {}): SonarPort {
  return {
    prAnalysis: async () => ({ commitSha: "abc", analysisDate: "d", gate: "OK" }),
    prGate: async () => ({ status: "REST", conditions: [] }),
    prIssues: async () => [],
    branchGate: async () => ({ status: "REST-BRANCH", conditions: [] }),
    rule: async (key) => ({ key, name: "rest", severity: "", type: "", why: "w", source: "rest" }),
    dashboardUrl: (n) => `dash/${n}`,
    ...overrides,
  };
}

describe("sonarHybrid", () => {
  it("answers the gate, issues and rules through MCP and keeps the rest on REST", async () => {
    const f = fakeClient({ get_project_quality_gate_status: GATE_TEXT, search_sonar_issues_in_projects: ISSUES_TEXT, show_rule: RULE_TEXT });
    const hybrid = sonarHybrid(fakeRest(), sonarMcp({ ...base, client: f.client }));
    expect((await hybrid.prGate(1)).status).toBe("ERROR");
    expect(hybrid.lastSource()).toBe("mcp");
    expect(await hybrid.prIssues(1)).toHaveLength(2);
    expect((await hybrid.rule("kubernetes:S6864")).source).toBe("mcp");
    expect((await hybrid.prAnalysis(1))?.commitSha).toBe("abc");
    expect((await hybrid.branchGate("main")).status).toBe("REST-BRANCH");
    expect(hybrid.dashboardUrl(3)).toBe("dash/3");
    await hybrid.close();
    expect(f.state.closed).toBe(1);
  });

  it("falls back to REST on any MCP error", async () => {
    const failing: McpLikeClient = { ...fakeClient({}).client, callTool: async () => Promise.reject(new Error("mcp down")) };
    const hybrid = sonarHybrid(fakeRest(), sonarMcp({ ...base, client: failing }));
    expect((await hybrid.prGate(1)).status).toBe("REST");
    expect(hybrid.lastSource()).toBe("rest");
    expect(await hybrid.prIssues(1)).toEqual([]);
    expect((await hybrid.rule("k")).source).toBe("rest");
  });

  it("takes the rule from the REST adapter's rules/show when MCP fails", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify({ rule: { key: "k", name: "N", severity: "MAJOR", type: "BUG", htmlDesc: "<h2>Why is this an issue?</h2><p>Because.</p>" } }));
    }) as unknown as typeof fetch;
    const rest = sonarCloud({ host: "https://sonarcloud.io", org: "my org", projectKey: "p", token: "t", fetchImpl });
    const failing: McpLikeClient = { ...fakeClient({}).client, callTool: async () => Promise.reject(new Error("x")) };
    const rule = await sonarHybrid(rest, sonarMcp({ ...base, client: failing })).rule("k");
    expect(rule).toEqual({ key: "k", name: "N", severity: "MAJOR", type: "BUG", why: "Because.", source: "rest" });
    expect(urls).toEqual(["https://sonarcloud.io/api/rules/show?key=k&organization=my%20org"]);
  });
});
