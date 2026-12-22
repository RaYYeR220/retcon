#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { closeFutureAgiTracing } from "@future-agi/omega-core";
import { loadConfig } from "./config.ts";
import type { RetconConfig } from "./config.ts";
import { CaseMailbox } from "./crew/mailbox.ts";
import { planShift, runNight, settleCase, tickOnce } from "./crew/night.ts";
import type { NightDeps } from "./crew/night.ts";
import { formatStatus, nightStatus } from "./crew/status.ts";
import { nightId, RunLog } from "./durability/runlog.ts";
import { endOfNight } from "./crew/editor.ts";
import { liveDeps, recordedWindow, replayDeps, replayReport, reportDeps } from "./wiring.ts";
import type { ReplayOptions } from "./wiring.ts";
import { loadRecords } from "./adapters/record.ts";
import { latestFixtures, serveDemo } from "./demo/server.ts";

const COMMANDS: Record<string, string> = {
  night: "run a live night shift [--until HH:MM] [--config path] [--runs-dir dir] [--night id]",
  tick: "run one watch tick and print the cases [--config path]",
  case: "run one delivered case to the end: case <caseId> [--config path]",
  replay: "replay a recorded night: replay <callsFile> [--speed 600] [--pace-idle n] [--pace-work n] [--runs-dir dir] [--night id]",
  report: "write the end-of-night report [--night id] [--no-publish]",
  status: "print the night's summary [--night id] [--runs-dir dir]",
  oncall: "play the on-call engineer that makes drift",
  demo: "serve the judge demo: pull the plug on a replayed night [--port 8080] [--fixtures fixtures/night-<date>]",
};

function usage(): string {
  const lines = ["Usage: retcon <command>", "", "Commands:"];
  for (const [name, text] of Object.entries(COMMANDS)) lines.push(`  ${name.padEnd(8)}${text}`);
  return lines.join("\n");
}

const OPTIONS = {
  until: { type: "string" },
  config: { type: "string" },
  night: { type: "string" },
  speed: { type: "string" },
  pace: { type: "string" },
  "pace-idle": { type: "string" },
  "pace-work": { type: "string" },
  "runs-dir": { type: "string" },
  port: { type: "string" },
  fixtures: { type: "string" },
  "no-publish": { type: "boolean" },
} as const;

function parse(argv: string[]) {
  return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
}

function config(values: ReturnType<typeof parse>["values"]): RetconConfig {
  const cfg = loadConfig(values.config);
  if (values["runs-dir"] !== undefined) cfg.runsDir = values["runs-dir"];
  return cfg;
}

async function report(cfg: RetconConfig, night: string, publish: boolean): Promise<number> {
  const done = await endOfNight(night, reportDeps(cfg, night, publish));
  console.log(done.issueUrl ? `report for ${night}: ${done.issueUrl}` : `report for ${night} written`);
  return 0;
}

async function shutdown(deps: NightDeps): Promise<void> {
  deps.store.close();
  await deps.close?.().catch(() => undefined);
  await closeFutureAgiTracing();
}

async function nightCommand(argv: string[]): Promise<number> {
  const { values } = parse(argv);
  const cfg = config(values);
  const now = new Date();
  const night = values.night ?? nightId(now);
  const plan = planShift(now, values.until ?? "07:00");
  if ("over" in plan) {
    new RunLog(path.join(cfg.runsDir, night), night).line("system", plan.over);
    console.log(plan.over);
    return 0;
  }
  const { until } = plan;
  const deps = await liveDeps(cfg, night);
  deps.onNightEnd = (id) => report(cfg, id, true).then(() => undefined);
  try {
    const done = await runNight({ until, tickSeconds: cfg.tickSeconds, leaseMs: 30 * 60_000, night }, deps);
    console.log(`night ${done.night}: ${done.outcomes.length} case(s) settled`);
    return 0;
  } finally {
    await shutdown(deps);
  }
}

async function tickCommand(argv: string[]): Promise<number> {
  const { values } = parse(argv);
  const cfg = config(values);
  const deps = await liveDeps(cfg, values.night ?? nightId(new Date()));
  try {
    const sessionId = await deps.mailbox.open(values.night ?? nightId(new Date()));
    const result = await tickOnce(deps, sessionId);
    console.log(`${result.cases.length} open case(s) @ ${result.gitSha.slice(0, 7)}; ${result.delivered.length} new`);
    for (const c of result.cases) console.log(`  ${c.caseId}  ${c.kind}  ${c.ref.kind}/${c.ref.name}`);
    return 0;
  } finally {
    await shutdown(deps);
  }
}

