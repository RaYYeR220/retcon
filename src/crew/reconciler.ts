import { refOf } from "../domain/cases.ts";
import { applyDefaults, flatten, valuesEqual } from "../domain/diff.ts";
import { isHpaTarget, revertOps as buildRevertOps } from "../domain/revert.ts";
import type { DriftCase, ResourceRef } from "../domain/types.ts";
import type { EffectsLedger } from "../durability/effects.ts";
import type { RunLog } from "../durability/runlog.ts";
import type { ClockPort } from "../ports/clock.ts";
import type { ClusterPort, PatchOp, PodStatus } from "../ports/cluster.ts";
import type { GitHostPort } from "../ports/githost.ts";

type Obj = Record<string, any>;

const sha7 = (sha: string): string => sha.slice(0, 7);

export function revertOps(desired: Obj, live: Obj, c: DriftCase, hpaTargets: ResourceRef[] = []): PatchOp[] {
  return buildRevertOps(desired, live, c, hpaTargets);
}

export function sameRef(a: ResourceRef, b: ResourceRef): boolean {
  return a.kind === b.kind && a.name === b.name && a.namespace === b.namespace;
}

async function desiredFor(githost: GitHostPort, sha: string, ref: ResourceRef): Promise<Obj> {
  const docs = await githost.renderDesired(sha);
  const found = docs.find((d) => sameRef(refOf(d), ref) || (d.kind === ref.kind && d.metadata?.name === ref.name && !d.metadata?.namespace));
  if (!found) throw new Error(`${ref.kind}/${ref.name} is not rendered at ${sha7(sha)}`);
  return found;
}

export async function revert(
  c: DriftCase,
  deps: { cluster: ClusterPort; githost: GitHostPort; ledger: EffectsLedger; log: RunLog; hpaTargets: ResourceRef[] },
): Promise<{ ops: number; replayed: boolean }> {
  const run = async (): Promise<number> => {
    const desired = await desiredFor(deps.githost, c.gitSha, c.ref);
    if (c.kind === "missing") {
      await deps.cluster.apply(desired);
      return 1;
    }
    const live = await deps.cluster.get(c.ref);
    if (!live) throw new Error(`${c.ref.kind}/${c.ref.name} is gone from the cluster`);
    const ops = buildRevertOps(desired, live, c, deps.hpaTargets);
    if (ops.length > 0) await deps.cluster.patch(c.ref, ops);
    return ops.length;
  };
  const done = await deps.ledger.once(`revert:${c.caseId}`, "revert", run);
  if (!done.replayed) {
    deps.log.line("reconciler", `reverted ${done.value} field(s) on ${c.ref.kind}/${c.ref.name} to Git @ ${sha7(c.gitSha)}`);
  }
  return { ops: done.value, replayed: done.replayed };
}

export type VerifyResult = { converged: boolean; healthy: boolean; restartsBefore: number; restartsAfter: number; detail: string };
type VerifyOpts = { settleMs: number; syncTimeoutMs: number; pollMs: number };
type VerifyDeps = {
  cluster: ClusterPort;
  githost: GitHostPort;
  clock: ClockPort;
  log: RunLog;
  argo: { namespace: string; app: string };
  /** Replicas on these targets belong to the autoscaler, so they are not compared. */
  hpaTargets?: ResourceRef[];
  /** When present, the targeted Argo CD sync is recorded under `sync:<caseId>` and runs once. */
  ledger?: EffectsLedger;
};

const REVISION_WAIT_MS = 90_000;

async function awaitRevision(mergeSha: string, deps: VerifyDeps, opts: VerifyOpts): Promise<boolean> {
  const { namespace, app } = deps.argo;
  await deps.cluster.argoRefresh(namespace, app);
  const started = deps.clock.now().getTime();
  for (;;) {
    if ((await deps.cluster.argoStatus(namespace, app)).revision === mergeSha) return true;
    if (deps.clock.now().getTime() - started >= Math.min(opts.syncTimeoutMs, REVISION_WAIT_MS)) return false;
    await deps.clock.sleep(opts.pollMs);
  }
}

