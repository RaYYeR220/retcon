import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseAllDocuments } from "yaml";
import type { Exec, ExecResult } from "../ports/exec.ts";
import type { Check, GitHostPort, Pr } from "../ports/githost.ts";

export class GitHostError extends Error {
  readonly command: string;
  readonly stderr: string;
  constructor(command: string, stderr: string, code: number) {
    super(`${command} failed (exit ${code}): ${stderr.trim()}`);
    this.name = "GitHostError";
    this.command = command;
    this.stderr = stderr;
  }
}

type Opts = { repo: string; dir: string; path: string; branch: string; worktreesDir: string };

const PR_FIELDS = "number,url,headRefOid,state,headRefName,mergeCommit";
const FAILED_STATES = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]);
const STABLE_STATES = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const PR_STATES = new Set(["OPEN", "MERGED", "CLOSED"]);

export function githubHost(exec: Exec, rawOpts: Opts): GitHostPort {
  const opts: Opts = { ...rawOpts, dir: resolve(rawOpts.dir), worktreesDir: resolve(rawOpts.worktreesDir) };
  async function run(cmd: string, args: string[], cwd?: string, input?: string): Promise<string> {
    const res = await exec(cmd, args, { cwd, input });
    if (res.code !== 0) throw new GitHostError(`${cmd} ${args.join(" ")}`, res.stderr, res.code);
    return res.stdout;
  }
  const git = (cwd: string, ...args: string[]) => run("git", ["-C", cwd, ...args]);
  const gh = (...args: string[]) => run("gh", args);

  async function findPr(branch: string): Promise<Pr | null> {
    const out = await gh("pr", "list", "-R", opts.repo, "--head", branch, "--state", "all", "--json", PR_FIELDS, "--limit", "1");
    const list = JSON.parse(out) as Record<string, any>[];
    return list.length > 0 ? toPr(list[0]) : null;
  }

  return {
    async syncFleet() {
      if (!existsSync(opts.dir)) {
        await run("git", ["clone", `https://github.com/${opts.repo}.git`, opts.dir]);
      }
      await git(opts.dir, "fetch", "origin");
      await git(opts.dir, "checkout", "--detach", `origin/${opts.branch}`);
      return (await git(opts.dir, "rev-parse", "HEAD")).trim();
    },
    async renderDesired(sha) {
      await ensureCommit(sha);
      await git(opts.dir, "checkout", "--detach", sha);
      const out = await run("kubectl", ["kustomize", join(opts.dir, opts.path)]);
      return parseManifests(out);
    },
    async worktree(branch, base) {
      const wt = join(opts.worktreesDir, branch.replaceAll("/", "-"));
      await prepareWorktree(wt, branch, base);
      return wt;
    },
    async commitAndPush(dir, branch, message) {
      await git(dir, "add", "-A");
      if ((await git(dir, "status", "--porcelain")).trim() === "") return null;
      await git(dir, "commit", "-m", message);
      await git(dir, "push", "-u", "origin", branch);
      return (await git(dir, "rev-parse", "HEAD")).trim();
    },
    findPr,
    async openPr(branch, title, body) {
      await gh("pr", "create", "-R", opts.repo, "--base", opts.branch, "--head", branch, "--title", title, "--body", body);
      const pr = await findPr(branch);
      if (!pr) throw new GitHostError(`gh pr create --head ${branch}`, "pull request not found after creation", 0);
      return pr;
    },
    async mergePr(pr, headSha) {
      await gh("pr", "merge", String(pr), "-R", opts.repo, "--squash", "--match-head-commit", headSha, "--delete-branch");
      const out = await gh("pr", "view", String(pr), "-R", opts.repo, "--json", "mergeCommit");
      return String((JSON.parse(out) as Record<string, any>).mergeCommit?.oid ?? "");
    },
    async closePr(pr, comment) {
      await gh("pr", "close", String(pr), "-R", opts.repo, "--comment", comment, "--delete-branch");
    },
    async prChecks(pr) {
      const res = await exec("gh", ["pr", "checks", String(pr), "-R", opts.repo, "--json", "name,state"]);
      return parseChecks(res);
    },
    async createIssue(title, body) {
      const out = await gh("issue", "create", "-R", opts.repo, "--title", title, "--body", body);
      return out.trim().split(/\s+/).pop() ?? "";
    },
  };

  async function hasCommit(sha: string): Promise<boolean> {
    const res = await exec("git", ["-C", opts.dir, "cat-file", "-e", `${sha}^{commit}`]);
    return res.code === 0;
  }

  async function ensureCommit(sha: string): Promise<void> {
    if (await hasCommit(sha)) return;
    await git(opts.dir, "fetch", "origin");
    if (await hasCommit(sha)) return;
    throw new GitHostError(`git -C ${opts.dir} cat-file -e ${sha}^{commit}`, `commit ${sha} not found in ${opts.dir} even after fetching origin`, 1);
  }

  async function isRegistered(wt: string): Promise<boolean> {
    const out = await git(opts.dir, "worktree", "list", "--porcelain");
    const target = normalizePath(wt);
    return out.split(/\r?\n/).some((line) => line.startsWith("worktree ") && normalizePath(line.slice("worktree ".length)) === target);
  }

  async function prepareWorktree(wt: string, branch: string, base: string): Promise<void> {
    await git(opts.dir, "worktree", "prune");
    const registered = await isRegistered(wt);
    if (registered && existsSync(wt)) {
      await refreshWorktree(wt, branch);
      return;
    }
    if (registered) await git(opts.dir, "worktree", "remove", "--force", wt);
    await rm(wt, { recursive: true, force: true });
    await mkdir(opts.worktreesDir, { recursive: true });
    await git(opts.dir, "worktree", "add", "-B", branch, wt, base);
  }

  async function refreshWorktree(wt: string, branch: string): Promise<void> {
    await git(wt, "fetch", "origin");
    const remote = await exec("git", ["-C", wt, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
    if (remote.code === 0) await git(wt, "reset", "--hard", `origin/${branch}`);
  }
}

function normalizePath(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function toPr(raw: Record<string, any>): Pr {
  const state = String(raw.state).toUpperCase();
  return {
    number: Number(raw.number),
    url: String(raw.url),
    headSha: String(raw.headRefOid),
    state: PR_STATES.has(state) ? (state as Pr["state"]) : "CLOSED",
    branch: String(raw.headRefName),
    mergeSha: raw.mergeCommit?.oid ? String(raw.mergeCommit.oid) : null,
  };
}

function parseManifests(text: string): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const doc of parseAllDocuments(text)) {
    const value = doc.toJS();
    if (value !== null && value !== undefined) out.push(value as Record<string, any>);
  }
  return out;
}

function mapCheckState(state: string): Check["state"] {
  const s = state.toUpperCase();
  if (STABLE_STATES.has(s)) return s as Check["state"];
  return FAILED_STATES.has(s) ? "FAILURE" : "PENDING";
}

function parseChecks(res: ExecResult): Check[] {
  // `gh pr checks` exits 8 while checks are pending and 1 on failures, but still prints JSON.
  if (res.stdout.trim() === "") {
    if (res.code === 0 || res.stderr.includes("no checks reported")) return [];
    throw new GitHostError("gh pr checks", res.stderr, res.code);
  }
  const list = JSON.parse(res.stdout) as Record<string, any>[];
  return list.map((c) => ({ name: String(c.name), state: mapCheckState(String(c.state)) }));
}
