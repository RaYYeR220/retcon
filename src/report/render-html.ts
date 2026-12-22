import { shiftHeader, sectionsOf } from "./sections.ts";
import type { Bullet, Section, Segment } from "./sections.ts";
import type { Facts } from "./facts.ts";
import { renderTimeline, TIMELINE_LEGEND, VERDICT_COLOR } from "./timeline.ts";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);

/** Inline `**bold**` becomes a tag; everything else is escaped. */
function inline(s: string): string {
  return esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

function segment(s: Segment): string {
  return typeof s === "string" ? inline(s) : `<a href="${esc(s.href)}">${esc(s.text)}</a>`;
}

function bulletHtml(bullet: Bullet): string {
  const [first = [], ...rest] = bullet;
  const detail = rest.map((l) => `<div class="sub">${l.map(segment).join("")}</div>`).join("");
  return `<li><div>${first.map(segment).join("")}</div>${detail}</li>`;
}

function cardHtml(bullet: Bullet): string {
  const [first = [], ...rest] = bullet;
  const detail = rest.map((l) => `<div class="sub">${l.map(segment).join("")}</div>`).join("");
  return `<div class="card"><div>${first.map(segment).join("")}</div>${detail}</div>`;
}

const STYLE = `
:root{--ink:#1c2230;--muted:#5c6577;--line:rgba(28,34,48,.12);--accent:#3b5bdb}
*{box-sizing:border-box}
body{margin:0;background:#f7f5f0;color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:52rem;margin:0 auto;padding:2rem 1.25rem 4rem}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 .35rem}
.shift{margin:0 0 1.5rem;color:var(--muted);font-variant-numeric:tabular-nums}
.counts{display:flex;flex-wrap:wrap;gap:1rem 2.5rem;margin:0 0 1.5rem;padding:1rem 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line)}
.count{min-width:5rem}
.count b{display:block;font-size:2.4rem;line-height:1.05;font-weight:600;font-variant-numeric:tabular-nums}
.count span{font-size:.8rem;color:var(--muted);text-transform:lowercase}
.timeline{margin:0 0 .4rem}
.legend{margin:0 0 1.5rem;font-size:.8rem;color:var(--muted)}
p{margin:0 0 1rem}
h2{font-size:1.05rem;margin:2.25rem 0 .75rem;padding-top:1.25rem;border-top:1px solid var(--line)}
ul{list-style:none;margin:0;padding:0}
li{padding:.6rem 0;border-bottom:1px solid var(--line)}
li:last-child{border-bottom:0}
.card{padding:.8rem 1rem;margin:0 0 .7rem;border:1px solid var(--line);border-left:3px solid ${VERDICT_COLOR.escalated};border-radius:4px;background:rgba(255,255,255,.55)}
.sub{color:var(--muted);font-size:.94rem;overflow-wrap:anywhere}
a{color:var(--accent)}
`;

function counts(f: Facts): string {
  const c = f.cases;
  const cell = (n: number, label: string, color: string): string => `<div class="count"><b style="color:${color}">${n}</b><span>${label}</span></div>`;
  return `<div class="counts">${[cell(c.merged.length, "kept", VERDICT_COLOR.merged), cell(c.reverted.length, "put back", VERDICT_COLOR.reverted), cell(c.ignored.length, "ignored", VERDICT_COLOR.ignored), cell(c.escalated.length, "needs you", VERDICT_COLOR.escalated)].join("")}</div>`;
}

function sectionHtml(s: Section): string {
  if (s.plain) return `<section><h2>${esc(s.title)}</h2><p>${esc(s.plain)}</p></section>`;
  const body = s.title === "Needs you" ? s.bullets.map(cardHtml).join("") : `<ul>${s.bullets.map(bulletHtml).join("")}</ul>`;
  return `<section><h2>${esc(s.title)}</h2>${body}</section>`;
}

/** Needs you comes first, then the rest in the order `sectionsOf` gives them. */
function orderedSections(f: Facts): Section[] {
  const all = sectionsOf(f);
  const first = all.find((s) => s.title === "Needs you");
  return first ? [first, ...all.filter((s) => s !== first)] : all;
}

export function renderHtml(facts: Facts, prose: string): string {
  const title = `Night shift report — ${facts.night}`;
  const timeline = renderTimeline(facts);
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(title)}</title><style>${STYLE}</style></head><body><main>`,
    `<h1>${esc(title)}</h1>`,
    `<div class="shift">${esc(shiftHeader(facts))}</div>`,
    counts(facts),
    ...(timeline ? [`<div class="timeline">${timeline}</div>`, `<div class="legend">${esc(TIMELINE_LEGEND)}</div>`] : []),
    `<p>${esc(prose.trim())}</p>`,
    ...orderedSections(facts).map(sectionHtml),
    "</main></body></html>",
    "",
  ].join("\n");
}
