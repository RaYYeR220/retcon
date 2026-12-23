import { hhmm } from "./facts.ts";
import type { Facts } from "./facts.ts";

export const VERDICT_COLOR = { merged: "#2f9e44", reverted: "#3b5bdb", ignored: "#adb5bd", escalated: "#e8590c" } as const;
const OOM_COLOR = "#c92a2a";
const INK = "#1c2230";
const PAPER = "#f7f5f0";
const HAIR = "rgba(28,34,48,.12)";
const MUTED = "#5c6577";

const WIDTH = 760;
const LEFT = 150;
const RIGHT = 20;
const TOP = 34;
const LANE = 26;
const AXIS_GAP = 22;
const HOUR_MS = 3_600_000;

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);
const ms = (iso: string): number => new Date(iso).getTime();

type Mark = { ref: string; at: number };

function span(f: Facts): { from: number; to: number } | null {
  const times = [f.startedAt, f.endedAt, ...f.timeline.drifts.map((d) => d.at), ...f.timeline.verdicts.map((v) => v.at), ...f.timeline.ooms.map((o) => o.at)]
    .filter((t): t is string => t !== null)
    .map(ms)
    .filter(Number.isFinite);
  if (times.length === 0) return null;
  const from = f.startedAt ? ms(f.startedAt) : Math.min(...times);
  const to = f.endedAt ? ms(f.endedAt) : Math.max(...times);
  return to > from ? { from, to } : { from, to: from + HOUR_MS };
}

/** Every resource with something to plot, in the order it first had activity. */
function lanesOf(f: Facts, inRange: (t: number) => boolean): string[] {
  const all: Mark[] = [...f.timeline.drifts, ...f.timeline.verdicts, ...f.timeline.ooms].map((m) => ({ ref: m.ref, at: ms(m.at) })).filter((m) => inRange(m.at));
  const first = new Map<string, number>();
  for (const m of all) first.set(m.ref, Math.min(first.get(m.ref) ?? Number.POSITIVE_INFINITY, m.at));
  return [...first.entries()].sort((a, b) => a[1] - b[1]).map(([ref]) => ref);
}

function hourTicks(from: number, to: number): number[] {
  const first = new Date(from);
  first.setMinutes(0, 0, 0);
  const ticks: number[] = [];
  for (let t = first.getTime() + HOUR_MS; t < to; t += HOUR_MS) ticks.push(t);
  return ticks;
}

/** An hour tick's label needs this many pixels between it and the start or end label. */
const LABEL_CLEARANCE = 40;

const clearOfEnds = (tickX: number, startX: number, endX: number): boolean => tickX - startX >= LABEL_CLEARANCE && endX - tickX >= LABEL_CLEARANCE;

const CHAR_W = 6.5;
const LABEL_GAP = 6;
const ROW_H = 14;
const MAX_ROWS = 2;

type Placed = { x: number; text: string; row: number };

/** Put each restart label on the first row where it clears the previous one; drop the word "restart" when two rows are not enough. */
function placeRestartLabels(items: { x: number; time: string }[]): Placed[] {
  const rightEdge: number[] = Array.from({ length: MAX_ROWS }, () => Number.NEGATIVE_INFINITY);
  const placed: Placed[] = [];
  for (const item of [...items].sort((a, b) => a.x - b.x)) {
    const fit = (text: string): number => {
      const left = item.x - (text.length * CHAR_W) / 2;
      return rightEdge.findIndex((edge) => left >= edge + LABEL_GAP);
    };
    let text = `restart ${item.time}`;
    let row = fit(text);
    if (row < 0) {
      text = item.time;
      row = Math.max(fit(text), 0);
    }
    rightEdge[row] = item.x + (text.length * CHAR_W) / 2;
    placed.push({ x: item.x, text, row });
  }
  return placed;
}

const shortName = (ref: string): string => ref.slice(ref.indexOf("/") + 1);

