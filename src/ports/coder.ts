export type CoderTask = { dir: string; prompt: string; caseId: string; round: number };
export type CoderResult = {
  ok: boolean;
  classification: string;
  summary: string;
  sessionId: string | null;
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number };
  costUsd: number | null;
  resultFile: string;
  durationMs: number;
};
export interface CoderPort {
  run(task: CoderTask): Promise<CoderResult>;
}
