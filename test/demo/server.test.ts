import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDemoServer, latestFixtures, nightOfFixtures, paceWorkOf } from "../../src/demo/server.ts";
import type { DemoOptions } from "../../src/demo/server.ts";
import { tmpDir } from "../crew/fakes.ts";

const ROOT = join(import.meta.dirname, "..", "..");
const SLEEPER = join(import.meta.dirname, "..", "support", "sleeper.mjs");
const closers: (() => Promise<void>)[] = [];

/** A temp fixtures root holding one minimal recorded night, `night-2026-12-21`. */
function recordedRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "retcon-demo-fixtures-"));
  const night = join(root, "night-2026-12-21");
  mkdirSync(night);
  writeFileSync(join(night, "calls.jsonl"), '{"seq":0}\n');
  return root;
}

async function serve(over: Partial<DemoOptions> = {}): Promise<string> {
  const { server, demo } = createDemoServer({ fixtures: join(recordedRoot(), "night-2026-12-21"), repoRoot: ROOT, tmpRoot: tmpDir("retcon-demo-test-"), restartDelayMs: 100, ...over });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    await demo.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("paceWorkOf", () => {
  it("defaults to 20 and honours RETCON_DEMO_PACE_WORK when it is a positive number", () => {
    expect(paceWorkOf({})).toBe("20");
    expect(paceWorkOf({ RETCON_DEMO_PACE_WORK: "5" })).toBe("5");
    expect(paceWorkOf({ RETCON_DEMO_PACE_WORK: "nope" })).toBe("20");
    expect(paceWorkOf({ RETCON_DEMO_PACE_WORK: "0" })).toBe("20");
  });
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((c) => c()));
});

const sleeperWorker: DemoOptions["worker"] = (_calls, _dir, _night) => ({ command: process.execPath, args: [SLEEPER, "300"], cwd: ROOT });

describe("demo server", () => {
  it("answers /healthz with ok", async () => {
    const base = await serve();
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
  });

  it("serves the page at /", async () => {
    const base = await serve();
    const res = await fetch(`${base}/`);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Pull the plug");
  });

  it("serves the report of the current night once it exists, 404 before", async () => {
    const tmpRoot = tmpDir("retcon-demo-test-");
    const worker: DemoOptions["worker"] = (_calls, dir, _night) => ({
      command: process.execPath,
      args: ["-e", `require('fs').mkdirSync(${JSON.stringify(dir)},{recursive:true});require('fs').writeFileSync(${JSON.stringify(join(dir, "report.html"))},'<h1>Morning</h1>')`],
      cwd: ROOT,
    });
    const base = await serve({ worker, tmpRoot });
    expect((await fetch(`${base}/api/report.html`)).status).toBe(404);
    expect((await fetch(`${base}/api/night/start`, { method: "POST" })).status).toBe(202);
    let res = await fetch(`${base}/api/report.html`);
    for (let i = 0; i < 50 && res.status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 100));
      res = await fetch(`${base}/api/report.html`);
    }
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toBe("<h1>Morning</h1>");
  });

  it("refuses to pull the plug when nothing is running", async () => {
    const base = await serve();
    expect((await fetch(`${base}/api/plug`, { method: "POST" })).status).toBe(409);
  });

  it("reports an idle state before any night", async () => {
    const base = await serve();
    const state = (await (await fetch(`${base}/api/state`)).json()) as { running: boolean; duplicates: string[]; log: string[] };
    expect(state).toMatchObject({ running: false, duplicates: [], log: [] });
  });

  it("starts one night, refuses a second, pulls the plug and resets", async () => {
    const base = await serve({ worker: sleeperWorker });
    expect((await fetch(`${base}/api/night/start`, { method: "POST" })).status).toBe(202);
    expect((await fetch(`${base}/api/night/start`, { method: "POST" })).status).toBe(409);
    const plug = await fetch(`${base}/api/plug`, { method: "POST" });
    expect(plug.status).toBe(200);
    expect(await plug.json()).toMatchObject({ pid: expect.any(Number) });
    const state = (await (await fetch(`${base}/api/state`)).json()) as { running: boolean; events: { kind: string }[] };
    expect(state.running).toBe(true);
    expect(state.events.map((e) => e.kind)).toContain("killed");
    expect((await fetch(`${base}/api/reset`, { method: "POST" })).status).toBe(200);
    expect(((await (await fetch(`${base}/api/state`)).json()) as { running: boolean }).running).toBe(false);
  });

  it("rejects a request body over 1 KB and unknown routes", async () => {
    const base = await serve();
    const big = await fetch(`${base}/api/reset`, { method: "POST", body: "x".repeat(2048) });
    expect(big.status).toBe(413);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/plug`, { method: "DELETE" })).status).toBe(405);
  });

  it("names the night after its fixtures directory and finds the newest recording", () => {
    expect(nightOfFixtures("fixtures/night-2026-12-21")).toBe("2026-12-21");
    expect(latestFixtures(ROOT, recordedRoot())).toMatch(/night-2026-12-21$/);
    expect(latestFixtures(ROOT, tmpDir("retcon-empty-"))).toBeNull();
  });

  it("picks the newest recording by code-unit order, not locale order", () => {
    const root = mkdtempSync(join(tmpdir(), "retcon-demo-order-"));
    for (const n of ["night-2026-12-21", "night-Z", "night-a"]) {
      mkdirSync(join(root, n));
      writeFileSync(join(root, n, "calls.jsonl"), "");
    }
    expect(latestFixtures(ROOT, root)).toMatch(/night-a$/);
  });

  it("looks for recordings in RETCON_DEMO_FIXTURES when set", () => {
    const previous = process.env.RETCON_DEMO_FIXTURES;
    process.env.RETCON_DEMO_FIXTURES = recordedRoot();
    try {
      expect(latestFixtures(tmpDir("retcon-unused-"))).toMatch(/night-2026-12-21$/);
    } finally {
      if (previous === undefined) delete process.env.RETCON_DEMO_FIXTURES;
      else process.env.RETCON_DEMO_FIXTURES = previous;
    }
  });

  it("answers 503 with a clear message when no recording exists", async () => {
    const base = await serve({ fixtures: join(tmpDir("retcon-empty-"), "night-2026-12-21"), worker: sleeperWorker });
    const res = await fetch(`${base}/api/night/start`, { method: "POST" });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain("no recorded night found");
  });
});
