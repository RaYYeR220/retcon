import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { compareCodeUnits } from "../domain/order.ts";
import { demoState } from "./state.ts";
import type { DemoState } from "./state.ts";
import { Supervisor } from "./supervisor.ts";
import type { SupervisorEvent } from "./supervisor.ts";

export type WorkerSpec = { command: string; args: string[]; cwd: string; env?: Record<string, string> };

export type DemoOptions = {
  /** The recorded night: `fixtures/night-<date>` holding `calls.jsonl`. */
  fixtures: string;
  /** The repository root: where `src/cli.ts` and `web/demo.html` live. */
  repoRoot: string;
  /** Where each demo's runs directory is created; default the OS temp dir. */
  tmpRoot?: string;
  restartDelayMs?: number;
  /** The worker command for a night; default `node src/cli.ts replay ...`. */
  worker?: (calls: string, runsDir: string, night: string) => WorkerSpec;
};

type Running = { supervisor: Supervisor; base: string; events: SupervisorEvent[]; output: string[]; finished: boolean };

export type DemoView = DemoState & { running: boolean; events: SupervisorEvent[]; output: string[] };

const EVENTS_KEPT = 50;
const OUTPUT_KEPT = 20;
const MAX_BODY_BYTES = 1024;
const SPEED = "600";
/** The quiet hours between cases pass at once. */
const PACE_IDLE = "0";
/** While a case is in progress every second takes 1/PACE_WORK of a real second: a recorded night plays in a few minutes and each case is watchable. */
const DEFAULT_PACE_WORK = "20";

/** `RETCON_DEMO_PACE_WORK` when it is a positive number, else the default. */
export function paceWorkOf(env: NodeJS.ProcessEnv = process.env): string {
  const n = Number(env.RETCON_DEMO_PACE_WORK);
  return Number.isFinite(n) && n > 0 ? String(n) : DEFAULT_PACE_WORK;
}
const PLACEHOLDER_ENV: Record<string, string> = { RETCON_FLEET_REPO: "demo/fleet", RETCON_SONAR_ORG: "demo", RETCON_SONAR_PROJECT: "demo_fleet" };

/** `fixtures/night-2026-12-21` is the recording of night `2026-12-21`. */
export function nightOfFixtures(fixtures: string): string {
  return path.basename(path.resolve(fixtures)).replace(/^night-/, "");
}

/**
 * The newest `night-*` recording, or null. Looked up in `fixturesRoot`, else `$RETCON_DEMO_FIXTURES`,
 * else `<root>/fixtures`.
 */
export function latestFixtures(root: string, fixturesRoot?: string): string | null {
  const dir = fixturesRoot ?? process.env.RETCON_DEMO_FIXTURES ?? path.join(root, "fixtures");
  if (!existsSync(dir)) return null;
  const nights = readdirSync(dir).filter((n) => n.startsWith("night-") && existsSync(path.join(dir, n, "calls.jsonl"))).sort(compareCodeUnits);
  const last = nights.at(-1);
  return last === undefined ? null : path.join(dir, last);
}

function replayWorker(repoRoot: string): NonNullable<DemoOptions["worker"]> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(PLACEHOLDER_ENV)) if (!process.env[name]) env[name] = value;
  return (calls, runsDir, night) => ({
    command: process.execPath,
    args: ["src/cli.ts", "replay", calls, "--speed", SPEED, "--pace-idle", PACE_IDLE, "--pace-work", paceWorkOf(), "--runs-dir", runsDir, "--night", night],
    cwd: repoRoot,
    env,
  });
}

/** One demo at a time: the recorded night, the process that replays it, and the directory it writes to. */
export class Demo {
  private readonly opts: DemoOptions;
  private readonly night: string;
  private current: Running | null = null;

  constructor(opts: DemoOptions) {
    this.opts = opts;
    this.night = nightOfFixtures(opts.fixtures);
  }

  isRunning(): boolean {
    return this.current !== null && !this.current.finished;
  }

  /** Whether the recorded night's `calls.jsonl` exists. */
  hasRecording(): boolean {
    return existsSync(path.join(path.resolve(this.opts.fixtures), "calls.jsonl"));
  }

  /** Begin a fresh night; false when one is already running. */
  start(): boolean {
    if (this.isRunning()) return false;
    this.forget();
    const base = mkdtempSync(path.join(this.opts.tmpRoot ?? os.tmpdir(), "retcon-demo-"));
    const run: Running = { supervisor: null as unknown as Supervisor, base, events: [], output: [], finished: false };
    const calls = path.join(path.resolve(this.opts.fixtures), "calls.jsonl");
    const spec = (this.opts.worker ?? replayWorker(this.opts.repoRoot))(calls, path.join(base, this.night), this.night);
    run.supervisor = new Supervisor({ ...spec, restartDelayMs: this.opts.restartDelayMs ?? 2000, onEvent: (e) => this.record(run, e) });
    this.current = run;
    run.supervisor.start();
    return true;
  }

