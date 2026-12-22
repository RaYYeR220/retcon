import { rmSync } from "node:fs";
import path from "node:path";
import { FileTraceSink, SqliteWorkflowRunStore } from "@future-agi/omega-core";
import { systemClock } from "./adapters/clock-system.ts";
import { nodeExec } from "./adapters/exec-node.ts";
import { githubHost } from "./adapters/github.ts";
import { kubectlCluster } from "./adapters/kubectl.ts";
import { existingRecords, jsonlSink, loadRecords, recording } from "./adapters/record.ts";
import type { CallRecord, KeyOf } from "./adapters/record.ts";
import { replaying } from "./adapters/replay.ts";
import type { ReplayOptions as ReplayAdapterOptions } from "./adapters/replay.ts";
import { sonarHybrid } from "./adapters/sonar-hybrid.ts";
import { sonarMcp } from "./adapters/sonar-mcp.ts";
import { sonarCloud } from "./adapters/sonarcloud.ts";
import { tirionCoder } from "./adapters/tirion.ts";
import type { RetconConfig } from "./config.ts";
import { endOfNight } from "./crew/editor.ts";
import { CaseMailbox } from "./crew/mailbox.ts";
import type { NightDeps } from "./crew/night.ts";
import { investigate } from "./crew/investigator.ts";
import type { Finding } from "./crew/investigator.ts";
import { nightModel, priceTableFor } from "./crew/model.ts";
import { HealthLog } from "./crew/health.ts";
import { SeenStore } from "./crew/seen.ts";
import type { DriftCase, ResourceRef } from "./domain/types.ts";
import { NightBudget, omegaLedgerFor } from "./durability/budget.ts";
import { EffectsLedger } from "./durability/effects.ts";
import { resumePoint, RunLog } from "./durability/runlog.ts";
import type { ClockPort } from "./ports/clock.ts";
import type { ClusterPort } from "./ports/cluster.ts";
import type { CoderPort, CoderTask } from "./ports/coder.ts";
import type { GitHostPort } from "./ports/githost.ts";
import type { SonarPort } from "./ports/sonar.ts";

type EndDeps = Parameters<typeof endOfNight>[1];

const WORKTREES_DIR = ".retcon/worktrees";
const GATE = { timeoutMs: 20 * 60_000, pollMs: 20_000 };
const VERIFY = { settleMs: 120_000, syncTimeoutMs: 10 * 60_000, pollMs: 10_000 };

/** The recorded face of the investigator: keyed by case id alone, so a replay never depends on volatile case fields. */
export type InvestigatorPort = { investigate(caseId: string): Promise<Finding> };

type Sink = (rec: CallRecord) => void;

/** The coding agent's prompt and directory are data it receives; a call is identified by its case and round alone. */
export const CODER_KEY: KeyOf = {
  run: ([task]) => {
    const { caseId, round } = task as CoderTask;
    return [{ caseId, round }];
  },
};

type Ports = { cluster: ClusterPort; githost: GitHostPort; sonar: SonarPort; coder: CoderPort };
type InvestigatorContext = { cluster: ClusterPort; seen: SeenStore; health: HealthLog; hpaTargets: ResourceRef[]; log: RunLog; budget: NightBudget };
type Assembly = {
  cfg: RetconConfig;
  night: string;
  dir: string;
  clock: ClockPort;
  ports: Ports;
  investigator: (ctx: InvestigatorContext) => (c: DriftCase) => Promise<Finding>;
  /** Where the startup lookups (HPA targets) are answered from; default the cluster port. */
  startup?: ClusterPort;
};

function requireEnv(env: NodeJS.ProcessEnv, name: string, why: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === "") throw new Error(`${name} is not set: ${why}`);
  return value;
}

async function assemble(a: Assembly): Promise<NightDeps> {
  const { cfg, dir, clock, ports } = a;
  const log = new RunLog(dir, a.night, clock);
  const seen = new SeenStore(path.join(dir, "seen.json"));
  const budget = new NightBudget(path.join(dir, "budget.json"), cfg.budgetUsdPerNight, clock);
  const health = new HealthLog(path.join(dir, "health.jsonl"), () => clock.now());
  const lookups = a.startup ?? ports.cluster;
  const hpaTargets = (await Promise.all(cfg.namespaces.map((ns) => lookups.hpaTargets(ns)))).flat();
  const investigateFn = a.investigator({ cluster: ports.cluster, seen, health, hpaTargets, log, budget });
  return {
    ...ports,
    clock,
    log,
    ledger: new EffectsLedger(path.join(dir, "effects.jsonl")),
    budget,
    seen,
    health,
    investigateFn,
    hpaTargets,
    fleetPath: cfg.fleet.path,
    argo: cfg.argo,
    gate: GATE,
    verify: VERIFY,
    outcomesFile: path.join(dir, "outcomes.jsonl"),
    trace: new FileTraceSink(path.join(dir, "trace.jsonl")),
    mailbox: new CaseMailbox(path.join(dir, "mailbox.json"), () => clock.now()),
    store: await SqliteWorkflowRunStore.open(path.join(dir, "runs.sqlite")),
    runsDir: dir,
    namespaces: cfg.namespaces,
  };
}

