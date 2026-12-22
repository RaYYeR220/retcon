import { existsSync, readFileSync } from "node:fs";

export type RetconConfig = {
  fleet: { repo: string; dir: string; path: string; branch: string };
  namespaces: string[];
  argo: { namespace: string; app: string };
  sonar: { host: string; mcpUrl: string; org: string; projectKey: string };
  models: { baseUrl: string; agent: string };
  tirion: { bin: string; model: string | null; maxModelRequests: number; timeoutSec: number };
  budgetUsdPerNight: number;
  tickSeconds: number;
  runsDir: string;
};

export class ConfigError extends Error {
  field: string;

  constructor(field: string, message: string) {
    super(`${field}: ${message}`);
    this.name = "ConfigError";
    this.field = field;
  }
}

export const DEFAULTS: RetconConfig = {
  fleet: { repo: "", dir: ".retcon/fleet", path: "apps/boutique", branch: "main" },
  namespaces: ["boutique"],
  argo: { namespace: "argocd", app: "boutique" },
  sonar: { host: "https://sonarcloud.io", mcpUrl: "https://api.sonarcloud.io/mcp", org: "", projectKey: "" },
  models: { baseUrl: "https://inference-api.nousresearch.com/v1", agent: "anthropic/claude-sonnet-5.5" },
  tirion: { bin: "tirion", model: null, maxModelRequests: 40, timeoutSec: 900 },
  budgetUsdPerNight: 8,
  tickSeconds: 300,
  runsDir: "runs",
};

type Obj = Record<string, unknown>;

function isPlainObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) {
    return over === undefined ? structuredClone(base) : over;
  }
  const out: Obj = {};
  for (const key of new Set([...Object.keys(base), ...Object.keys(over)])) {
    out[key] = deepMerge(base[key], over[key]);
  }
  return out;
}

function readConfigFile(path: string): Obj {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError("config", `cannot parse ${path}: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new ConfigError("config", `${path} must contain a JSON object`);
  }
  return parsed;
}

function envNumber(field: string, raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value)) {
    throw new ConfigError(field, `expected a number, got "${raw}"`);
  }
  return value;
}

function applyEnv(cfg: RetconConfig, env: NodeJS.ProcessEnv): void {
  const text = (name: string): string | undefined => {
    const value = env[name];
    return value === undefined || value === "" ? undefined : value;
  };
  cfg.fleet.repo = text("RETCON_FLEET_REPO") ?? cfg.fleet.repo;
  cfg.sonar.org = text("RETCON_SONAR_ORG") ?? cfg.sonar.org;
  cfg.sonar.projectKey = text("RETCON_SONAR_PROJECT") ?? cfg.sonar.projectKey;
  cfg.tirion.bin = text("RETCON_TIRION_BIN") ?? cfg.tirion.bin;
  cfg.models.agent = text("RETCON_AGENT_MODEL") ?? cfg.models.agent;
  const budget = text("RETCON_BUDGET_USD");
  if (budget !== undefined) cfg.budgetUsdPerNight = envNumber("budgetUsdPerNight", budget);
  const tick = text("RETCON_TICK_SECONDS");
  if (tick !== undefined) cfg.tickSeconds = envNumber("tickSeconds", tick);
}

function requireText(field: string, value: unknown): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigError(field, "is required");
  }
}

function requirePositive(field: string, value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ConfigError(field, "must be a positive number");
  }
}

function validate(cfg: RetconConfig): void {
  requireText("fleet.repo", cfg.fleet.repo);
  if (!/^[^/\s]+\/[^/\s]+$/.test(cfg.fleet.repo)) {
    throw new ConfigError("fleet.repo", `expected owner/name, got "${cfg.fleet.repo}"`);
  }
  requireText("sonar.org", cfg.sonar.org);
  requireText("sonar.projectKey", cfg.sonar.projectKey);
  requirePositive("budgetUsdPerNight", cfg.budgetUsdPerNight);
  requirePositive("tickSeconds", cfg.tickSeconds);
  requirePositive("tirion.maxModelRequests", cfg.tirion.maxModelRequests);
  requirePositive("tirion.timeoutSec", cfg.tirion.timeoutSec);
}

export function loadConfig(
  path = "retcon.config.json",
  env: NodeJS.ProcessEnv = process.env,
): RetconConfig {
  const cfg = deepMerge(DEFAULTS, readConfigFile(path)) as RetconConfig;
  applyEnv(cfg, env);
  validate(cfg);
  return cfg;
}