  /** Kill the worker; null when nothing is alive to kill. */
  plug(): { pid: number; at: string } | null {
    const run = this.current;
    if (!run || run.finished || !run.supervisor.isAlive()) return null;
    const done = run.supervisor.pull();
    return done.pid === null ? null : { pid: done.pid, at: done.at };
  }

  async reset(): Promise<void> {
    const run = this.current;
    this.current = null;
    if (run) await this.dispose(run);
  }

  /** The report the current night wrote, or null until it exists. */
  report(): string | null {
    if (!this.current) return null;
    const file = path.join(this.current.base, this.night, "report.html");
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }

  async view(): Promise<DemoView> {
    const run = this.current;
    const state = await demoState(run?.base ?? path.join(os.tmpdir(), "retcon-demo-none"), this.night);
    return { running: this.isRunning(), events: run?.events.slice(-EVENTS_KEPT) ?? [], output: run?.output.slice(-OUTPUT_KEPT) ?? [], ...state };
  }

  async close(): Promise<void> {
    await this.reset();
  }

  private record(run: Running, e: SupervisorEvent): void {
    if (e.kind === "output") {
      run.output.push(e.line);
      if (run.output.length > OUTPUT_KEPT * 4) run.output.splice(0, run.output.length - OUTPUT_KEPT);
      return;
    }
    if (e.kind === "finished") run.finished = true;
    run.events.push(e);
    if (run.events.length > EVENTS_KEPT * 4) run.events.splice(0, run.events.length - EVENTS_KEPT);
  }

  private forget(): void {
    const run = this.current;
    this.current = null;
    if (run) void this.dispose(run);
  }

  private async dispose(run: Running): Promise<void> {
    await run.supervisor.stop();
    rmSync(run.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(text);
}

/** Read and discard a request body; false (and a 413) when it is bigger than 1 KB. */
function drain(req: IncomingMessage, res: ServerResponse, then: () => void): void {
  let size = 0;
  let over = false;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) over = true;
  });
  req.on("end", () => {
    if (over) send(res, 413, { error: "request body too large" });
    else then();
  });
  req.on("error", () => send(res, 400, { error: "bad request" }));
}

type Handler = (demo: Demo, opts: DemoOptions, res: ServerResponse) => Promise<void> | void;

const GET: Record<string, Handler> = {
  "/healthz": (_d, _o, res) => send(res, 200, "ok", "text/plain"),
  "/": (_d, o, res) => send(res, 200, readFileSync(path.join(o.repoRoot, "web", "demo.html"), "utf8"), "text/html"),
  "/api/state": async (d, _o, res) => send(res, 200, await d.view()),
  "/api/report.html": (d, _o, res) => {
    const html = d.report();
    if (html === null) send(res, 404, { error: "the report is not written yet" });
    else send(res, 200, html, "text/html");
  },
};

const POST: Record<string, Handler> = {
  "/api/night/start": (d, o, res) => {
    if (d.isRunning()) send(res, 409, { error: "a night is already running" });
    else if (!d.hasRecording()) send(res, 503, { error: `no recorded night found at ${path.resolve(o.fixtures)}; add fixtures/night-<date>/calls.jsonl or set RETCON_DEMO_FIXTURES` });
    else if (d.start()) send(res, 202, { started: true });
    else send(res, 409, { error: "a night is already running" });
  },
  "/api/plug": (d, _o, res) => {
    const done = d.plug();
    if (done) send(res, 200, done);
    else send(res, 409, { error: "nothing is running" });
  },
  "/api/reset": async (d, _o, res) => {
    await d.reset();
    send(res, 200, { reset: true });
  },
};

async function route(demo: Demo, opts: DemoOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const pathname = new URL(req.url ?? "/", "https://demo.local").pathname;
  const table = req.method === "GET" ? GET : req.method === "POST" ? POST : null;
  const handler = table?.[pathname];
  if (!handler) {
    send(res, table ? 404 : 405, { error: "not found" });
    return;
  }
  await handler(demo, opts, res);
}

/** The demo's HTTP server (node:http, no framework). */
export function createDemoServer(opts: DemoOptions): { server: http.Server; demo: Demo } {
  const demo = new Demo(opts);
  const server = http.createServer((req, res) => {
    const run = (): void => {
      route(demo, opts, req, res).catch((error: unknown) => send(res, 500, { error: error instanceof Error ? error.message : String(error) }));
    };
    if (req.method === "POST") drain(req, res, run);
    else run();
  });
  server.on("close", () => void demo.close());
  return { server, demo };
}

/** Serve the demo until the process is told to stop. */
export async function serveDemo(port: number, opts: DemoOptions): Promise<void> {
  const { server, demo } = createDemoServer(opts);
  await new Promise<void>((resolve) => server.listen(port, "0.0.0.0", resolve));
  console.log(`retcon demo on http://localhost:${port}/ (recording ${path.basename(opts.fixtures)})`);
  const shutdown = (): void => {
    void demo.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
