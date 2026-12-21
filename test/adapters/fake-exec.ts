import type { Exec, ExecOptions, ExecResult } from "../../src/ports/exec.ts";

export type Call = { cmd: string; args: string[]; opts?: ExecOptions };
export type Responder = (call: Call) => Partial<ExecResult> | undefined;

export function fakeExec(responder: Responder = () => undefined): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    const call = { cmd, args, opts };
    calls.push(call);
    return { code: 0, stdout: "", stderr: "", ...responder(call) };
  };
  return { exec, calls };
}

export const ok = (stdout: unknown): Partial<ExecResult> => ({
  stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
});
