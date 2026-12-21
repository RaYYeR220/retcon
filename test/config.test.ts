import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULTS, loadConfig } from "../src/config.ts";

const REQUIRED = {
  fleet: { repo: "RaYYeR220/retcon-fleet" },
  sonar: { org: "rayyer220", projectKey: "RaYYeR220_retcon-fleet" },
};

const REQUIRED_ENV = {
  RETCON_FLEET_REPO: "RaYYeR220/retcon-fleet",
  RETCON_SONAR_ORG: "rayyer220",
  RETCON_SONAR_PROJECT: "RaYYeR220_retcon-fleet",
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "retcon-config-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(value: unknown): string {
  const file = join(dir, "retcon.config.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}

function fieldOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof ConfigError ? err.field : `unexpected: ${String(err)}`;
  }
  return undefined;
}

describe("loadConfig", () => {
  it("merges the file over defaults", () => {
    const cfg = loadConfig(writeConfig(REQUIRED), {});
    expect(cfg.tickSeconds).toBe(300);
    expect(cfg.fleet.path).toBe("apps/boutique");
    expect(cfg.fleet.repo).toBe("RaYYeR220/retcon-fleet");
    expect(cfg.tirion.model).toBeNull();
  });

  it("does not mutate DEFAULTS", () => {
    loadConfig(writeConfig(REQUIRED), { RETCON_BUDGET_USD: "1" });
    expect(DEFAULTS.fleet.repo).toBe("");
    expect(DEFAULTS.budgetUsdPerNight).toBe(8);
  });

  it("throws ConfigError naming fleet.repo when it is missing", () => {
    const file = writeConfig({ sonar: REQUIRED.sonar });
    expect(fieldOf(() => loadConfig(file, {}))).toBe("fleet.repo");
  });

  it("rejects fleet.repo that is not owner/name", () => {
    const file = writeConfig({ ...REQUIRED, fleet: { repo: "nonsense" } });
    expect(fieldOf(() => loadConfig(file, {}))).toBe("fleet.repo");
  });

  it("requires sonar.org and sonar.projectKey", () => {
    const noOrg = writeConfig({ fleet: REQUIRED.fleet, sonar: { projectKey: "k" } });
    expect(fieldOf(() => loadConfig(noOrg, {}))).toBe("sonar.org");
    const noKey = writeConfig({ fleet: REQUIRED.fleet, sonar: { org: "o" } });
    expect(fieldOf(() => loadConfig(noKey, {}))).toBe("sonar.projectKey");
  });

  it("applies RETCON_BUDGET_USD as a number", () => {
    const cfg = loadConfig(writeConfig(REQUIRED), { RETCON_BUDGET_USD: "3" });
    expect(cfg.budgetUsdPerNight).toBe(3);
  });

  it("rejects a non-numeric RETCON_TICK_SECONDS", () => {
    const file = writeConfig(REQUIRED);
    expect(fieldOf(() => loadConfig(file, { RETCON_TICK_SECONDS: "abc" }))).toBe("tickSeconds");
  });

  it("rejects non-positive numbers", () => {
    const file = writeConfig(REQUIRED);
    expect(fieldOf(() => loadConfig(file, { RETCON_BUDGET_USD: "0" }))).toBe("budgetUsdPerNight");
    const bad = writeConfig({ ...REQUIRED, tirion: { timeoutSec: -1 } });
    expect(fieldOf(() => loadConfig(bad, {}))).toBe("tirion.timeoutSec");
  });

  it("works without a config file when env supplies the required values", () => {
    const cfg = loadConfig(join(dir, "missing.json"), REQUIRED_ENV);
    expect(cfg.fleet.repo).toBe("RaYYeR220/retcon-fleet");
    expect(cfg.sonar.org).toBe("rayyer220");
    expect(cfg.sonar.projectKey).toBe("RaYYeR220_retcon-fleet");
    expect(cfg.namespaces).toEqual(["boutique"]);
  });

  it("applies the remaining env overrides", () => {
    const cfg = loadConfig(join(dir, "missing.json"), {
      ...REQUIRED_ENV,
      RETCON_TICK_SECONDS: "60",
      RETCON_TIRION_BIN: "/opt/tirion",
      RETCON_AGENT_MODEL: "some/model",
    });
    expect(cfg.tickSeconds).toBe(60);
    expect(cfg.tirion.bin).toBe("/opt/tirion");
    expect(cfg.models.agent).toBe("some/model");
  });

  it("ignores empty env values", () => {
    const cfg = loadConfig(writeConfig(REQUIRED), { RETCON_TICK_SECONDS: "" });
    expect(cfg.tickSeconds).toBe(300);
  });

  it("reports malformed JSON as a ConfigError", () => {
    const file = join(dir, "bad.json");
    writeFileSync(file, "{ nope");
    expect(fieldOf(() => loadConfig(file, REQUIRED_ENV))).toBe("config");
  });

  it("rejects a config file that is not a JSON object", () => {
    expect(fieldOf(() => loadConfig(writeConfig([1, 2]), REQUIRED_ENV))).toBe("config");
  });
});
