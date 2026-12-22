import type { ResourceRef } from "../domain/types.ts";

export type PodStatus = {
  name: string;
  ready: boolean;
  restarts: number;
  lastTermination: { reason: string; finishedAt: string } | null;
  imageIDs: string[];
  startedAt: string | null;
};
export type Rollout = { name: string; createdAt: string; revision: string | null; resources: unknown; image: string | null };
export type ContainerUsage = { pod: string; container: string; memoryMi: number; cpuMilli: number };
export type ArgoStatus = { revision: string; sync: string; health: string };
export type PatchOp = { op: "replace" | "add" | "remove"; path: string; value?: unknown };

export interface ClusterPort {
  listLive(namespaces: string[], kinds: string[]): Promise<Record<string, any>[]>;
  get(ref: ResourceRef): Promise<Record<string, any> | null>;
  events(ref: ResourceRef): Promise<Record<string, any>[]>;
  pods(ref: ResourceRef): Promise<PodStatus[]>;
  /** The Deployment's ReplicaSets, newest first: each template version with its container resources and image. */
  rollouts(ref: ResourceRef): Promise<Rollout[]>;
  /** Current memory and CPU usage of every container of the Deployment's pods, from the metrics API; `[]` when it is unavailable. */
  usage(ref: ResourceRef): Promise<ContainerUsage[]>;
  patch(ref: ResourceRef, ops: PatchOp[]): Promise<void>;
  apply(obj: Record<string, any>): Promise<void>;
  hpaTargets(namespace: string): Promise<ResourceRef[]>;
  argoStatus(namespace: string, app: string): Promise<ArgoStatus>;
  argoRefresh(namespace: string, app: string): Promise<void>;
  /** Sync exactly these resources of the Application at `revision`, and nothing else. */
  argoSync(namespace: string, app: string, revision: string, resources: ResourceRef[]): Promise<void>;
}
