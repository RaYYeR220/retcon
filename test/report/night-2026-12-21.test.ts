import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { templateProse } from "../../src/crew/editor.ts";
import { evidenceTools, localTime } from "../../src/crew/evidence-tools.ts";
import { HealthLog } from "../../src/crew/health.ts";
import { SeenStore } from "../../src/crew/seen.ts";
import { checkNumbers } from "../../src/report/checker.ts";
import { nightFacts } from "../../src/report/facts.ts";
import type { Facts } from "../../src/report/facts.ts";
import { renderHtml } from "../../src/report/render-html.ts";
import { renderMarkdown } from "../../src/report/render-md.ts";
import { shiftHeader } from "../../src/report/sections.ts";

const FIXTURE = path.join(import.meta.dirname, "..", "fixtures", "night-2026-12-21");
const NIGHT = "2026-12-21";
const EXPECTED = path.join(FIXTURE, "report.expected.md");

let runs: string;
let before: string | undefined;

beforeAll(() => {
  before = process.env.TZ;
  process.env.TZ = "Europe/Warsaw";
  runs = mkdtempSync(path.join(tmpdir(), "retcon-night-"));
  cpSync(FIXTURE, path.join(runs, NIGHT), { recursive: true });
});

afterAll(() => {
  if (before === undefined) delete process.env.TZ;
  else process.env.TZ = before;
  rmSync(runs, { recursive: true, force: true });
});

const facts = (): Facts => nightFacts(runs, NIGHT);
const markdown = (): string => renderMarkdown(facts(), templateProse(facts()));

describe("the night of 2026-12-21", () => {
  it("opens with the shift header, all numbers from the facts", () => {
    expect(shiftHeader(facts())).toBe("Shift 00:14 → 08:00 · 7.8 h · longest stretch without a restart 4.7 h (03:15 → 08:00) · 94 checks · 1 restart (03:15, nothing in flight) · $0.06 of $8.00");
    expect(markdown()).toContain("Shift 00:14 → 08:00 · 7.8 h · longest stretch");
  });

  it("says the coding agent failed, not that the gate did", () => {
    const md = markdown();
    expect(md).toContain("**Deployment/cartservice**: the coding agent could not finish (permission_fail).");
    expect(md).not.toContain("gate NONE");
    expect(md).not.toContain("did not pass after 1 round");
    const [cart] = facts().cases.escalated;
    expect(cart?.rounds[0]?.coder.classification).toBe("permission_fail");
  });

  it("groups repeated noise on one line", () => {
    const md = markdown();
    expect(md.match(/Deployment\/frontend/g)).toHaveLength(1);
    expect(md).toMatch(/- Deployment\/frontend — owned by kube-controller-manager: seen 78 times, 01:35–08:03/);
  });

  it("accepts 48 because 48Mi is in the records, and local HH:MM", () => {
    const f = facts();
    expect(checkNumbers("The limit was 48 and it stopped at 03:15, seen 01:35.", f)).toEqual({ ok: true, unknown: [] });
    expect(checkNumbers("It stopped at 04:44.", f).ok).toBe(false);
  });

  it("renders the briefing page with a timeline", () => {
    const html = renderHtml(facts(), "x");
    expect(html).toContain("#f7f5f0");
    expect(html).toContain("52rem");
    expect(html).toContain("<svg");
    expect(html).toContain("restart 03:15");
    for (const color of ["#2f9e44", "#3b5bdb", "#adb5bd", "#e8590c", "#c92a2a"]) expect(html).toContain(color);
    expect(html).not.toMatch(/<script|<link|https?:\/\/(?!github)/);
    const order = ["Needs you", "What went wrong", "Put back", "Ignored", "Restarts", "Cost"].map((h) => html.indexOf(`<h2>${h}`));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("matches the regenerated report", () => {
    expect(markdown()).toBe(readFileSync(EXPECTED, "utf8"));
  });
});

describe("local times in evidence tools", () => {
  it("shows 02:54:38 for 01:54:38Z in Europe/Warsaw", async () => {
    process.env.TZ = "Europe/Warsaw";
    expect(localTime("2026-12-22T01:54:38Z")).toBe("02:54:38");
    const ref = { apiVersion: "apps/v1", kind: "Deployment", namespace: "boutique", name: "emailservice" };
    const cluster = {
      events: async () => [{ lastTimestamp: "2026-12-22T01:54:38Z", type: "Normal", reason: "ScalingReplicaSet", message: "scaled" }],
      pods: async () => [],
      rollouts: async () => [{ name: "rs", createdAt: "2026-12-22T01:54:38Z", revision: "1", resources: {}, image: null }],
      usage: async () => [],
    };
    const health = new HealthLog(path.join(runs, "h.jsonl"));
    const seen = new SeenStore(path.join(runs, "s.json"));
    const c = { caseId: "c", ref, changes: [{ path: "spec.replicas", live: 3, change: "added", manager: "kubectl", operation: "Update", subresource: "scale", time: "2026-12-22T01:54:38Z" }], kind: "drift", gitSha: "g", firstSeen: "t", lastSeen: "t" };
    const tools = evidenceTools(cluster as never, seen, c as never, health);
    for (const name of ["get_events", "get_rollout_history", "get_change_owner"]) {
      const text = JSON.stringify(await tools.find((t) => t.name === name)!.execute({}, {} as never));
      expect(text).toContain("02:54:38");
      expect(text).not.toContain("2026-12-22T01:54:38Z");
    }
  });
});
