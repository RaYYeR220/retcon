import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type SupervisorEvent =
  | { kind: "output"; line: string }
  | { kind: "killed"; pid: number | null; at: string }
  | { kind: "exit"; code: number | null; signal: string | null }
  | { kind: "restarted"; pid: number | null; at: string }
  | { kind: "finished" };

export type SupervisorOptions = {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  /** How long to wait before bringing a dead worker back; default 2000. */
  restartDelayMs?: number;
  onEvent: (e: SupervisorEvent) => void;
};

const DEFAULT_RESTART_DELAY_MS = 2000;

/** Runs one worker process, restarts it when it dies for any reason but a clean exit, and can be told to kill it. */
export class Supervisor {
  private readonly opts: SupervisorOptions;
  private child: ChildProcess | null = null;
  private closed: Promise<void> = Promise.resolve();
  private killedByPull = false;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: SupervisorOptions) {
    this.opts = opts;
  }

  /** True while a worker process is alive (false during the restart delay). */
  isAlive(): boolean {
    return this.child !== null;
  }

  start(): void {
    if (this.child !== null) return;
    this.stopped = false;
    this.launch();
  }

  /** Kill the worker with SIGKILL; `pid` is null when there was nothing to kill. */
  pull(): { pid: number | null; at: string } {
    const at = new Date().toISOString();
    const child = this.child;
    if (child === null) return { pid: null, at };
    const pid = child.pid ?? null;
    this.killedByPull = true;
    child.kill("SIGKILL");
    this.opts.onEvent({ kind: "killed", pid, at });
    return { pid, at };
  }

  /** Kill the worker, cancel any pending restart and wait until the process is gone. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.child?.kill("SIGKILL");
    await this.closed;
  }

  private launch(): ChildProcess {
    const { command, args, cwd, env, onEvent } = this.opts;
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on("line", (line) => onEvent({ kind: "output", line }));
    }
    let ended = false;
    const end = (code: number | null, signal: string | null): void => {
      if (ended) return;
      ended = true;
      this.onExit(child, code, signal);
    };
    this.closed = new Promise<void>((resolve) => {
      child.once("close", (code, signal) => {
        end(code, signal);
        resolve();
      });
      child.once("error", (error) => {
        onEvent({ kind: "output", line: `supervisor: ${error.message}` });
        end(null, null);
        resolve();
      });
    });
    return child;
  }

  private onExit(child: ChildProcess, code: number | null, signal: string | null): void {
    if (this.child === child) this.child = null;
    if (this.stopped) return;
    const pulled = this.killedByPull;
    this.killedByPull = false;
    if (code === 0 && !pulled) {
      this.opts.onEvent({ kind: "finished" });
      return;
    }
    this.opts.onEvent({ kind: "exit", code, signal });
    this.timer = setTimeout(() => this.restart(), this.opts.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS);
  }

  private restart(): void {
    this.timer = null;
    if (this.stopped) return;
    const child = this.launch();
    this.opts.onEvent({ kind: "restarted", pid: child.pid ?? null, at: new Date().toISOString() });
  }
}
