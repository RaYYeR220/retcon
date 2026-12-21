export type SonarIssue = { key: string; rule: string; severity: string; message: string; component: string; line: number | null };
export type PrAnalysis = { commitSha: string; analysisDate: string; gate: "OK" | "ERROR" | "NONE" };
export type GateCondition = { metric: string; status: string; actual: string | null; threshold: string | null };
export type GateStatus = { status: string; conditions: GateCondition[] };

export interface SonarPort {
  prAnalysis(pr: number): Promise<PrAnalysis | null>;
  prGate(pr: number): Promise<GateStatus>;
  prIssues(pr: number): Promise<SonarIssue[]>;
  branchGate(branch: string): Promise<GateStatus>;
  dashboardUrl(pr: number): string;
}
