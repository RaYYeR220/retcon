import { spawn } from "node:child_process";
import type { Exec, ExecResult } from "../ports/exec.ts";

const TIMEOUT_CODE = 124;
const SPAWN_FAILED_CODE = 127;

export const nodeExec: Exec = (cmd, args, opts = {}) =>
  new Promise<ExecResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(TIMEOUT_CODE);
      }, opts.timeoutMs);
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.stdin.on("error", (err) => (stderr += `stdin: ${err.message}\n`));
    child.on("error", (err) => {
      stderr += `${err.message}\n`;
      finish(SPAWN_FAILED_CODE);
    });
    child.on("close", (code) => finish(code ?? 1));
    child.stdin.end(opts.input ?? "");
  });
