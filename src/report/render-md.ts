import { sectionsOf, shiftHeader } from "./sections.ts";
import type { Bullet, Segment } from "./sections.ts";
import type { Facts } from "./facts.ts";

const text = (s: Segment): string => (typeof s === "string" ? s : `[${s.text}](${s.href})`);
const joinLine = (segments: Segment[]): string => segments.map(text).join("").trimEnd();

function bulletLines(bullet: Bullet): string[] {
  const [first = [], ...rest] = bullet;
  return [`- ${joinLine(first)}`, ...rest.map((l) => `  - ${joinLine(l)}`)];
}

export function renderMarkdown(facts: Facts, prose: string): string {
  const out = [`# Night shift report — ${facts.night}`, "", shiftHeader(facts), "", prose.trim(), ""];
  for (const section of sectionsOf(facts)) {
    out.push(`## ${section.title}`, "");
    out.push(...(section.plain ? [section.plain] : section.bullets.flatMap(bulletLines)), "");
  }
  return `${out.join("\n").trimEnd()}\n`;
}
