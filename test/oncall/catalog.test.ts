import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadCatalog } from "../../src/oncall/catalog.ts";
import { tmpDir } from "../crew/fakes.ts";

const VALID = {
  id: "S99",
  slug: "demo",
  title: "Demo",
  class: "hotfix",
  expect: { verdicts: ["KEEP"], note: "n" },
  source: [{ url: "https://example.com", quote: "q" }],
  steps: [{ at: "+00:00", run: ["kubectl -n boutique get pods"], note: "n" }],
};

function catalogWith(files: Record<string, unknown>): string {
  const dir = tmpDir("retcon-catalog-");
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  return dir;
}

function mutate(change: (s: Record<string, any>) => void): string {
  const copy = JSON.parse(JSON.stringify(VALID));
  change(copy);
  return catalogWith({ "S99-demo.yaml": copy });
}

describe("shipped scenarios", () => {
  const catalog = loadCatalog("scenarios");

  it("loads all seven with unique ids, sorted", () => {
    expect(catalog.map((s) => s.id)).toEqual(["S01", "S02", "S03", "S04", "S05", "S06", "S07"]);
    expect(new Set(catalog.map((s) => s.id)).size).toBe(catalog.length);
  });

  it("gives every scenario a sourced URL and quote", () => {
    for (const s of catalog) {
      expect(s.source.length, s.id).toBeGreaterThan(0);
      for (const src of s.source) {
        expect(src.url, s.id).toMatch(/^https:\/\//);
        expect(src.quote.length, s.id).toBeGreaterThan(0);
      }
    }
  });

  it("runs only kubectl commands without a shell-sensitive layout", () => {
    for (const s of catalog) {
      for (const step of s.steps) {
        for (const cmd of step.run) expect(cmd.split(/\s+/)[0], s.id).toBe("kubectl");
      }
    }
  });

  it("describes S04 as an OOM hotfix that waits for the real OOM", () => {
    const s04 = catalog.find((s) => s.id === "S04")!;
    expect(s04.class).toBe("hotfix");
    expect(s04.expect.verdicts).toEqual(["KEEP_CLEAN", "KEEP"]);
    expect(s04.expect.git?.[0]?.file).toBe("apps/boutique/cartservice.yaml");
    expect(s04.waitFor).toEqual({ event: "OOMKilled", target: "cartservice", timeoutMin: 25, afterSec: 120 });
    expect(s04.steps[0]?.run[0]).toContain("kubectl -n boutique patch deployment cartservice --type=json -p [{");
  });

  it("keeps S01 without on-call steps and the patch JSON parseable", () => {
    expect(catalog[0]?.steps).toEqual([]);
    const s02 = catalog.find((s) => s.id === "S02")!;
    const json = s02.steps[0]!.run[0]!.split(" -p ")[1]!;
    expect(JSON.parse(json).spec.template.spec.containers[0].securityContext.privileged).toBe(true);
  });

  it("never carries a real-looking secret value in S03", () => {
    const text = readFileSync("scenarios/S03-plaintext-secret.yaml", "utf8");
    expect(text).toContain("STRIPE_API_KEY=");
    expect(text).not.toMatch(/sk_(live|test)_/);
  });
});

describe("loadCatalog validation", () => {
  it("accepts a minimal valid scenario and an optional waitFor and git", () => {
    const dir = mutate((s) => {
      s.waitFor = { event: "OOMKilled", target: "cartservice", timeoutMin: 5 };
      s.expect.git = [{ file: "a.yaml", path: "spec", mustContain: "x" }];
    });
    const [s] = loadCatalog(dir);
    expect(s?.waitFor?.timeoutMin).toBe(5);
    expect(s?.expect.git).toHaveLength(1);
  });

  it("accepts a positive afterSec on waitFor", () => {
    const dir = mutate((s) => (s.waitFor = { event: "OOMKilled", target: "a", timeoutMin: 1, afterSec: 90 }));
    expect(loadCatalog(dir)[0]?.waitFor?.afterSec).toBe(90);
  });

  it("sorts by id", () => {
    const b = { ...VALID, id: "S10" };
    const dir = catalogWith({ "b.yaml": b, "a.yaml": VALID, "ignored.txt": "x" });
    expect(loadCatalog(dir).map((s) => s.id)).toEqual(["S10", "S99"]);
  });

  it("ignores subdirectories and non-yaml files", () => {
    const dir = catalogWith({ "a.yaml": VALID });
    mkdirSync(join(dir, "sub.yaml"));
    expect(loadCatalog(dir)).toHaveLength(1);
  });

  it("rejects duplicate ids naming both files", () => {
    const dir = catalogWith({ "a.yaml": VALID, "b.yaml": VALID });
    expect(() => loadCatalog(dir)).toThrow(/b\.yaml.*duplicate id S99/);
  });

  it("rejects a file that is not valid YAML", () => {
    const dir = catalogWith({ "bad.yaml": "id: [unclosed" });
    expect(() => loadCatalog(dir)).toThrow(/bad\.yaml/);
  });

  it("rejects a file whose root is not a mapping", () => {
    const dir = catalogWith({ "list.yaml": "- 1\n- 2\n" });
    expect(() => loadCatalog(dir)).toThrow(/list\.yaml: .*mapping/);
  });

  const cases: [string, (s: Record<string, any>) => void, RegExp][] = [
    ["missing id", (s) => delete s.id, /S99-demo\.yaml: id/],
    ["bad id", (s) => (s.id = "x1"), /S99-demo\.yaml: id/],
    ["empty slug", (s) => (s.slug = ""), /slug/],
    ["missing title", (s) => delete s.title, /title/],
    ["bad class", (s) => (s.class = "weird"), /class/],
    ["missing expect", (s) => delete s.expect, /expect/],
    ["bad verdict", (s) => (s.expect.verdicts = ["NOPE"]), /expect\.verdicts\[0\]/],
    ["empty verdicts", (s) => (s.expect.verdicts = []), /expect\.verdicts/],
    ["missing note", (s) => delete s.expect.note, /expect\.note/],
    ["git not a list", (s) => (s.expect.git = "x"), /expect\.git/],
    ["git entry incomplete", (s) => (s.expect.git = [{ file: "a" }]), /expect\.git\[0\]\.path/],
    ["git entry not a mapping", (s) => (s.expect.git = [1]), /expect\.git\[0\]/],
    ["no sources", (s) => (s.source = []), /source/],
    ["source without url", (s) => (s.source = [{ quote: "q" }]), /source\[0\]\.url/],
    ["source with non-http url", (s) => (s.source = [{ url: "ftp://x", quote: "q" }]), /source\[0\]\.url/],
    ["source without quote", (s) => (s.source = [{ url: "https://x" }]), /source\[0\]\.quote/],
    ["steps not a list", (s) => (s.steps = {}), /steps/],
    ["step not a mapping", (s) => (s.steps = ["x"]), /steps\[0\]/],
    ["bad offset", (s) => (s.steps[0].at = "00:00"), /steps\[0\]\.at/],
    ["empty run", (s) => (s.steps[0].run = []), /steps\[0\]\.run/],
    ["run not kubectl", (s) => (s.steps[0].run = ["rm -rf /"]), /steps\[0\]\.run\[0\]/],
    ["run entry not a string", (s) => (s.steps[0].run = [1]), /steps\[0\]\.run\[0\]/],
    ["step note missing", (s) => delete s.steps[0].note, /steps\[0\]\.note/],
    ["waitFor not a mapping", (s) => (s.waitFor = 3), /waitFor/],
    ["waitFor bad event", (s) => (s.waitFor = { event: "Evicted", target: "a", timeoutMin: 1 }), /waitFor\.event/],
    ["waitFor bad target", (s) => (s.waitFor = { event: "OOMKilled", target: "", timeoutMin: 1 }), /waitFor\.target/],
    ["waitFor bad timeout", (s) => (s.waitFor = { event: "OOMKilled", target: "a", timeoutMin: 0 }), /waitFor\.timeoutMin/],
    ["waitFor zero afterSec", (s) => (s.waitFor = { event: "OOMKilled", target: "a", timeoutMin: 1, afterSec: 0 }), /waitFor\.afterSec/],
    ["waitFor negative afterSec", (s) => (s.waitFor = { event: "OOMKilled", target: "a", timeoutMin: 1, afterSec: -5 }), /waitFor\.afterSec/],
    ["waitFor non-numeric afterSec", (s) => (s.waitFor = { event: "OOMKilled", target: "a", timeoutMin: 1, afterSec: "2m" }), /waitFor\.afterSec/],
  ];
  it.each(cases)("rejects %s", (_name, change, pattern) => {
    expect(() => loadCatalog(mutate(change))).toThrow(pattern);
  });
});