function livePorts(cfg: RetconConfig, dir: string, apiKey: string, sonarToken: string, sink: Sink, before: CallRecord[]): { ports: Ports; close: () => Promise<void> } {
  const wrap = <T extends object>(port: T, name: string, keyOf?: KeyOf): T => recording(port, name, sink, systemClock, before, keyOf);
  const cluster = kubectlCluster(nodeExec);
  const githost = githubHost(nodeExec, { repo: cfg.fleet.repo, dir: cfg.fleet.dir, path: cfg.fleet.path, branch: cfg.fleet.branch, worktreesDir: WORKTREES_DIR });
  const rest = sonarCloud({ host: cfg.sonar.host, org: cfg.sonar.org, projectKey: cfg.sonar.projectKey, token: sonarToken });
  const mcp = sonarMcp({ url: cfg.sonar.mcpUrl, token: sonarToken, org: cfg.sonar.org, projectKey: cfg.sonar.projectKey });
  const hybrid = sonarHybrid(rest, mcp);
  // Only the port's own methods are recorded, so a replay needs no network and never sees `close`.
  const sonar: SonarPort = { prAnalysis: hybrid.prAnalysis, prGate: hybrid.prGate, prIssues: hybrid.prIssues, branchGate: hybrid.branchGate, rule: hybrid.rule, dashboardUrl: hybrid.dashboardUrl };
  const coder = tirionCoder({ ...cfg.tirion, runsDir: dir, env: { NOUS_API_KEY: apiKey } });
  const ports = { cluster: wrap(cluster, "cluster"), githost: wrap(githost, "githost"), sonar: wrap(sonar, "sonar"), coder: wrap(coder, "coder", CODER_KEY) };
  return { ports, close: () => hybrid.close() };
}

/** Everything a live night needs, wired to the real world and recording every call to `runs/<night>/calls.jsonl`. */
export async function liveDeps(cfg: RetconConfig, night: string, env: NodeJS.ProcessEnv = process.env): Promise<NightDeps> {
  const apiKey = requireEnv(env, "NOUS_API_KEY", "the investigator model and the coding agent need it");
  const sonarToken = requireEnv(env, "SONAR_TOKEN", "the SonarQube Cloud API needs it");
  const dir = path.join(cfg.runsDir, night);
  const callsFile = path.join(dir, "calls.jsonl");
  const before = existingRecords(callsFile);
  const sink = jsonlSink(callsFile);
  const { ports, close } = livePorts(cfg, dir, apiKey, sonarToken, sink, before);
  const model = nightModel({ baseUrl: cfg.models.baseUrl, model: cfg.models.agent, apiKey });
  const investigator = (ctx: InvestigatorContext) => {
    const ledger = omegaLedgerFor(ctx.budget, priceTableFor(model.id, cfg.models.agent));
    const cases = new Map<string, DriftCase>();
    const port: InvestigatorPort = { investigate: (caseId) => investigate(cases.get(caseId) as DriftCase, { cluster: ctx.cluster, seen: ctx.seen, health: ctx.health, model, hpaTargets: ctx.hpaTargets, log: ctx.log, ledger }) };
    const recorded = recording(port, "investigator", sink, systemClock, before);
    return (c: DriftCase) => {
      cases.set(c.caseId, c);
      return recorded.investigate(c.caseId);
    };
  };
  return { ...(await assemble({ cfg, night, dir, clock: systemClock, ports, investigator })), close };
}

/** What `endOfNight` needs, wired live: the model only when `NOUS_API_KEY` is set, otherwise the template report. */
export function reportDeps(cfg: RetconConfig, night: string, publish: boolean, env: NodeJS.ProcessEnv = process.env): EndDeps {
  const dir = path.join(cfg.runsDir, night);
  const apiKey = env.NOUS_API_KEY;
  const githost = githubHost(nodeExec, { repo: cfg.fleet.repo, dir: cfg.fleet.dir, path: cfg.fleet.path, branch: cfg.fleet.branch, worktreesDir: WORKTREES_DIR });
  return {
    runsDir: cfg.runsDir,
    githost,
    model: apiKey ? nightModel({ baseUrl: cfg.models.baseUrl, model: cfg.models.agent, apiKey, id: "night-editor" }) : null,
    log: new RunLog(dir, night, systemClock),
    ledger: new EffectsLedger(path.join(dir, "effects.jsonl")),
    ...(env.RETCON_DISCORD_WEBHOOK ? { discordWebhook: env.RETCON_DISCORD_WEBHOOK } : {}),
    publish,
  };
}

/** How much faster than real time a replay runs: `idle` while no case is in progress, `work` while one is. `0` means no real waiting. */
export type Pacing = { idle: number; work: number };