/** The night as one calm inline SVG: a track with hour ticks, one lane per resource, marks at the moments things happened. */
export function renderTimeline(f: Facts): string {
  const range = span(f);
  if (range === null) return "";
  const { from, to } = range;
  const inRange = (t: number): boolean => Number.isFinite(t) && t >= from && t <= to;
  const lanes = lanesOf(f, inRange);
  const plotW = WIDTH - LEFT - RIGHT;
  const x = (t: number): number => LEFT + ((t - from) / (to - from)) * plotW;
  const restarts = placeRestartLabels(f.restarts.filter((r) => inRange(ms(r.resumedAt))).map((r) => ({ x: x(ms(r.resumedAt)), time: hhmm(r.resumedAt) })));
  const rows = restarts.reduce((n, r) => Math.max(n, r.row + 1), 1);
  const baseHeight = TOP + AXIS_GAP + lanes.length * LANE + 14;
  const height = baseHeight + (rows - 1) * ROW_H;
  const laneY = (ref: string): number => TOP + AXIS_GAP + lanes.indexOf(ref) * LANE + LANE / 2;
  const out: string[] = [];
  out.push(`<svg viewBox="0 0 ${WIDTH} ${height}" width="100%" role="img" aria-label="Timeline of the night" font-family="system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif" font-size="12" style="display:block;height:auto">`);
  out.push(`<line x1="${LEFT}" y1="${TOP}" x2="${WIDTH - RIGHT}" y2="${TOP}" stroke="${INK}" stroke-opacity=".45" stroke-width=".75"/>`);
  for (const t of [from, ...hourTicks(from, to), to]) {
    const label = hhmm(new Date(t).toISOString());
    const anchor = t === from ? "start" : t === to ? "end" : "middle";
    out.push(`<line x1="${x(t).toFixed(1)}" y1="${TOP - 4}" x2="${x(t).toFixed(1)}" y2="${TOP}" stroke="${INK}" stroke-opacity=".45" stroke-width=".75"/>`);
    if (t === from || t === to || (new Date(t).getHours() % 2 === 0 && clearOfEnds(x(t), x(from), x(to)))) out.push(`<text x="${x(t).toFixed(1)}" y="${TOP - 10}" text-anchor="${anchor}" fill="${MUTED}">${label}</text>`);
  }
  for (const ref of lanes) {
    const y = laneY(ref);
    out.push(`<line x1="${LEFT}" y1="${y}" x2="${WIDTH - RIGHT}" y2="${y}" stroke="${HAIR}" stroke-width=".75"/>`);
    out.push(`<text x="${LEFT - 10}" y="${y + 4}" text-anchor="end" fill="${INK}">${esc(shortName(ref))}</text>`);
  }
  for (const r of restarts) {
    const rx = r.x.toFixed(1);
    const textY = baseHeight - 2 + r.row * ROW_H;
    out.push(`<line x1="${rx}" y1="${TOP}" x2="${rx}" y2="${textY - 12}" stroke="${INK}" stroke-opacity=".5" stroke-width="1" stroke-dasharray="4 3"/>`);
    out.push(`<text class="restart-label" x="${rx}" y="${textY}" text-anchor="middle" fill="${MUTED}">${r.text}</text>`);
  }
  for (const o of f.timeline.ooms.filter((m) => inRange(ms(m.at)))) {
    out.push(`<line x1="${x(ms(o.at)).toFixed(1)}" y1="${laneY(o.ref) - 6}" x2="${x(ms(o.at)).toFixed(1)}" y2="${laneY(o.ref) + 6}" stroke="${OOM_COLOR}" stroke-width="1.5"><title>${esc(shortName(o.ref))} OOM kill ${hhmm(o.at)}</title></line>`);
  }
  for (const d of f.timeline.drifts.filter((m) => inRange(ms(m.at)))) {
    out.push(`<circle cx="${x(ms(d.at)).toFixed(1)}" cy="${laneY(d.ref)}" r="6" fill="${PAPER}" stroke="${INK}" stroke-width="1"><title>${esc(shortName(d.ref))} drift detected ${hhmm(d.at)}</title></circle>`);
  }
  for (const v of f.timeline.verdicts.filter((m) => inRange(ms(m.at)))) {
    out.push(`<circle cx="${x(ms(v.at)).toFixed(1)}" cy="${laneY(v.ref)}" r="3.5" fill="${VERDICT_COLOR[v.action]}"><title>${esc(shortName(v.ref))} ${v.action} ${hhmm(v.at)}</title></circle>`);
  }
  out.push("</svg>");
  return out.join("");
}

/** One line of text under the timeline, no legend box. */
export const TIMELINE_LEGEND = "○ drift detected · ● verdict (kept, put back, ignored, needs you) · | OOM kill · dashed line: the crew restarted";
