import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoderPort, CoderResult, CoderTask } from "../ports/coder.ts";
import type { Exec } from "../ports/exec.ts";
import { nodeExec } from "./exec-node.ts";

type Opts = {
  bin: string;
  runsDir: string;
  model: string | null;
  maxModelRequests: number;
  timeoutSec: number;
  env: Record<string, string>;
  exec?: Exec;
};
type Json = Record<string, any>;

const EXEC_GRACE_SEC = 60;
const SESSION_LINE = /^tirion: session (\S+)/m;

export function tirionCoder(opts: Opts): CoderPort {
  const exec = opts.exec ?? nodeExec;
  return {
    async run(task: CoderTask): Promise<CoderResult> {
      const dir = join(opts.runsDir, "tirion");
      const stem = join(dir, `${task.caseId}-r${task.round}`);
      const promptFile = `${stem}.prompt.md`;
      const resultFile = `${stem}.result.json`;
      await mkdir(dir, { recursive: true });
      await writeFile(promptFile, task.prompt, "utf8");
      const started = Date.now();
      const res = await exec(opts.bin, buildArgs(opts, task.dir, promptFile, resultFile), {
        env: { ...opts.env, TIRION_SESSION_EXPORT_FILE: `${stem}.session.json` },
        timeoutMs: (opts.timeoutSec + EXEC_GRACE_SEC) * 1000,
      });
      const durationMs = Date.now() - started;
      const sessionId = SESSION_LINE.exec(res.stderr)?.[1] ?? null;
      const parsed = await readResult(resultFile);
      return toResult(parsed, { code: res.code, sessionId, resultFile, durationMs });
    },
  };
}

function buildArgs(opts: Opts, cwd: string, promptFile: string, resultFile: string): string[] {
  const args = [
    "-C", cwd,
    "-p", `@${promptFile}`,
    "--format", "result-json",
    "--result-file", resultFile,
    "--prompt-permission-mode", "fail-on-ask",
    "--access", "workspace",
    "--max-model-requests", String(opts.maxModelRequests),
    "--timeout", String(opts.timeoutSec),
  ];
  if (opts.model) args.push("--build-base-model", opts.model);
  return args;
}

async function readResult(file: string): Promise<Json | null> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    return typeof value === "object" && value !== null ? (value as Json) : null;
  } catch (err) {
    if (err instanceof SyntaxError || (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function toResult(
  parsed: Json | null,
  meta: { code: number; sessionId: string | null; resultFile: string; durationMs: number },
): CoderResult {
  const session: Json = parsed?.usage?.session ?? {};
  const micros = session.estimated_usd_micros;
  const classification = parsed ? String(parsed.exit_classification ?? "unknown") : "no-result";
  return {
    ok: parsed !== null && meta.code === 0 && classification === "success",
    classification,
    summary: parsed ? String(parsed.final_text ?? "") : "",
    sessionId: meta.sessionId,
    usage: {
      inputTokens: Number(session.input_tokens ?? 0),
      outputTokens: Number(session.output_tokens ?? 0),
      cachedTokens: Number(session.cached_input_tokens ?? 0),
    },
    costUsd: typeof micros === "number" ? micros / 1e6 : null,
    resultFile: meta.resultFile,
    durationMs: meta.durationMs,
  };
}
