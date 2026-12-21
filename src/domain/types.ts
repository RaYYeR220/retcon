export type Verdict = "KEEP" | "KEEP_CLEAN" | "REVERT" | "IGNORE" | "ESCALATE";
export type ResourceRef = { apiVersion: string; kind: string; namespace: string; name: string };
export type FieldChange = { path: string; desired: unknown; live: unknown; change: "changed" | "added" | "removed"; manager: string | null; operation: string | null; subresource: string | null; time: string | null };
export type DriftCase = { caseId: string; ref: ResourceRef; changes: FieldChange[]; kind: "drift" | "missing" | "extra"; gitSha: string; firstSeen: string; lastSeen: string };
