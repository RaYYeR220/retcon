import { describe, expect, it } from "vitest";
import { nodeExec } from "../../src/adapters/exec-node.ts";

const node = process.execPath;

describe("nodeExec", () => {
  it("collects stdout, stderr and the exit code", async () => {
    const r = await nodeExec(node, ["-e", "console.log('out'); console.error('err'); process.exit(3)"]);
    expect(r).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
  });

  it("writes input to stdin and closes it", async () => {
    const r = await nodeExec(node, ["-e", "process.stdin.pipe(process.stdout)"], { input: "hello" });
    expect(r).toMatchObject({ code: 0, stdout: "hello" });
  });

  it("closes stdin when no input is given", async () => {
    const r = await nodeExec(node, ["-e", "process.stdin.resume(); process.stdin.on('end', () => console.log('eof'))"]);
    expect(r.stdout).toBe("eof\n");
  });

  it("passes cwd and merges env", async () => {
    const r = await nodeExec(node, ["-e", "console.log(process.env.RETCON_T + '|' + process.cwd())"], { env: { RETCON_T: "x" }, cwd: process.cwd() });
    expect(r.stdout.trim()).toBe(`x|${process.cwd()}`);
  });

  it("kills the child on timeout and returns 124", async () => {
    const r = await nodeExec(node, ["-e", "setTimeout(() => {}, 30000)"], { timeoutMs: 200 });
    expect(r.code).toBe(124);
  });

  it("does not time out a fast command that sets a timeout", async () => {
    const r = await nodeExec(node, ["-e", "0"], { timeoutMs: 10_000 });
    expect(r.code).toBe(0);
  });

  it("reports a missing binary as code 127", async () => {
    const r = await nodeExec("retcon-no-such-binary", []);
    expect(r.code).toBe(127);
    expect(r.stderr).not.toBe("");
  });
});