async function caseCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv);
  const caseId = positionals[0];
  if (!caseId) {
    console.error("case: expected a case id");
    return 2;
  }
  const night = values.night ?? nightId(new Date());
  const deps = await liveDeps(config(values), night);
  try {
    const sessionId = await deps.mailbox.open(night);
    const [c, deliveryId] = await Promise.all([deps.mailbox.caseById(sessionId, caseId), deps.mailbox.deliveryOf(sessionId, caseId)]);
    if (!c || !deliveryId) {
      console.error(`case: ${caseId} was not delivered on night ${night}`);
      return 1;
    }
    const outcome = await settleCase(deps, deliveryId, c);
    console.log(outcome ? `${caseId}: ${outcome.finalAction}` : `${caseId}: failed`);
    return outcome ? 0 : 1;
  } finally {
    await shutdown(deps);
  }
}

function paceOptions(values: ReturnType<typeof parse>["values"]): Pick<ReplayOptions, "pace" | "paceIdle" | "paceWork"> {
  const out: Pick<ReplayOptions, "pace" | "paceIdle" | "paceWork"> = {};
  if (values.pace !== undefined) out.pace = Number(values.pace);
  if (values["pace-idle"] !== undefined) out.paceIdle = Number(values["pace-idle"]);
  if (values["pace-work"] !== undefined) out.paceWork = Number(values["pace-work"]);
  return out;
}

async function replayCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parse(argv);
  const callsFile = positionals[0];
  if (!callsFile) {
    console.error("replay: expected a calls file");
    return 2;
  }
  const cfg = config(values);
  const window = recordedWindow(loadRecords(callsFile));
  const night = values.night ?? nightId(window.start);
  const speed = Number(values.speed ?? 600);
  const dir = values["runs-dir"];
  const deps = await replayDeps(cfg, callsFile, night, { speed, ...paceOptions(values), ...(dir === undefined ? {} : { dir }) });
  deps.onNightEnd = (id) => replayReport(deps, id);
  try {
    const until = new Date(window.end.getTime() + cfg.tickSeconds * 1000);
    const done = await runNight({ until, tickSeconds: cfg.tickSeconds, leaseMs: 30 * 60_000, night }, deps);
    console.log(`replay ${done.night}: ${done.outcomes.length} case(s) settled in ${deps.runsDir}`);
    return 0;
  } finally {
    deps.store.close();
  }
}

async function statusCommand(argv: string[]): Promise<number> {
  const { values } = parse(argv);
  const runsDir = values["runs-dir"] ?? "runs";
  const night = values.night ?? nightId(new Date());
  const mailboxFile = path.join(runsDir, night, "mailbox.json");
  let open = 0;
  if (existsSync(mailboxFile)) {
    const mailbox = new CaseMailbox(mailboxFile);
    open = await mailbox.pending(await mailbox.open(night));
  }
  console.log(formatStatus(nightStatus(runsDir, night, open)));
  return 0;
}

async function reportCommand(argv: string[]): Promise<number> {
  const { values } = parse(argv);
  return report(config(values), values.night ?? nightId(new Date()), values["no-publish"] !== true);
}

async function demoCommand(argv: string[]): Promise<number> {
  const { values } = parse(argv);
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const port = Number(values.port ?? process.env.PORT ?? 8080);
  const fixtures = values.fixtures ?? latestFixtures(repoRoot);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`demo: expected a port, got "${values.port}"`);
    return 2;
  }
  if (!fixtures || !existsSync(path.join(fixtures, "calls.jsonl"))) {
    console.error("demo: no recorded night found; pass --fixtures fixtures/night-<date>");
    return 2;
  }
  await serveDemo(port, { fixtures, repoRoot }); // the listening server keeps the process alive
  return 0;
}

const HANDLERS: Record<string, (argv: string[]) => Promise<number>> = {
  night: nightCommand,
  tick: tickCommand,
  case: caseCommand,
  replay: replayCommand,
  report: reportCommand,
  status: statusCommand,
  oncall: async (argv) => (await import("./oncall/cli.ts")).oncallCommand(argv),
  demo: demoCommand,
};

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(usage());
    return 0;
  }
  const handler = HANDLERS[command];
  if (!handler) {
    console.error(`Unknown command: ${command}\n\n${usage()}`);
    return 2;
  }
  return handler(rest);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`retcon: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
