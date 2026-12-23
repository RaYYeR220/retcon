import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { Verdict } from "../domain/types.ts";

export type ScenarioClass = "hotfix" | "debug-leftover" | "secret" | "manual-scale" | "controller-noise" | "stray-object";

export type Scenario = {
  id: string;
  slug: string;
  title: string;
  class: ScenarioClass;
  expect: { verdicts: Verdict[]; git?: { file: string; path: string; mustContain: string }[]; note: string };
  source: { url: string; quote: string }[];
  steps: { at: string; run: string[]; note: string }[];
  waitFor?: { event: "OOMKilled"; target: string; timeoutMin: number; afterSec?: number };
};

const CLASSES: readonly string[] = ["hotfix", "debug-leftover", "secret", "manual-scale", "controller-noise", "stray-object"];
const VERDICTS: readonly string[] = ["KEEP", "KEEP_CLEAN", "REVERT", "IGNORE", "ESCALATE"];
const ID_PATTERN = /^S\d{2,}$/;
const OFFSET_PATTERN = /^\+\d{2}:\d{2}$/;

type Obj = Record<string, unknown>;

class ScenarioError extends Error {
  constructor(file: string, field: string, problem: string) {
    super(`${file}: ${field}: ${problem}`);
    this.name = "ScenarioError";
  }
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Validation helpers bound to one file, so every failure names the file and the field. */
class Checker {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  fail(field: string, problem: string): never {
    throw new ScenarioError(this.file, field, problem);
  }

  obj(value: unknown, field: string): Obj {
    if (!isObj(value)) this.fail(field, "expected a mapping");
    return value;
  }

  str(value: unknown, field: string, pattern?: RegExp): string {
    if (typeof value !== "string" || value.trim() === "") this.fail(field, "expected a non-empty string");
    if (pattern && !pattern.test(value)) this.fail(field, `"${value}" does not match ${pattern}`);
    return value;
  }

  oneOf<T extends string>(value: unknown, field: string, allowed: readonly string[]): T {
    if (typeof value !== "string" || !allowed.includes(value)) {
      this.fail(field, `expected one of ${allowed.join(", ")}`);
    }
    return value as T;
  }

  list(value: unknown, field: string, minLength = 0): unknown[] {
    if (!Array.isArray(value)) this.fail(field, "expected a list");
    if (value.length < minLength) this.fail(field, `expected at least ${minLength} item(s)`);
    return value;
  }
}

function checkExpect(c: Checker, raw: unknown): Scenario["expect"] {
  const e = c.obj(raw, "expect");
  const verdicts = c.list(e.verdicts, "expect.verdicts", 1).map((v, i) => c.oneOf<Verdict>(v, `expect.verdicts[${i}]`, VERDICTS));
  const note = c.str(e.note, "expect.note");
  if (e.git === undefined) return { verdicts, note };
  const git = c.list(e.git, "expect.git").map((g, i) => {
    const f = `expect.git[${i}]`;
    const o = c.obj(g, f);
    return { file: c.str(o.file, `${f}.file`), path: c.str(o.path, `${f}.path`), mustContain: c.str(o.mustContain, `${f}.mustContain`) };
  });
  return { verdicts, git, note };
}

function checkSources(c: Checker, raw: unknown): Scenario["source"] {
  return c.list(raw, "source", 1).map((s, i) => {
    const f = `source[${i}]`;
    const o = c.obj(s, f);
    return { url: c.str(o.url, `${f}.url`, /^https?:\/\/\S+$/), quote: c.str(o.quote, `${f}.quote`) };
  });
}

function checkSteps(c: Checker, raw: unknown): Scenario["steps"] {
  return c.list(raw, "steps").map((s, i) => {
    const f = `steps[${i}]`;
    const o = c.obj(s, f);
    const run = c.list(o.run, `${f}.run`, 1).map((r, j) => c.str(r, `${f}.run[${j}]`, /^kubectl(\s|$)/));
    return { at: c.str(o.at, `${f}.at`, OFFSET_PATTERN), run, note: c.str(o.note, `${f}.note`) };
  });
}

function positive(c: Checker, value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) c.fail(field, "expected a positive number");
  return value;
}

function checkWaitFor(c: Checker, raw: unknown): Scenario["waitFor"] {
  if (raw === undefined) return undefined;
  const o = c.obj(raw, "waitFor");
  const event = c.oneOf<"OOMKilled">(o.event, "waitFor.event", ["OOMKilled"]);
  const target = c.str(o.target, "waitFor.target");
  const timeoutMin = positive(c, o.timeoutMin, "waitFor.timeoutMin");
  if (o.afterSec === undefined) return { event, target, timeoutMin };
  return { event, target, timeoutMin, afterSec: positive(c, o.afterSec, "waitFor.afterSec") };
}

function validate(file: string, doc: unknown): Scenario {
  const c: Checker = new Checker(file);
  if (!isObj(doc)) c.fail("(root)", "expected a mapping at the top level");
  const scenario: Scenario = {
    id: c.str(doc.id, "id", ID_PATTERN),
    slug: c.str(doc.slug, "slug"),
    title: c.str(doc.title, "title"),
    class: c.oneOf<ScenarioClass>(doc.class, "class", CLASSES),
    expect: checkExpect(c, doc.expect),
    source: checkSources(c, doc.source),
    steps: checkSteps(c, doc.steps),
  };
  const waitFor = checkWaitFor(c, doc.waitFor);
  if (waitFor) scenario.waitFor = waitFor;
  return scenario;
}

function parseFile(dir: string, file: string): Scenario {
  let doc: unknown;
  try {
    doc = parse(readFileSync(path.join(dir, file), "utf8"));
  } catch (err) {
    throw new Error(`${file}: invalid YAML: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  return validate(file, doc);
}

/** Every `*.yaml` scenario in `dir`, validated and sorted by id. Throws naming the file and field. */
export function loadCatalog(dir: string): Scenario[] {
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".yaml"))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  const seen = new Map<string, string>();
  const scenarios = files.map((file) => {
    const s = parseFile(dir, file);
    const first = seen.get(s.id);
    if (first) throw new Error(`${file}: duplicate id ${s.id} (also in ${first})`);
    seen.set(s.id, file);
    return s;
  });
  return scenarios.sort((a, b) => a.id.localeCompare(b.id));
}
