import { headline, sectionsOf } from "./sections.ts";
import type { Bullet, Segment } from "./sections.ts";
import type { Facts } from "./facts.ts";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c] as string);

/** Inline `**bold**` and `code` become tags; everything else is escaped. */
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

const STYLE = `
:root{--accent:#3b5bdb;--ink:#1c2230;--muted:#5c6577;--line:#e3e6ec}
*{box-sizing:border-box}
body{margin:0;background:#fff;color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:46rem;margin:0 auto;padding:2rem 1.25rem 4rem}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 1rem}
h2{font-size:1.05rem;margin:2.25rem 0 .75rem;padding-top:1.25rem;border-top:1px solid var(--line);color:var(--accent)}
.counts{margin:0 0 1.5rem;padding:.6rem 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);color:var(--muted);font-variant-numeric:tabular-nums}
p{margin:0 0 1rem}
ul{list-style:none;margin:0;padding:0}
li{padding:.6rem 0;border-bottom:1px solid var(--line)}
li:last-child{border-bottom:0}
.sub{color:var(--muted);font-size:.94rem;overflow-wrap:anywhere}
a{color:var(--accent)}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
`;

export function renderHtml(facts: Facts, prose: string): string {
  const sections = sectionsOf(facts).map((s) => {
    const body = s.plain ? `<p>${esc(s.plain)}</p>` : `<ul>${s.bullets.map(bulletHtml).join("")}</ul>`;
    return `<section><h2>${esc(s.title)}</h2>${body}</section>`;
  });
  const title = `Night shift report — ${facts.night}`;
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(title)}</title><style>${STYLE}</style></head><body><main>`,
    `<h1>${esc(title)}</h1>`,
    `<div class="counts">${esc(headline(facts))}</div>`,
    `<p>${esc(prose.trim())}</p>`,
    ...sections,
    "</main></body></html>",
    "",
  ].join("\n");
}
