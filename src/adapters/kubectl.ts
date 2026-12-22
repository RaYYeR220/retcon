import type { ResourceRef } from "../domain/types.ts";
import type { ArgoStatus, ClusterPort, ContainerUsage, PatchOp, PodStatus, Rollout } from "../ports/cluster.ts";
import type { Exec, ExecResult } from "../ports/exec.ts";

type Json = Record<string, any>;

export class KubectlError extends Error {
  readonly command: string;
  readonly stderr: string;
  readonly code: number;
  constructor(command: string, stderr: string, code: number) {
    super(`${command} failed (exit ${code}): ${stderr.trim()}`);
    this.name = "KubectlError";
    this.command = command;
    this.stderr = stderr;
    this.code = code;
  }
}

const FIELD_MANAGER = "retcon";

export function kubectlCluster(exec: Exec, opts: { context?: string; bin?: string } = {}): ClusterPort {
  const bin = opts.bin ?? "kubectl";
  const base = opts.context ? ["--context", opts.context] : [];

  async function raw(args: string[], input?: string): Promise<ExecResult> {
    const full = [...base, ...args];
    const res = await exec(bin, full, input === undefined ? undefined : { input });
    if (res.code !== 0 && !isNotFound(res)) {
      throw new KubectlError(`${bin} ${full.join(" ")}`, res.stderr, res.code);
    }
    return res;
  }

  async function json(args: string[]): Promise<Json> {
    const res = await raw(args);
    if (res.code !== 0) throw new KubectlError(`${bin} ${args.join(" ")}`, res.stderr, res.code);
    return JSON.parse(res.stdout) as Json;
  }

  async function getRef(ref: ResourceRef): Promise<Json | null> {
    const res = await raw(["get", `${ref.kind}/${ref.name}`, "-n", ref.namespace, "-o", "json", "--show-managed-fields"]);
    return res.code === 0 ? (JSON.parse(res.stdout) as Json) : null;
  }

  async function selectorOf(ref: ResourceRef): Promise<string> {
    const deploy = await getRef(ref);
    const labels: Record<string, string> = deploy?.spec?.selector?.matchLabels ?? {};
    return Object.entries(labels).map(([k, v]) => `${k}=${v}`).join(",");
  }

  return {
    async listLive(namespaces, kinds) {
      const out: Json[] = [];
      for (const ns of namespaces) {
        const list = await json(["get", kinds.join(","), "-n", ns, "-o", "json", "--show-managed-fields"]);
        out.push(...((list.items as Json[] | undefined) ?? []));
      }
      return out;
    },
    get: getRef,
    async events(ref) {
      const own = await json(["get", "events", "-n", ref.namespace, "--field-selector", `involvedObject.name=${ref.name}`, "-o", "json"]);
      const all = await json(["get", "events", "-n", ref.namespace, "-o", "json"]);
      const prefix = `${ref.name}-`;
      const podEvents = ((all.items as Json[] | undefined) ?? []).filter((e) => String(e.involvedObject?.name ?? "").startsWith(prefix));
      return mergeEvents((own.items as Json[] | undefined) ?? [], podEvents);
    },
    async rollouts(ref) {
      const selector = await selectorOf(ref);
      if (selector === "") return [];
      const list = await json(["get", "rs", "-n", ref.namespace, "-l", selector, "-o", "json"]);
      return ((list.items as Json[] | undefined) ?? []).map(toRollout).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async pods(ref) {
      const selector = await selectorOf(ref);
      if (selector === "") return [];
      const list = await json(["get", "pods", "-n", ref.namespace, "-l", selector, "-o", "json"]);
      return ((list.items as Json[] | undefined) ?? []).map(toPodStatus);
    },
    async usage(ref) {
      try {
        const selector = await selectorOf(ref);
        if (selector === "") return [];
        const path = `/apis/metrics.k8s.io/v1beta1/namespaces/${ref.namespace}/pods?labelSelector=${encodeURIComponent(selector)}`;
        return toUsage(await json(["get", "--raw", path]));
      } catch {
        return [];
      }
    },
    async patch(ref, ops: PatchOp[]) {
      await raw(["patch", `${ref.kind}/${ref.name}`, "-n", ref.namespace, "--type=json", `--field-manager=${FIELD_MANAGER}`, "-p", JSON.stringify(ops)]);
    },
    async apply(obj) {
      await raw(["apply", "--server-side", "--force-conflicts", `--field-manager=${FIELD_MANAGER}`, "-f", "-"], JSON.stringify(obj));
    },
    async hpaTargets(namespace) {
      const list = await json(["get", "hpa", "-n", namespace, "-o", "json"]);
      return ((list.items as Json[] | undefined) ?? [])
        .map((h) => h.spec?.scaleTargetRef as Json | undefined)
        .filter((t): t is Json => t !== undefined)
        .map((t) => ({ apiVersion: String(t.apiVersion), kind: String(t.kind), namespace, name: String(t.name) }));
    },
    async argoStatus(namespace, app): Promise<ArgoStatus> {
      const a = await json(["get", "application", app, "-n", namespace, "-o", "json"]);
      return {
        revision: a.status?.sync?.revision ?? "",
        sync: a.status?.sync?.status ?? "Unknown",
        health: a.status?.health?.status ?? "Unknown",
      };
    },
    async argoRefresh(namespace, app) {
      await raw(["annotate", "application", app, "-n", namespace, "argocd.argoproj.io/refresh=normal", "--overwrite"]);
    },
    async argoSync(namespace, app, revision, resources) {
      await raw(["-n", namespace, "patch", "application", app, "--type", "merge", "-p", syncPatch(revision, resources)]);
    },
  };
}

function syncPatch(revision: string, resources: ResourceRef[]): string {
  const targets = resources.map((r) => ({ group: groupOf(r.apiVersion), kind: r.kind, name: r.name, namespace: r.namespace }));
  return JSON.stringify({ operation: { initiatedBy: { username: "retcon" }, sync: { revision, resources: targets } } });
}

function groupOf(apiVersion: string): string {
  const slash = apiVersion.indexOf("/");
  return slash === -1 ? "" : apiVersion.slice(0, slash);
}

function isNotFound(res: ExecResult): boolean {
  return res.code !== 0 && res.stderr.includes("NotFound");
}

function eventTime(e: Json): string {
  return e.lastTimestamp ?? e.eventTime ?? e.metadata?.creationTimestamp ?? "";
}

function mergeEvents(a: Json[], b: Json[]): Json[] {
  const seen = new Set<string>();
  const out: Json[] = [];
  for (const e of [...a, ...b]) {
    const key = String(e.metadata?.uid ?? e.metadata?.name ?? JSON.stringify(e));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out.sort((x, y) => eventTime(x).localeCompare(eventTime(y)));
}

function toRollout(rs: Json): Rollout {
  const container: Json | undefined = rs.spec?.template?.spec?.containers?.[0];
  return {
    name: String(rs.metadata?.name ?? ""),
    createdAt: String(rs.metadata?.creationTimestamp ?? ""),
    revision: rs.metadata?.annotations?.["deployment.kubernetes.io/revision"] ?? null,
    resources: container?.resources ?? null,
    image: container?.image ?? null,
  };
}

const MEMORY_UNITS: Record<string, number> = { "": 1 / 1048576, Ki: 1 / 1024, Mi: 1, Gi: 1024, Ti: 1048576, K: 1000 / 1048576, M: 1e6 / 1048576, G: 1e9 / 1048576 };
const CPU_UNITS: Record<string, number> = { n: 1e-6, u: 1e-3, m: 1, "": 1000 };

function parseQuantity(q: unknown, units: Record<string, number>): number {
  const m = /^(\d+(?:\.\d+)?)([A-Za-z]*)$/.exec(String(q ?? "").trim());
  const factor = m ? units[m[2]] : undefined;
  return m && factor !== undefined ? Number(m[1]) * factor : 0;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** A memory quantity (`Ki`, `Mi`, `Gi`, bytes) in Mi. An unreadable quantity is 0. */
export const parseMemoryMi = (q: unknown): number => round1(parseQuantity(q, MEMORY_UNITS));

/** A CPU quantity (`n`, `u`, `m`, cores) in millicores. An unreadable quantity is 0. */
export const parseCpuMilli = (q: unknown): number => round1(parseQuantity(q, CPU_UNITS));

/** The PodMetricsList of the metrics API as one entry per container. */
export function toUsage(list: Json): ContainerUsage[] {
  return ((list.items as Json[] | undefined) ?? []).flatMap((pod) =>
    ((pod.containers as Json[] | undefined) ?? []).map((c) => ({
      pod: String(pod.metadata?.name ?? ""),
      container: String(c.name ?? ""),
      memoryMi: parseMemoryMi(c.usage?.memory),
      cpuMilli: parseCpuMilli(c.usage?.cpu),
    })),
  );
}

function toPodStatus(pod: Json): PodStatus {
  const statuses: Json[] = pod.status?.containerStatuses ?? [];
  const terminations = statuses
    .map((c) => c.lastState?.terminated as Json | undefined)
    .filter((t): t is Json => t !== undefined && t.finishedAt !== undefined)
    .sort((x, y) => String(y.finishedAt).localeCompare(String(x.finishedAt)));
  const latest = terminations[0];
  const started = statuses
    .map((c) => c.state?.running?.startedAt as string | undefined)
    .filter((s): s is string => typeof s === "string")
    .sort((a, b) => a.localeCompare(b));
  return {
    name: String(pod.metadata?.name ?? ""),
    ready: statuses.length > 0 && statuses.every((c) => c.ready === true),
    restarts: statuses.reduce((n, c) => n + (c.restartCount ?? 0), 0),
    lastTermination: latest ? { reason: String(latest.reason ?? ""), finishedAt: String(latest.finishedAt) } : null,
    imageIDs: statuses.map((c) => String(c.imageID ?? "")),
    startedAt: started.length > 0 ? started[started.length - 1] : null,
  };
}
