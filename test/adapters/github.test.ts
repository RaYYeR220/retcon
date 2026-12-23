import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { GitHostError, githubHost } from "../../src/adapters/github.ts";
import { fakeExec, ok } from "./fake-exec.ts";

const tmp = mkdtempSync(join(tmpdir(), "retcon-gh-"));
const baseOpts = { repo: "acme/fleet", dir: join(tmp, "missing-clone"), path: "apps/boutique", branch: "main", worktreesDir: join(tmp, "wts") };
const prJson = { number: 7, url: "https://github.com/acme/fleet/pull/7", headRefOid: "abc123", state: "OPEN", headRefName: "retcon/x" };

describe("githubHost", () => {
  it("syncFleet clones when missing, then fetches and detaches at origin/<branch>", async () => {
    const { exec, calls } = fakeExec((c) => (c.args.includes("rev-parse") ? ok("deadbeef\n") : undefined));
    expect(await githubHost(exec, baseOpts).syncFleet()).toBe("deadbeef");
    expect(calls[0].args).toEqual(["clone", "https://github.com/acme/fleet.git", baseOpts.dir]);
    expect(calls[2].args).toEqual(["-C", baseOpts.dir, "checkout", "--detach", "origin/main"]);
  });

  it("syncFleet skips the clone when the directory exists", async () => {
    const { exec, calls } = fakeExec(() => ok("sha\n"));
    await githubHost(exec, { ...baseOpts, dir: tmp }).syncFleet();
    expect(calls.some((c) => c.args[0] === "clone")).toBe(false);
  });

  it("renderDesired checks out the sha and parses multi-document YAML", async () => {
    const yaml = "---\nkind: A\n---\n---\nkind: B\nmetadata:\n  name: b\n---\n# only a comment\n";
    const { exec, calls } = fakeExec((c) => (c.cmd === "kubectl" ? ok(yaml) : undefined));
    const docs = await githubHost(exec, baseOpts).renderDesired("abc");
    expect(docs).toEqual([{ kind: "A" }, { kind: "B", metadata: { name: "b" } }]);
    expect(calls[0].args).toEqual(["-C", baseOpts.dir, "cat-file", "-e", "abc^{commit}"]);
    expect(calls[1].args).toEqual(["-C", baseOpts.dir, "checkout", "--detach", "abc"]);
    expect(calls[2]).toMatchObject({ cmd: "kubectl", args: ["kustomize", join(baseOpts.dir, "apps/boutique")] });
  });

  it("renderDesired fetches when the commit is missing locally, then checks out", async () => {
    let present = false;
    const { exec, calls } = fakeExec((c) => {
      if (c.args.includes("fetch")) present = true;
      if (c.args.includes("cat-file")) return { code: present ? 0 : 128, stderr: present ? "" : "fatal: Not a valid object name" };
      return undefined;
    });
    await githubHost(exec, baseOpts).renderDesired("3415b92");
    expect(calls.map((c) => c.args[2])).toEqual(["cat-file", "fetch", "cat-file", "checkout", undefined]);
    expect(calls[1].args).toEqual(["-C", baseOpts.dir, "fetch", "origin"]);
    expect(calls[3].args).toEqual(["-C", baseOpts.dir, "checkout", "--detach", "3415b92"]);
  });

  it("renderDesired throws a GitHostError naming the sha when it is still missing after fetch", async () => {
    const { exec, calls } = fakeExec((c) => (c.args.includes("cat-file") ? { code: 128 } : undefined));
    const err = await githubHost(exec, baseOpts).renderDesired("3415b92").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHostError);
    expect((err as GitHostError).message).toContain("3415b92");
    expect(calls.some((c) => c.args.includes("checkout") || c.cmd === "kubectl")).toBe(false);
  });

  it("worktree creates a new one with -B when missing", async () => {
    const { exec, calls } = fakeExec();
    const dir = await githubHost(exec, baseOpts).worktree("retcon/fix-1", "abc");
    expect(dir).toBe(join(tmp, "wts", "retcon-fix-1"));
    expect(calls.map((c) => c.args.slice(2, 4).join(" "))).toEqual(["worktree prune", "worktree list", "worktree add"]);
    expect(calls[2].args).toEqual(["-C", baseOpts.dir, "worktree", "add", "-B", "retcon/fix-1", dir, "abc"]);
  });

  it("worktree removes a registration left over from an earlier night with --force before add", async () => {
    const wt = join(tmp, "wts", "retcon-stale-1");
    const { exec, calls } = fakeExec((c) => (c.args.includes("list") ? ok(`worktree ${wt}\nHEAD abc\nprunable gitdir file points to non-existent location\n`) : undefined));
    await githubHost(exec, baseOpts).worktree("retcon/stale-1", "abc");
    expect(calls.map((c) => c.args.slice(2, 4).join(" "))).toEqual(["worktree prune", "worktree list", "worktree remove", "worktree add"]);
    expect(calls[2].args).toEqual(["-C", baseOpts.dir, "worktree", "remove", "--force", wt]);
    expect(calls[3].args).toEqual(["-C", baseOpts.dir, "worktree", "add", "-B", "retcon/stale-1", wt, "abc"]);
  });

  it("worktree removes an unregistered leftover directory before add", async () => {
    const wt = join(tmp, "wts", "retcon-orphan-1");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "junk.txt"), "x");
    let existedAtAdd = true;
    const { exec, calls } = fakeExec((c) => {
      if (c.args.includes("add")) existedAtAdd = existsSync(wt);
      return undefined;
    });
    await githubHost(exec, baseOpts).worktree("retcon/orphan-1", "abc");
    expect(existedAtAdd).toBe(false);
    expect(calls.some((c) => c.args.includes("remove"))).toBe(false);
    expect(calls.map((c) => c.args[3])).toEqual(["prune", "list", "add"]);
  });

  it("worktree resolves relative dir/worktreesDir to absolute paths", async () => {
    const rel = { ...baseOpts, dir: ".retcon/fleet", worktreesDir: join(".retcon", `wts-test-${process.pid}`) };
    const expected = join(resolve(rel.worktreesDir), "retcon-rel-1");
    const { exec, calls } = fakeExec();
    const dir = await githubHost(exec, rel).worktree("retcon/rel-1", "abc");
    rmSync(resolve(rel.worktreesDir), { recursive: true, force: true });
    expect(dir).toBe(expected);
    expect(calls[2].args).toEqual(["-C", resolve(".retcon/fleet"), "worktree", "add", "-B", "retcon/rel-1", expected, "abc"]);
  });

  it("worktree reuses an existing dir and resets to the remote branch when it exists", async () => {
    const wt = join(tmp, "wts", "retcon-fix-2");
    mkdirSync(wt, { recursive: true });
    const { exec, calls } = fakeExec((c) => (c.args.includes("list") ? ok(`worktree ${wt}\n`) : undefined));
    expect(await githubHost(exec, baseOpts).worktree("retcon/fix-2", "abc")).toBe(wt);
    expect(calls.map((c) => c.args.slice(2, 3)[0])).toEqual(["worktree", "worktree", "fetch", "rev-parse", "reset"]);
    expect(calls[4].args).toEqual(["-C", wt, "reset", "--hard", "origin/retcon/fix-2"]);
  });

  it("worktree keeps local state when the remote branch does not exist", async () => {
    const wt = join(tmp, "wts", "retcon-fix-3");
    mkdirSync(wt, { recursive: true });
    const { exec, calls } = fakeExec((c) => {
      if (c.args.includes("list")) return ok(`worktree ${wt}\n`);
      return c.args.includes("rev-parse") ? { code: 1 } : undefined;
    });
    await githubHost(exec, baseOpts).worktree("retcon/fix-3", "abc");
    expect(calls.some((c) => c.args.includes("reset"))).toBe(false);
  });

  it("commitAndPush returns null on a clean tree", async () => {
    const { exec, calls } = fakeExec((c) => (c.args.includes("status") ? ok("") : undefined));
    expect(await githubHost(exec, baseOpts).commitAndPush("/wt", "b", "msg")).toBeNull();
    expect(calls.some((c) => c.args.includes("commit") || c.args.includes("push"))).toBe(false);
  });

  it("commitAndPush commits, pushes and returns the new HEAD", async () => {
    const { exec, calls } = fakeExec((c) => {
      if (c.args.includes("status")) return ok(" M file\n");
      if (c.args.includes("rev-parse")) return ok("newsha\n");
      return undefined;
    });
    expect(await githubHost(exec, baseOpts).commitAndPush("/wt", "b", "msg")).toBe("newsha");
    expect(calls.map((c) => c.args[2])).toEqual(["add", "status", "commit", "push", "rev-parse"]);
    expect(calls[3].args).toEqual(["-C", "/wt", "push", "-u", "origin", "b"]);
  });

  it("findPr maps headRefOid to headSha", async () => {
    const { exec, calls } = fakeExec(() => ok([prJson]));
    expect(await githubHost(exec, baseOpts).findPr("retcon/x")).toEqual({ number: 7, url: prJson.url, headSha: "abc123", state: "OPEN", branch: "retcon/x", mergeSha: null });
    expect(calls[0].args).toEqual(["pr", "list", "-R", "acme/fleet", "--head", "retcon/x", "--state", "all", "--json", "number,url,headRefOid,state,headRefName,mergeCommit", "--limit", "1"]);
  });

  it("findPr fills mergeSha from mergeCommit.oid", async () => {
    const merged = { ...prJson, state: "MERGED", mergeCommit: { oid: "m3rg3d" } };
    const pr = await githubHost(fakeExec(() => ok([merged])).exec, baseOpts).findPr("retcon/x");
    expect(pr).toMatchObject({ state: "MERGED", mergeSha: "m3rg3d" });
  });

  it("findPr returns null with no PR and treats unknown states as CLOSED", async () => {
    expect(await githubHost(fakeExec(() => ok([])).exec, baseOpts).findPr("x")).toBeNull();
    const pr = await githubHost(fakeExec(() => ok([{ ...prJson, state: "weird" }])).exec, baseOpts).findPr("x");
    expect(pr?.state).toBe("CLOSED");
  });

  it("openPr creates then looks the PR up", async () => {
    const { exec, calls } = fakeExec((c) => (c.args[1] === "list" ? ok([prJson]) : undefined));
    const pr = await githubHost(exec, baseOpts).openPr("retcon/x", "T", "B");
    expect(pr.number).toBe(7);
    expect(calls[0].args).toEqual(["pr", "create", "-R", "acme/fleet", "--base", "main", "--head", "retcon/x", "--title", "T", "--body", "B"]);
  });

  it("openPr throws when the PR cannot be found afterwards", async () => {
    const { exec } = fakeExec((c) => (c.args[1] === "list" ? ok([]) : undefined));
    await expect(githubHost(exec, baseOpts).openPr("b", "T", "B")).rejects.toBeInstanceOf(GitHostError);
  });

  it("mergePr passes --match-head-commit and returns the merge commit", async () => {
    const { exec, calls } = fakeExec((c) => (c.args[1] === "view" ? ok({ mergeCommit: { oid: "merged1" } }) : undefined));
    expect(await githubHost(exec, baseOpts).mergePr(7, "abc123")).toBe("merged1");
    expect(calls[0].args).toEqual(["pr", "merge", "7", "-R", "acme/fleet", "--squash", "--match-head-commit", "abc123", "--delete-branch"]);
  });

  it("mergePr returns an empty sha when gh reports no merge commit", async () => {
    const { exec } = fakeExec((c) => (c.args[1] === "view" ? ok({}) : undefined));
    expect(await githubHost(exec, baseOpts).mergePr(7, "abc")).toBe("");
  });

  it("closePr comments and deletes the branch", async () => {
    const { exec, calls } = fakeExec();
    await githubHost(exec, baseOpts).closePr(7, "bye");
    expect(calls[0].args).toEqual(["pr", "close", "7", "-R", "acme/fleet", "--comment", "bye", "--delete-branch"]);
  });

  it("prChecks maps states, treating unknown as PENDING and failures as FAILURE", async () => {
    const checks = [
      { name: "a", state: "SUCCESS" },
      { name: "b", state: "FAILURE" },
      { name: "c", state: "CANCELLED" },
      { name: "d", state: "IN_PROGRESS" },
      { name: "e", state: "skipped" },
      { name: "f", state: "NEUTRAL" },
      { name: "g", state: "???" },
    ];
    const { exec } = fakeExec(() => ({ ...ok(checks), code: 8 }));
    const out = await githubHost(exec, baseOpts).prChecks(7);
    expect(out.map((c) => c.state)).toEqual(["SUCCESS", "FAILURE", "FAILURE", "PENDING", "SKIPPED", "NEUTRAL", "PENDING"]);
  });

  it("prChecks returns [] when no checks are reported and throws on real errors", async () => {
    expect(await githubHost(fakeExec(() => ({ code: 1, stderr: "no checks reported on the 'x' branch" })).exec, baseOpts).prChecks(7)).toEqual([]);
    expect(await githubHost(fakeExec().exec, baseOpts).prChecks(7)).toEqual([]);
    await expect(githubHost(fakeExec(() => ({ code: 1, stderr: "boom" })).exec, baseOpts).prChecks(7)).rejects.toBeInstanceOf(GitHostError);
  });

  it("createIssue returns the url from stdout", async () => {
    const { exec, calls } = fakeExec(() => ok("https://github.com/acme/fleet/issues/3\n"));
    expect(await githubHost(exec, baseOpts).createIssue("T", "B")).toBe("https://github.com/acme/fleet/issues/3");
    expect(calls[0].args).toEqual(["issue", "create", "-R", "acme/fleet", "--title", "T", "--body", "B"]);
  });

  it("a failing command throws GitHostError with the command and stderr", async () => {
    const { exec } = fakeExec(() => ({ code: 128, stderr: "fatal: nope" }));
    const err = await githubHost(exec, baseOpts).closePr(1, "c").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitHostError);
    expect((err as GitHostError).stderr).toBe("fatal: nope");
    expect((err as GitHostError).command).toContain("gh pr close 1");
  });
});
