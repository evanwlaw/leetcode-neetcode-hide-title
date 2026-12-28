import type { PlannedCommit, Snapshot } from "./planner.ts";

export type GitHubErrorCode =
  | "token_expired"
  | "token_rejected"
  | "missing_permission"
  | "repo_not_found"
  | "branch_not_found"
  | "repo_empty"
  | "rate_limited"
  | "conflict"
  | "too_large"
  | "rejected"
  | "unavailable";

export class GitHubError extends Error {
  readonly code: GitHubErrorCode;
  /** When a retry makes sense, for rate limits. */
  readonly retryAt: number | undefined;
  constructor(code: GitHubErrorCode, message: string, retryAt?: number) {
    super(message);
    this.name = "GitHubError";
    this.code = code;
    this.retryAt = retryAt;
  }
}

export interface RepoTarget {
  owner: string;
  repo: string;
  branch: string;
}

export interface Head {
  commit: string;
  tree: string;
  files: Snapshot;
}

export interface ConnectionReport {
  private: boolean;
  files: number;
  tokenExpiresAt: string | undefined;
}

const REPO_NOT_FOUND =
  "GitHub can't find this repo with this token. Either the owner or repo name is wrong, or the token was not given access to it.";

export class GitHubClient {
  readonly #token: string;
  readonly #target: RepoTarget;
  readonly #fetch: typeof fetch;
  /** Expiry date GitHub reports with each answer, when the token has one. */
  tokenExpiresAt: string | undefined;

  constructor(token: string, target: RepoTarget, options: { fetch?: typeof fetch; tokenExpiresAt?: string } = {}) {
    this.#token = token;
    this.#target = target;
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
    this.tokenExpiresAt = options.tokenExpiresAt;
  }

  async readHead(): Promise<Head> {
    let ref: { object: { sha: string } };
    try {
      ref = await this.#call("GET", `/git/ref/heads/${this.#branchPath()}`);
    } catch (error) {
      if (!(error instanceof GitHubError) || error.code !== "repo_not_found") throw error;
      // GitHub answers 404 for a missing branch and for a missing repo.
      await this.#call("GET", "");
      throw new GitHubError("branch_not_found", `The repo has no branch named "${this.#target.branch}".`);
    }
    const commit = ref.object.sha;
    const { tree } = await this.#call<{ tree: { sha: string } }>("GET", `/git/commits/${commit}`);
    const listing = await this.#call<{ truncated: boolean; tree: { path: string; type: string; sha: string }[] }>(
      "GET",
      `/git/trees/${tree.sha}?recursive=1`,
    );
    if (listing.truncated) {
      throw new GitHubError("too_large", "The repo has too many files to list in one request, so numbering is not safe.");
    }
    const files = new Map(listing.tree.filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
    return { commit, tree: tree.sha, files };
  }

  /**
   * Adds one commit on top of `head`. The branch only moves if nothing else
   * has moved it since `head` was read; otherwise this throws `conflict`.
   */
  async commit(head: Pick<Head, "commit" | "tree">, planned: PlannedCommit): Promise<Pick<Head, "commit" | "tree">> {
    const tree = await this.#call<{ sha: string }>("POST", "/git/trees", {
      base_tree: head.tree,
      tree: planned.files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })),
    });
    const commit = await this.#call<{ sha: string }>("POST", "/git/commits", {
      message: planned.message,
      tree: tree.sha,
      parents: [head.commit],
    });
    await this.#call("PATCH", `/git/refs/heads/${this.#branchPath()}`, { sha: commit.sha, force: false });
    return { commit: commit.sha, tree: tree.sha };
  }

  /** Checks read and write access without creating a commit. */
  async testConnection(): Promise<ConnectionReport> {
    const repo = await this.#call<{ private: boolean }>("GET", "");
    const head = await this.readHead();
    // An empty blob that nothing refers to: proves write access, changes no branch.
    await this.#call("POST", "/git/blobs", { content: "", encoding: "utf-8" });
    return { private: repo.private, files: head.files.size, tokenExpiresAt: this.tokenExpiresAt };
  }

  #branchPath(): string {
    return this.#target.branch.split("/").map(encodeURIComponent).join("/");
  }

  async #call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const { owner, repo } = this.#target;
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${path}`;
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.#token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new GitHubError("unavailable", "Could not reach GitHub. Check your connection.");
    }
    const expires = response.headers.get("github-authentication-token-expiration");
    if (expires) this.tokenExpiresAt = expires;
    if (response.ok) {
      try {
        return (await response.json()) as T;
      } catch {
        throw new GitHubError("unavailable", "GitHub sent an answer that could not be read.");
      }
    }
    throw await this.#toError(response);
  }

  async #toError(response: Response): Promise<GitHubError> {
    const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
    const detail = typeof body?.message === "string" ? body.message.slice(0, 200) : "";
    const { status, headers } = response;

    if (status === 401) {
      const expiry = parseExpiry(this.tokenExpiresAt);
      if (expiry !== undefined && expiry <= Date.now()) {
        return new GitHubError("token_expired", "The GitHub token has expired. Create a new one and save it in Options.");
      }
      return new GitHubError(
        "token_rejected",
        "GitHub rejected the token. It has expired, been revoked, or was copied incorrectly.",
      );
    }
    const retryAfter = Number(headers.get("retry-after"));
    const limited =
      status === 429 ||
      (status === 403 && (retryAfter > 0 || headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(detail)));
    if (limited) {
      const reset = Number(headers.get("x-ratelimit-reset"));
      const exhausted = headers.get("x-ratelimit-remaining") === "0" && reset > 0;
      const retryAt = retryAfter > 0 ? Date.now() + retryAfter * 1000 : exhausted ? reset * 1000 : Date.now() + 60_000;
      return new GitHubError("rate_limited", "GitHub's rate limit was reached. Syncing resumes by itself.", retryAt);
    }
    if (status === 403) {
      return new GitHubError(
        "missing_permission",
        "The token is missing a permission. It needs Contents: Read and write on this repo.",
      );
    }
    if (status === 404) return new GitHubError("repo_not_found", REPO_NOT_FOUND);
    if (status === 409 && /empty/i.test(detail)) {
      return new GitHubError("repo_empty", "The repo has no commits yet. Add a README on GitHub first.");
    }
    if (status === 409 || (status === 422 && /fast.?forward/i.test(detail))) {
      return new GitHubError("conflict", "The branch changed while writing.");
    }
    if (status >= 500) return new GitHubError("unavailable", `GitHub had a problem (${status}).`);
    return new GitHubError("rejected", `GitHub refused the request (${status})${detail ? `: ${detail}` : "."}`);
  }
}

/** Parses GitHub's "2027-01-31 12:00:00 UTC" or "2027-01-31 12:00:00 -0500". */
export function parseExpiry(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const iso = value
    .trim()
    .replace(/^(\S+) (\S+)/, "$1T$2")
    .replace(/ UTC$/, "Z")
    .replace(/ ([+-]\d\d):?(\d\d)$/, "$1:$2");
  const time = Date.parse(iso);
  return Number.isNaN(time) ? undefined : time;
}
