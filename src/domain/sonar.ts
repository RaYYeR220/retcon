import type { GateCondition, GateStatus, SonarIssue, SonarRule } from "../ports/sonar.ts";

type Json = Record<string, any>;

/** The gate as SonarQube reports it, from either the Web API or the MCP server. */
export function toGate(ps: Json): GateStatus {
  const conditions: GateCondition[] = ((ps.conditions as Json[] | undefined) ?? []).map((c) => ({
    metric: String(c.metricKey),
    status: String(c.status),
    actual: c.actualValue ?? null,
    threshold: c.errorThreshold ?? null,
  }));
  return { status: String(ps.status ?? "NONE"), conditions };
}

export function toIssue(i: Json): SonarIssue {
  const line = i.line ?? i.textRange?.startLine;
  return {
    key: String(i.key),
    rule: String(i.rule),
    severity: String(i.severity ?? i.impacts?.[0]?.severity ?? ""),
    message: String(i.message),
    component: String(i.component),
    line: typeof line === "number" ? line : null,
  };
}

const INLINE_TAGS = new Set(["a", "b", "i", "u", "em", "tt", "code", "span", "strong"]);
const WHY_HEADING = "Why is this an issue?";
const ENTITIES: [string, string][] = [["&nbsp;", " "], ["&lt;", "<"], ["&gt;", ">"], ["&quot;", '"'], ["&#39;", "'"], ["&amp;", "&"]];

/** At most `max` characters: a longer text is cut and ends in an ellipsis. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function tagName(tag: string): string {
  const match = /^\/?([A-Za-z0-9]+)/.exec(tag);
  return match ? match[1].toLowerCase() : "";
}

function dropTags(html: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = html.indexOf("<", at);
    const close = open < 0 ? -1 : html.indexOf(">", open);
    if (close < 0) return out + html.slice(at);
    out += html.slice(at, open) + (INLINE_TAGS.has(tagName(html.slice(open + 1, close))) ? "" : " ");
    at = close + 1;
  }
}

/** HTML as plain text: tags dropped, the common entities decoded, white space collapsed. */
export function stripHtml(html: string): string {
  const decoded = ENTITIES.reduce((text, [entity, plain]) => text.split(entity).join(plain), dropTags(html));
  return decoded.split(/\s+/).filter((w) => w !== "").join(" ");
}

function whySection(html: string): string {
  const at = html.indexOf(WHY_HEADING);
  if (at < 0) return html;
  const heading = html.indexOf("</h2>", at);
  const from = heading < 0 ? at + WHY_HEADING.length : heading + "</h2>".length;
  const end = html.indexOf("<h2", from);
  return end < 0 ? html.slice(from) : html.slice(from, end);
}

/** The "Why is this an issue?" section of a rule description as plain text, at most `max` characters. */
export function whyText(html: string, max = 600): string {
  return clip(stripHtml(whySection(html)), max);
}

function sectionsHtml(sections: Json[]): string {
  const root = sections.find((s) => s.key === "root_cause");
  return (root ? [root] : sections).map((s) => String(s.content ?? "")).join(" ");
}

function ruleHtml(r: Json): string {
  if (typeof r.htmlDesc === "string" && r.htmlDesc !== "") return r.htmlDesc;
  return Array.isArray(r.descriptionSections) ? sectionsHtml(r.descriptionSections) : "";
}

export function toRule(r: Json, source: "mcp" | "rest"): SonarRule {
  return {
    key: String(r.key),
    name: String(r.name ?? ""),
    severity: String(r.severity ?? r.impacts?.[0]?.severity ?? ""),
    type: String(r.type ?? ""),
    why: whyText(ruleHtml(r)),
    source,
  };
}
