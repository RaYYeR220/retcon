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

type Box = { left: number; right: number; y: number; text: string };

/** Restart label boxes, estimating the text width from the character count (6.5 px a character, centred on x). */
function restartBoxes(svg: string): Box[] {
  return [...svg.matchAll(/<text class="restart-label" x="([\d.]+)" y="([\d.]+)"[^>]*>([^<]+)<\/text>/g)].map((m) => {
    const text = m[3] as string;
    const half = (text.length * 6.5) / 2;
    return { left: Number(m[1]) - half, right: Number(m[1]) + half, y: Number(m[2]), text };
  });
}

describe("renderTimeline restart labels", () => {
  it("keeps close restart labels from overlapping", () => {
    const f = facts(local(21, 18, 5), local(22, 5, 0));
    f.restarts = [local(21, 19, 56), local(21, 20, 51), local(21, 21, 7)].map((resumedAt) => ({ resumedAt })) as unknown as Facts["restarts"];
    const boxes = restartBoxes(renderTimeline(f));
    expect(boxes).toHaveLength(3);
    expect(boxes.map((b) => b.text.slice(-5))).toEqual(["19:56", "20:51", "21:07"]);
    for (const a of boxes) {
      for (const b of boxes) {
        if (a !== b && a.y === b.y) expect(a.right <= b.left || b.right <= a.left).toBe(true);
      }
    }
  });

  it("keeps the full label when restarts are far apart", () => {
    const f = facts(local(21, 18, 5), local(22, 5, 0));
    f.restarts = [local(21, 19, 0), local(21, 23, 0)].map((resumedAt) => ({ resumedAt })) as unknown as Facts["restarts"];
    expect(restartBoxes(renderTimeline(f)).map((b) => b.text)).toEqual(["restart 19:00", "restart 23:00"]);
  });
});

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
