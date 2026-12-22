import { trimTrailing } from "../domain/trim.ts";
import { toGate, toIssue, toRule } from "../domain/sonar.ts";
import type { GateStatus, PrAnalysis, SonarPort } from "../ports/sonar.ts";

export class SonarError extends Error {
  readonly status: number;
  readonly path: string;
  constructor(status: number, path: string) {
    super(`SonarQube Cloud request failed: HTTP ${status} ${path}`);
    this.name = "SonarError";
    this.status = status;
    this.path = path;
  }
}

type Opts = {
  host: string;
  projectKey: string;
  org?: string;
  token: string;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};
type Json = Record<string, any>;

const MAX_RETRIES = 5;
const DEFAULT_RETRY_SECONDS = 30;

export function sonarCloud(opts: Opts): SonarPort {
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const key = opts.projectKey;
  const base = trimTrailing(opts.host, (ch) => ch === "/");

  async function get(path: string): Promise<Json> {
    for (let attempt = 0; ; attempt++) {
      const res = await doFetch(`${base}${path}`, { headers: { Authorization: `Bearer ${opts.token}` } });
      if (res.status === 429 && attempt < MAX_RETRIES) {
        await sleep(retryDelayMs(res.headers.get("Retry-After")));
        continue;
      }
      if (!res.ok) throw new SonarError(res.status, path);
      return (await res.json()) as Json;
    }
  }

  async function gate(query: string): Promise<GateStatus> {
    const body = await get(`/api/qualitygates/project_status?projectKey=${enc(key)}&${query}`);
    return toGate(body.projectStatus ?? {});
  }

  return {
    async prAnalysis(pr) {
      const body = await get(`/api/project_pull_requests/list?project=${enc(key)}`);
      const entry = ((body.pullRequests as Json[] | undefined) ?? []).find((p) => p.key === String(pr));
      return entry ? toAnalysis(entry) : null;
    },
    prGate: (pr) => gate(`pullRequest=${pr}`),
    async prIssues(pr) {
      const body = await get(
        `/api/issues/search?componentKeys=${enc(key)}&pullRequest=${pr}&issueStatuses=OPEN,CONFIRMED&ps=500`,
      );
      return ((body.issues as Json[] | undefined) ?? []).map(toIssue);
    },
    branchGate: (branch) => gate(`branch=${enc(branch)}`),
    async rule(ruleKey) {
      const org = opts.org ? `&organization=${enc(opts.org)}` : "";
      const body = await get(`/api/rules/show?key=${enc(ruleKey)}${org}`);
      return toRule((body.rule as Json | undefined) ?? { key: ruleKey }, "rest");
    },
    dashboardUrl: (pr) => `https://sonarcloud.io/summary/new_code?id=${enc(key)}&pullRequest=${pr}`,
  };
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function retryDelayMs(header: string | null): number {
  const seconds = header === null ? Number.NaN : Number(header);
  return (Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_RETRY_SECONDS) * 1000;
}

function toAnalysis(entry: Json): PrAnalysis {
  const status = entry.status?.qualityGateStatus;
  return {
    commitSha: String(entry.commit?.sha ?? ""),
    analysisDate: String(entry.analysisDate ?? ""),
    gate: status === "OK" || status === "ERROR" ? status : "NONE",
  };
}
