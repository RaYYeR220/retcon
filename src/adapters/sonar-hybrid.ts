import type { SonarPort } from "../ports/sonar.ts";
import type { SonarMcp } from "./sonar-mcp.ts";

export type SonarHybrid = SonarPort & { lastSource(): "mcp" | "rest" | null; close(): Promise<void> };

/** The gate, the issues and the rules come through MCP and fall back to the Web API on any MCP error; the rest stays on the Web API. */
export function sonarHybrid(rest: SonarPort, mcp: SonarMcp): SonarHybrid {
  let last: "mcp" | "rest" | null = null;

  async function viaMcp<T>(fromMcp: () => Promise<T>, fromRest: () => Promise<T>): Promise<T> {
    try {
      const value = await fromMcp();
      last = "mcp";
      return value;
    } catch {
      last = "rest";
      return fromRest();
    }
  }

  return {
    prAnalysis: (pr) => rest.prAnalysis(pr),
    prGate: (pr) => viaMcp(() => mcp.prGate(pr), () => rest.prGate(pr)),
    prIssues: (pr) => viaMcp(() => mcp.prIssues(pr), () => rest.prIssues(pr)),
    rule: (key) => viaMcp(() => mcp.rule(key), () => rest.rule(key)),
    branchGate: (branch) => rest.branchGate(branch),
    dashboardUrl: (pr) => rest.dashboardUrl(pr),
    lastSource: () => last,
    close: () => mcp.close(),
  };
}
