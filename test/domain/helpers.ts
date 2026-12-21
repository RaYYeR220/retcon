import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDesired } from "../../src/domain/cases.ts";

const ROOT = join(import.meta.dirname, "..", "fixtures");

export function liveObj(file: string): Record<string, any> {
  return JSON.parse(readFileSync(join(ROOT, "live", file), "utf8"));
}

export function allLive(): Record<string, any>[] {
  return readdirSync(join(ROOT, "live")).filter((f) => f.endsWith(".json")).map(liveObj);
}

export function desiredDocs(service: string): Record<string, any>[] {
  return parseDesired(readFileSync(join(ROOT, "desired", `${service}.yaml`), "utf8")) as Record<string, any>[];
}

export function desiredDeployment(service: string): Record<string, any> {
  return desiredDocs(service).find((d) => d.kind === "Deployment")!;
}

export function allDesired(): object[] {
  return readdirSync(join(ROOT, "desired"))
    .filter((f) => f.endsWith(".yaml") && f !== "kustomization.yaml")
    .flatMap((f) => parseDesired(readFileSync(join(ROOT, "desired", f), "utf8")));
}
