import { McpHttpClient } from "@future-agi/omega-core";
import { toGate, toIssue, toRule } from "../domain/sonar.ts";
import type { GateStatus, SonarIssue, SonarPort, SonarRule } from "../ports/sonar.ts";

/** The part of an MCP client this adapter needs; Omega's `McpHttpClient` satisfies it. */
export type McpLikeClient = {
  listTools(): Promise<{ name: string; inputSchema?: unknown }[]>;
  callTool(name: string, args: Record<string, any>): Promise<{ content?: unknown[]; isError?: boolean }>;
  close(): Promise<void>;
};

export type SonarMcp = Pick<SonarPort, "prGate" | "prIssues" | "rule"> & { close(): Promise<void> };

export type SonarMcpOptions = { url: string; token: string; org: string; projectKey: string; client?: McpLikeClient };

/** The only tools this adapter may call; anything else is refused before it is sent. */
export const ALLOWED_TOOLS: readonly string[] = ["get_project_quality_gate_status", "search_sonar_issues_in_projects", "show_rule"];

export class McpToolRefused extends Error {
  readonly tool: string;
  constructor(tool: string) {
    super(`SonarQube MCP tool "${tool}" is not on the allowlist (${ALLOWED_TOOLS.join(", ")})`);
    this.name = "McpToolRefused";
    this.tool = tool;
  }
}

type Json = Record<string, any>;

/** Send a tool call, but only for an allowed tool: anything else throws before the client is touched. */
export async function callAllowed(client: McpLikeClient, tool: string, args: Json): Promise<{ content?: unknown[]; isError?: boolean }> {
  if (!ALLOWED_TOOLS.includes(tool)) throw new McpToolRefused(tool);
  return client.callTool(tool, args);
}

function connect(opts: SonarMcpOptions): McpLikeClient {
  return new McpHttpClient({
    url: opts.url,
    authToken: opts.token,
    headers: { SONARQUBE_ORG: opts.org, SONARQUBE_TOOLSETS: "rules,quality-gates,issues,projects", SONARQUBE_READ_ONLY: "true" },
    requestTimeoutMs: 30_000,
  }) as unknown as McpLikeClient;
}

/** The JSON object a tool answered with in `content[0].text`. */
function payloadOf(tool: string, result: { content?: unknown[]; isError?: boolean }): Json {
  const text = (result.content?.[0] as { text?: unknown } | undefined)?.text;
  if (typeof text !== "string") throw new Error(`SonarQube MCP ${tool} returned no text content`);
  if (result.isError) throw new Error(`SonarQube MCP ${tool} failed: ${text.slice(0, 200)}`);
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) throw new Error(`SonarQube MCP ${tool} returned a non-object payload`);
  return parsed as Json;
}

function propertiesOf(schema: unknown): string[] {
  const props = (schema as { properties?: unknown } | undefined)?.properties;
  return typeof props === "object" && props !== null ? Object.keys(props) : [];
}

export function sonarMcp(opts: SonarMcpOptions): SonarMcp {
  const client = opts.client ?? connect(opts);
  let tools: Promise<Map<string, string[]>> | null = null;

  async function call(tool: string, args: Json): Promise<Json> {
    return payloadOf(tool, await callAllowed(client, tool, args));
  }

  async function argNames(tool: string): Promise<string[]> {
    tools ??= client.listTools().then((list) => new Map(list.map((t) => [t.name, propertiesOf(t.inputSchema)])));
    return (await tools).get(tool) ?? [];
  }

  /** The tool's own name for the pull request argument, read from its input schema: `pullRequestId` or `pullRequest`. */
  async function prArg(tool: string, preferred: string): Promise<string> {
    const names = await argNames(tool);
    return [preferred, "pullRequestId", "pullRequest"].find((n) => names.includes(n)) ?? preferred;
  }

  return {
    async prGate(pr): Promise<GateStatus> {
      const arg = await prArg("get_project_quality_gate_status", "pullRequest");
      const body = await call("get_project_quality_gate_status", { projectKey: opts.projectKey, [arg]: String(pr) });
      return toGate(body.projectStatus ?? body);
    },
    async prIssues(pr): Promise<SonarIssue[]> {
      const body = await call("search_sonar_issues_in_projects", { projectKeys: [opts.projectKey], pullRequest: String(pr), issueStatuses: ["OPEN", "CONFIRMED"], pageSize: 500 });
      return ((body.issues as Json[] | undefined) ?? []).map(toIssue);
    },
    async rule(key): Promise<SonarRule> {
      const body = await call("show_rule", { key });
      return toRule((body.rule as Json | undefined) ?? body, "mcp");
    },
    close: () => client.close(),
  };
}
