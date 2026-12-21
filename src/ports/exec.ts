export type ExecResult = { code: number; stdout: string; stderr: string };
export type ExecOptions = { cwd?: string; input?: string; env?: Record<string, string>; timeoutMs?: number };
export type Exec = (cmd: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;
