export type SonarIssue = { key: string; rule: string; severity: string; message: string; component: string; line: number | null };
export type PrAnalysis = { commitSha: string; analysisDate: string; gate: "OK" | "ERROR" | "NONE" };
export type GateCondition = { metric: string; status: string; actual: string | null; threshold: string | null };
export type GateStatus = { status: string; conditions: GateCondition[] };

export type SonarRule = {
  key: string;
  name: string;
  severity: string;
  type: string;
  /** The "Why is this an issue?" section as plain text, at most 600 characters. */
  why: string;
  /** Which road the answer came by; absent when the port does not say. */
  source?: "mcp" | "rest";
};

export interface SonarPort {
  prAnalysis(pr: number): Promise<PrAnalysis | null>;
  prGate(pr: number): Promise<GateStatus>;
  prIssues(pr: number): Promise<SonarIssue[]>;
  branchGate(branch: string): Promise<GateStatus>;
  rule(key: string): Promise<SonarRule>;
  dashboardUrl(pr: number): string;
}
