import { buildCases, WATCHED_KINDS } from "../domain/cases.ts";
import type { DriftCase } from "../domain/types.ts";
import { clockOf } from "../durability/runlog.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { ClusterPort } from "../ports/cluster.ts";
import type { GitHostPort } from "../ports/githost.ts";
import type { CaseMailbox } from "./mailbox.ts";
import type { SeenEntry, SeenStore } from "./seen.ts";

export type WatchDeps = {
  cluster: ClusterPort;
  githost: GitHostPort;
  mailbox: CaseMailbox;
  seen: SeenStore;
  log: RunLog;
  namespaces: string[];
  sessionId: string;
  now: () => Date;
};

export type WatchResult = { gitSha: string; cases: DriftCase[]; delivered: string[]; repeats: string[]; resolved: string[] };

const HOUR_MS = 3_600_000;

/** A repeat is logged when its lastSeen moves into a later hour-since-firstSeen than the previous tick. */
function dueForReminder(before: SeenEntry, after: SeenEntry): boolean {
  const first = Date.parse(before.firstSeen);
  const hours = (iso: string) => Math.floor((Date.parse(iso) - first) / HOUR_MS);
  return hours(after.lastSeen) > hours(before.lastSeen);
}

function announcement(c: DriftCase): string {
  const what = `${c.ref.kind}/${c.ref.name}`;
  if (c.kind === "missing") return `drift on ${what}: is in Git but missing live → case ${c.caseId}`;
  if (c.kind === "extra") return `drift on ${what}: exists live but not in Git (created by ${c.changes[0]?.manager ?? "unknown"}) → case ${c.caseId}`;
  const manager = c.changes[0]?.manager;
  const by = manager ? `by ${manager}` : "by unknown (a removal leaves no field owner)";
  return `drift on ${what}: ${c.changes.length} field(s) ${by} → case ${c.caseId}`;
}

function announce(d: WatchDeps, c: DriftCase, deliveryId: string): void {
  d.log.line("watchman", announcement(c), { caseId: c.caseId, deliveryId });
}

/** The case as handed to a worker: from the second episode on, its id carries the episode. */
function forEpisode(c: DriftCase, episode: number): DriftCase {
  return episode > 1 ? { ...c, caseId: `${c.caseId}-e${episode}` } : c;
}

async function handleCase(d: WatchDeps, c: DriftCase, now: string, out: WatchResult): Promise<void> {
  const before = d.seen.get(c.caseId);
  const { entry } = d.seen.upsert(c, now);
  if (!entry.delivered) {
    const delivered = forEpisode(c, entry.episode);
    const { deliveryId } = await d.mailbox.deliver(d.sessionId, delivered);
    d.seen.markDelivered(c.caseId);
    out.delivered.push(delivered.caseId);
    announce(d, delivered, deliveryId);
    return;
  }
  out.repeats.push(c.caseId);
  if (before && dueForReminder(before, entry)) {
    d.log.line("watchman", `case ${c.caseId} still drifting since ${clockOf(entry.firstSeen, false)}`, { caseId: c.caseId });
  }
}

export async function watchTick(d: WatchDeps): Promise<WatchResult> {
  const now = d.now().toISOString();
  const gitSha = await d.githost.syncFleet();
  const desired = await d.githost.renderDesired(gitSha);
  const live = await d.cluster.listLive(d.namespaces, WATCHED_KINDS);
  const cases = buildCases(desired, live, gitSha, now);
  const out: WatchResult = { gitSha, cases, delivered: [], repeats: [], resolved: [] };
  for (const c of cases) await handleCase(d, c, now, out);
  const gone = d.seen.resolveMissing(new Set(cases.map((c) => c.caseId)), now);
  for (const e of gone) {
    out.resolved.push(e.caseId);
    d.log.line("watchman", `case ${e.caseId} resolved (live matches Git again)`, { caseId: e.caseId });
  }
  d.log.line("watchman", `tick: ${cases.length} open, ${out.delivered.length} new, ${out.resolved.length} resolved @ ${gitSha.slice(0, 7)}`);
  return out;
}
