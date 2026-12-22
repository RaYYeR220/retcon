import { mkdtempSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { tirionCoder } from "../../src/adapters/tirion.ts";
import type { CoderTask } from "../../src/ports/coder.ts";
import type { Exec } from "../../src/ports/exec.ts";

const task: CoderTask = { dir: "/work/tree", prompt: "fix it", caseId: "case1", round: 2 };

function setup(code: number, result: unknown | null, stderr = "") {
  const runsDir = mkdtempSync(join(tmpdir(), "retcon-tirion-"));
  const stem = join(runsDir, "tirion", "case1-r2");
  const calls: { cmd: string; args: string[]; opts?: Parameters<Exec>[2] }[] = [];
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (result !== null) {
      await mkdir(join(runsDir, "tirion"), { recursive: true });
      await writeFile(`${stem}.result.json`, typeof result === "string" ? result : JSON.stringify(result));
    }
    return { code, stdout: "", stderr };
  };
  return { runsDir, stem, calls, exec };
}

const base = { bin: "tirion", model: null, maxModelRequests: 40, timeoutSec: 600, env: { A: "b" } };
const success = {
  exit_classification: "success",
  final_text: "done",
  usage: { session: { input_tokens: 100, output_tokens: 20, cached_input_tokens: 50, estimated_usd_micros: 1500000 } },
};

describe("tirionCoder", () => {
  it("builds the exact args, env and timeout and writes the prompt file", async () => {
    const s = setup(0, success);
    await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task);
    expect(s.calls[0].cmd).toBe("tirion");
    expect(s.calls[0].args).toEqual([
      "-C", resolve("/work/tree"),
      "-p", `@${s.stem}.prompt.md`,
      "--format", "result-json",
      "--result-file", `${s.stem}.result.json`,
      "--prompt-permission-mode", "allow-and-record",
      "--access", "workspace",
      "--max-model-requests", "40",
      "--timeout", "600",
    ]);
    expect(s.calls[0].opts?.env).toEqual({ A: "b", TIRION_SESSION_EXPORT_FILE: `${s.stem}.session.json` });
    expect(s.calls[0].opts?.timeoutMs).toBe(660_000);
    expect(readFileSync(`${s.stem}.prompt.md`, "utf8")).toBe("fix it");
  });

  it("adds --build-base-model when a model is set", async () => {
    const s = setup(0, success);
    await tirionCoder({ ...base, model: "m1", runsDir: s.runsDir, exec: s.exec }).run(task);
    expect(s.calls[0].args.slice(-2)).toEqual(["--build-base-model", "m1"]);
  });

  it("exit 0 with classification success is ok and parses usage, cost and session", async () => {
    const s = setup(0, success, "noise\ntirion: session sess-42\n");
    const r = await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task);
    expect(r).toMatchObject({
      ok: true,
      classification: "success",
      summary: "done",
      sessionId: "sess-42",
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 50 },
      costUsd: 1.5,
      resultFile: `${s.stem}.result.json`,
    });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("exit 1 with step_limit is not ok", async () => {
    const s = setup(1, { exit_classification: "step_limit", final_text: "stopped" });
    const r = await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task);
    expect(r).toMatchObject({ ok: false, classification: "step_limit", costUsd: null, sessionId: null });
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
  });

  it("success classification with a non-zero exit is not ok", async () => {
    const s = setup(2, success);
    expect((await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task)).ok).toBe(false);
  });

  it("a missing result file is no-result", async () => {
    const s = setup(0, null);
    const r = await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task);
    expect(r).toMatchObject({ ok: false, classification: "no-result", summary: "" });
  });

  it("a missing result file puts the last 500 chars of stderr in the summary", async () => {
    const s = setup(1, null, `${"x".repeat(300)}${"y".repeat(500)}`);
    const r = await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task);
    expect(r).toMatchObject({ ok: false, classification: "no-result", summary: "y".repeat(500) });
  });

  it("resolves a relative runsDir to absolute prompt, result and session paths", async () => {
    const s = setup(0, success);
    const rel = join("runs-rel-test", "x");
    const abs = resolve(rel);
    const calls: string[][] = [];
    const envs: Record<string, string>[] = [];
    const exec: Exec = async (cmd, args, opts) => {
      calls.push(args);
      envs.push(opts?.env ?? {});
      return s.exec(cmd, args, opts);
    };
    const coder = tirionCoder({ ...base, runsDir: rel, exec });
    try {
      await coder.run({ ...task, dir: "rel/tree" });
    } finally {
      const { rmSync } = await import("node:fs");
      rmSync(resolve("runs-rel-test"), { recursive: true, force: true });
    }
    const args = calls[0];
    const stem = join(abs, "tirion", "case1-r2");
    expect(args[args.indexOf("-C") + 1]).toBe(resolve("rel/tree"));
    expect(args[args.indexOf("-p") + 1]).toBe(`@${stem}.prompt.md`);
    expect(args[args.indexOf("--result-file") + 1]).toBe(`${stem}.result.json`);
    expect(isAbsolute(args[args.indexOf("--result-file") + 1])).toBe(true);
    expect(envs[0].TIRION_SESSION_EXPORT_FILE).toBe(`${stem}.session.json`);
  });

  it("an unparsable or non-object result file is no-result", async () => {
    for (const body of ["{not json", "42"]) {
      const s = setup(0, body);
      const r = await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task);
      expect(r.classification).toBe("no-result");
    }
  });

  it("a result without classification is unknown and not ok", async () => {
    const s = setup(0, {});
    const r = await tirionCoder({ ...base, runsDir: s.runsDir, exec: s.exec }).run(task);
    expect(r).toMatchObject({ ok: false, classification: "unknown", summary: "" });
  });

  it("defaults to the node exec adapter", async () => {
    const runsDir = mkdtempSync(join(tmpdir(), "retcon-tirion-"));
    const r = await tirionCoder({ ...base, bin: "retcon-no-such-binary", runsDir }).run(task);
    expect(r.classification).toBe("no-result");
  });
});
