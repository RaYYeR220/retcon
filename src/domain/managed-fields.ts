export type ManagedFieldsEntry = {
  manager: string;
  operation: string;
  subresource?: string;
  time?: string;
  fieldsV1?: Record<string, unknown>;
};

export type Owner = { manager: string; operation: string; subresource: string | null; time: string | null };

export const SYSTEM_MANAGERS = ["argocd-controller", "kubectl-client-side-apply", "retcon", "before-first-apply"];

const CONTROLLER_MANAGERS = ["kube-controller-manager", "kube-scheduler", "kube-apiserver"];

function isControllerManager(manager: string): boolean {
  return CONTROLLER_MANAGERS.includes(manager) || manager.endsWith("-controller") || manager.endsWith("-operator");
}

/** True when the manager is a person's tool: neither a system manager nor a controller. */
export function isPersonManager(manager: string): boolean {
  return !SYSTEM_MANAGERS.includes(manager) && !isControllerManager(manager);
}

function selectorSuffix(key: string): string {
  const body = key.slice(2);
  if (key.startsWith("k:")) {
    const pairs = Object.entries(JSON.parse(body) as Record<string, unknown>);
    return `[${pairs.map(([k, v]) => `${k}=${String(v)}`).join(",")}]`;
  }
  if (key.startsWith("v:")) return `[=${body}]`;
  return `[${body}]`;
}

function keySuffix(key: string): string {
  if (key.startsWith("f:")) return `.${key.slice(2)}`;
  if (key.startsWith("k:") || key.startsWith("v:") || key.startsWith("i:")) return selectorSuffix(key);
  return `.${key}`;
}

function joinPath(prefix: string, suffix: string): string {
  return prefix === "" && suffix.startsWith(".") ? suffix.slice(1) : prefix + suffix;
}

function collect(node: Record<string, unknown>, prefix: string, out: string[]): void {
  for (const [key, child] of Object.entries(node)) {
    if (key === ".") {
      if (prefix !== "") out.push(prefix);
      continue;
    }
    const path = joinPath(prefix, keySuffix(key));
    const children = child as Record<string, unknown>;
    if (Object.keys(children).length === 0) out.push(path);
    else collect(children, path, out);
  }
}

export function fieldsV1ToPaths(fieldsV1: Record<string, unknown>): string[] {
  const out: string[] = [];
  collect(fieldsV1, "", out);
  return out;
}

export function isPathPrefix(prefix: string, path: string): boolean {
  return path === prefix || path.startsWith(`${prefix}.`) || path.startsWith(`${prefix}[`);
}

function leafPaths(entry: ManagedFieldsEntry): string[] {
  const paths = entry.fieldsV1 ? fieldsV1ToPaths(entry.fieldsV1) : [];
  return entry.subresource === "scale" ? [...paths, "spec.replicas"] : paths;
}

function toOwner(entry: ManagedFieldsEntry): Owner {
  return {
    manager: entry.manager,
    operation: entry.operation,
    subresource: entry.subresource ?? null,
    time: entry.time ?? null,
  };
}

function ownersWhere(entries: ManagedFieldsEntry[], match: (leaf: string) => boolean): Owner[] {
  return entries.filter((e) => leafPaths(e).some(match)).map(toOwner);
}

/** Entries owning the path, an ancestor of it, or a descendant of it. */
export function ownersOf(path: string, entries: ManagedFieldsEntry[]): Owner[] {
  return ownersWhere(entries, (leaf) => isPathPrefix(leaf, path) || isPathPrefix(path, leaf));
}

function timeKey(owner: Owner): string {
  return owner.time ?? "";
}

function latest(owners: Owner[]): Owner {
  return owners.reduce((best, o) => {
    if (best.time === null) return o.time === null ? best : o;
    return o.time !== null && timeKey(o) > timeKey(best) ? o : best;
  }, owners[0]);
}

export function pickOwner(owners: Owner[]): Owner | null {
  if (owners.length === 0) return null;
  const users = owners.filter((o) => !SYSTEM_MANAGERS.includes(o.manager));
  return latest(users.length > 0 ? users : owners);
}