export type VirtualClock = ClockPort & {
  busy(flag: boolean): void;
  /** A recorded call: virtual time moves by `virtualMs`, the person watching waits `recordedMs` divided by the current pace. */
  call(virtualMs: number, recordedMs: number): Promise<void>;
};

const realWait = (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A clock that only moves when somebody sleeps, so that a night replays as fast as the code runs.
 * Real waiting is `ms / pace`, with the idle pace between cases and the work pace while a case is in progress.
 */
export function virtualClock(start: Date, pacing: Partial<Pacing> = {}, wait: (ms: number) => Promise<void> = realWait): VirtualClock {
  let t = start.getTime();
  let working = false;
  const pause = async (ms: number): Promise<void> => {
    const pace = (working ? pacing.work : pacing.idle) ?? 0;
    if (pace > 0 && ms > 0) await wait(ms / pace);
  };
  return {
    now: () => new Date(t),
    busy: (flag) => {
      working = flag;
    },
    sleep: async (ms: number) => {
      t += Math.max(0, ms);
      await pause(ms);
    },
    call: async (virtualMs: number, recordedMs: number) => {
      t += Math.max(0, virtualMs);
      await pause(recordedMs);
    },
  };
}

export type ReplayOptions = {
  speed: number;
  /** Real-time pace while a case is in progress; default `pace`, else 0 (no waiting). */
  paceWork?: number;
  /** Real-time pace between cases; default 0: the quiet hours pass at once. */
  paceIdle?: number;
  /** Shorthand for `paceWork`. */
  pace?: number;
  /** Where the durability files go; default `<runs>/replay-<night>`, which is wiped first. */
  dir?: string;
};

/** The pacing a replay runs at: idle defaults to 0, work to `pace`, else 0. */
export function pacingOf(opts: Pick<ReplayOptions, "pace" | "paceIdle" | "paceWork">): Pacing {
  return { idle: opts.paceIdle ?? 0, work: opts.paceWork ?? opts.pace ?? 0 };
}

/** The moment the recording starts and ends, as a pair of dates. */
export function recordedWindow(records: CallRecord[]): { start: Date; end: Date } {
  const times = records.map((r) => Date.parse(r.at) + r.durationMs).filter((t) => Number.isFinite(t));
  const starts = records.map((r) => Date.parse(r.at)).filter((t) => Number.isFinite(t));
  const start = starts.length > 0 ? Math.min(...starts) : Date.now();
  return { start: new Date(start), end: new Date(times.length > 0 ? Math.max(...times) : start) };
}

/** The moment of the last recorded call's start. */
export function lastRecordedAt(records: CallRecord[]): Date {
  const starts = records.map((r) => Date.parse(r.at)).filter((t) => Number.isFinite(t));
  return starts.length > 0 ? new Date(Math.max(...starts)) : recordedWindow(records).start;
}

/** The morning report of a replayed night: template prose, written beside the night's own files, no issue and no Discord. */
export async function replayReport(deps: NightDeps, night: string): Promise<void> {
  const { githost, log, ledger, runsDir } = deps;
  await endOfNight(night, { runsDir: path.dirname(runsDir), nightDir: runsDir, githost, model: null, log, ledger, publish: false });
}

/** The same dependencies, answered from a recorded night; no cluster, GitHub, SonarQube or model is touched. */
export async function replayDeps(cfg: RetconConfig, callsFile: string, night: string, opts: ReplayOptions): Promise<NightDeps> {
  const records = loadRecords(callsFile);
  const dir = opts.dir ?? path.join(cfg.runsDir, `replay-${night}`);
  if (opts.dir === undefined) rmSync(dir, { recursive: true, force: true });
  const resume = resumePoint(dir, night);
  const clock = virtualClock(resume ?? recordedWindow(records).start, pacingOf(opts));
  const replayOpts: ReplayAdapterOptions = { delay: (ms: number, recordedMs: number) => clock.call(ms, recordedMs), speed: opts.speed, now: () => clock.now(), ...(resume ? { from: resume } : {}) };
  const port = <T extends object>(name: string, keyOf?: KeyOf): T => replaying<T>(name, records, keyOf ? { ...replayOpts, keyOf } : replayOpts);
  // After a restart the startup lookups lie before the resume point: answer them from the whole recording, without moving the clock.
  const startup = resume ? replaying<ClusterPort>("cluster", records) : undefined;
  const ports: Ports = { cluster: port("cluster"), githost: port("githost"), sonar: port("sonar"), coder: port("coder", CODER_KEY) };
  const investigator = () => {
    const recorded = port<InvestigatorPort>("investigator");
    return (c: DriftCase) => recorded.investigate(c.caseId);
  };
  const deps = await assemble({ cfg, night, dir, clock, ports, investigator, ...(startup ? { startup } : {}) });
  return { ...deps, recordedEnd: lastRecordedAt(records) };
}