async function syncCase(c: DriftCase, mergeSha: string, deps: VerifyDeps): Promise<void> {
  const { namespace, app } = deps.argo;
  const run = async (): Promise<boolean> => {
    await deps.cluster.argoSync(namespace, app, mergeSha, [c.ref]);
    return true;
  };
  if (deps.ledger) await deps.ledger.once(`sync:${c.caseId}`, "argo-sync", run);
  else await run();
}

function flattenSpec(obj: Obj): Map<string, unknown> {
  return flatten(obj.spec, "spec");
}

function pathsMatch(c: DriftCase, desired: Obj, live: Obj, hpaTargets: ResourceRef[]): string[] {
  const d = flattenSpec(desired);
  const l = flattenSpec(live);
  applyDefaults(desired, d, l);
  const skip = (path: string): boolean => path === "spec.replicas" && isHpaTarget(c.ref, hpaTargets);
  return c.changes.filter((ch) => !skip(ch.path) && !samePathValue(ch.path, d, l)).map((ch) => ch.path);
}

function samePathValue(path: string, d: Map<string, unknown>, l: Map<string, unknown>): boolean {
  if (!d.has(path)) return !l.has(path);
  return l.has(path) && valuesEqual(path, d.get(path), l.get(path));
}

async function matchesGit(c: DriftCase, sha: string, deps: VerifyDeps): Promise<string[]> {
  const desired = await desiredFor(deps.githost, sha, c.ref);
  const live = await deps.cluster.get(c.ref);
  if (!live) return c.changes.map((ch) => ch.path);
  return pathsMatch(c, desired, live, deps.hpaTargets ?? []);
}

const totalRestarts = (pods: PodStatus[]): number => pods.reduce((n, p) => n + p.restarts, 0);

function summarize(converged: boolean, healthy: boolean, before: number, after: number, mismatches: string[]): string {
  const state = converged ? "converged to Git" : `not converged (${mismatches.join(", ") || "Argo CD revision"})`;
  return `${state}; ${healthy ? "healthy" : "unhealthy"}; restarts ${before} → ${after}`;
}

async function awaitAndSync(c: DriftCase, mergeSha: string, deps: VerifyDeps, opts: VerifyOpts): Promise<boolean> {
  const reached = await awaitRevision(mergeSha, deps, opts);
  await syncCase(c, mergeSha, deps);
  return reached;
}

const DEFAULT_VERIFY_OPTS: VerifyOpts = { settleMs: 120_000, syncTimeoutMs: 10 * 60_000, pollMs: 10_000 };

export async function verify(
  c: DriftCase,
  expect: { kind: "revert" } | { kind: "merge"; mergeSha: string },
  deps: VerifyDeps,
  opts: VerifyOpts = DEFAULT_VERIFY_OPTS,
): Promise<VerifyResult> {
  const synced = expect.kind === "merge" ? await awaitAndSync(c, expect.mergeSha, deps, opts) : true;
  const sha = expect.kind === "merge" ? expect.mergeSha : c.gitSha;
  const mismatches = synced ? await matchesGit(c, sha, deps) : [];
  const before = await deps.cluster.pods(c.ref);
  await deps.clock.sleep(opts.settleMs);
  const after = await deps.cluster.pods(c.ref);
  const [restartsBefore, restartsAfter] = [totalRestarts(before), totalRestarts(after)];
  const converged = synced && mismatches.length === 0;
  const healthy = after.every((p) => p.ready) && restartsAfter <= restartsBefore;
  const detail = summarize(converged, healthy, restartsBefore, restartsAfter, mismatches);
  deps.log.line("reconciler", `verify ${c.ref.kind}/${c.ref.name}: ${detail}`);
  return { converged, healthy, restartsBefore, restartsAfter, detail };
}
