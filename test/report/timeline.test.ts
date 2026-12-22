import { describe, expect, it } from "vitest";
import type { Facts } from "../../src/report/facts.ts";
import { renderTimeline } from "../../src/report/timeline.ts";

const local = (day: number, h: number, m: number): string => new Date(2026, 11, day, h, m).toISOString();

function facts(startedAt: string, endedAt: string): Facts {
  return { startedAt, endedAt, restarts: [], timeline: { drifts: [], verdicts: [], ooms: [] } } as unknown as Facts;
}

/** The axis labels as `[x, text]`. */
function axisLabels(svg: string): [number, string][] {
  return [...svg.matchAll(/<text x="([\d.]+)" y="24"[^>]*>(\d\d:\d\d)<\/text>/g)].map((m) => [Number(m[1]), m[2] as string]);
}

describe("renderTimeline axis labels", () => {
  it("does not draw an hour label within 40 px of the end label", () => {
    const labels = axisLabels(renderTimeline(facts(local(21, 0, 14), local(21, 8, 3))));
    expect(labels.map((l) => l[1])).toEqual(["00:14", "02:00", "04:00", "06:00", "08:03"]);
    expect(labels.filter((l) => l[1] === "08:00")).toHaveLength(0);
  });

  it("does not draw an hour label within 40 px of the start label", () => {
    const labels = axisLabels(renderTimeline(facts(local(21, 23, 55), local(22, 6, 0))));
    expect(labels.map((l) => l[1])).toEqual(["23:55", "02:00", "04:00", "06:00"]);
  });

  it("keeps hour labels that have room", () => {
    const labels = axisLabels(renderTimeline(facts(local(21, 0, 14), local(21, 8, 0))));
    expect(labels.map((l) => l[1])).toEqual(["00:14", "02:00", "04:00", "06:00", "08:00"]);
  });
});
