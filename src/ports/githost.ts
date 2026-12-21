export type Pr = { number: number; url: string; headSha: string; state: "OPEN" | "MERGED" | "CLOSED"; branch: string; mergeSha: string | null };
export type Check = { name: string; state: "SUCCESS" | "FAILURE" | "PENDING" | "NEUTRAL" | "SKIPPED" };

export interface GitHostPort {
  /** Fetch and check out the main branch in the local fleet clone; returns main HEAD sha. */
  syncFleet(): Promise<string>;
  /** Run `kubectl kustomize <fleet.path>` at that sha and parse the output. */
  renderDesired(sha: string): Promise<Record<string, any>[]>;
  /** Create or reuse a worktree directory for the branch, based on a sha or an existing branch. */
  worktree(branch: string, base: string): Promise<string>;
  /** Returns null when there is nothing to commit, else the new HEAD sha. */
  commitAndPush(dir: string, branch: string, message: string): Promise<string | null>;
  findPr(branch: string): Promise<Pr | null>;
  openPr(branch: string, title: string, body: string): Promise<Pr>;
  /** Returns the merge commit sha. */
  mergePr(pr: number, headSha: string): Promise<string>;
  closePr(pr: number, comment: string): Promise<void>;
  prChecks(pr: number): Promise<Check[]>;
  /** Returns the issue url. */
  createIssue(title: string, body: string): Promise<string>;
}
