// A small in-memory GitHub: just enough of the Git Data API, with the real
// rules about parents and fast-forwards.
import { createHash } from "node:crypto";

const sha = (kind: string, body: string) =>
  createHash("sha1").update(`${kind} ${Buffer.byteLength(body)}\0${body}`).digest("hex");

export interface FakeCommit {
  sha: string;
  message: string;
  parent: string | undefined;
  files: Map<string, string>;
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

export class FakeGitHub {
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, FakeCommit>();
  head: string;
  requests: { method: string; path: string; body: any; authorization: string | null }[] = [];
  /** Runs before each request. Return a reply to use it instead. */
  intercept: ((method: string, path: string) => Reply | undefined | void) | undefined;

  constructor(files: Record<string, string> = { "README.md": "hello\n" }) {
    this.head = this.addCommit("Initial commit", undefined, new Map(Object.entries(files)));
  }

  addCommit(message: string, parent: string | undefined, files: Map<string, string>): string {
    const id = sha("commit", `${parent}${message}${JSON.stringify([...files])}`);
    this.commits.set(id, { sha: id, message, parent, files });
    this.trees.set(this.treeOf(files), files);
    return id;
  }

  /** A commit made by someone else. */
  push(path: string, content: string): void {
    this.head = this.addCommit(`Someone else: ${path}`, this.head, new Map([...this.files, [path, content]]));
  }

  get files(): Map<string, string> {
    return this.commits.get(this.head)!.files;
  }

  /** Commit messages, oldest first, without the initial commit. */
  get log(): string[] {
    const out: string[] = [];
    for (let c = this.commits.get(this.head); c?.parent; c = this.commits.get(c.parent)) out.unshift(c.message);
    return out;
  }

  treeOf(files: Map<string, string>): string {
    return sha("tree", JSON.stringify([...files]));
  }

  handle(method: string, path: string, body: any): Reply {
    const early = this.intercept?.(method, path);
    if (early) return early;
    if (path === "" && method === "GET") return { status: 200, body: { private: true } };
    if (path === "/git/ref/heads/main") return { status: 200, body: { object: { sha: this.head } } };
    if (path.startsWith("/git/ref/")) return { status: 404, body: { message: "Not Found" } };
    if (path === "/git/blobs" && method === "POST") return { status: 201, body: { sha: sha("blob", body.content) } };

    const commit = /^\/git\/commits\/(\w+)$/.exec(path);
    if (commit) return { status: 200, body: { tree: { sha: this.treeOf(this.commits.get(commit[1]!)!.files) } } };

    const tree = /^\/git\/trees\/(\w+)\?recursive=1$/.exec(path);
    if (tree) {
      const entries = [...this.trees.get(tree[1]!)!].map(([p, content]) => ({ path: p, type: "blob", sha: sha("blob", content) }));
      return { status: 200, body: { truncated: false, tree: entries } };
    }
    if (path === "/git/trees" && method === "POST") {
      const files = new Map(this.trees.get(body.base_tree)!);
      for (const entry of body.tree) files.set(entry.path, entry.content);
      this.trees.set(this.treeOf(files), files);
      return { status: 201, body: { sha: this.treeOf(files) } };
    }
    if (path === "/git/commits" && method === "POST") {
      return { status: 201, body: { sha: this.addCommit(body.message, body.parents[0], this.trees.get(body.tree)!) } };
    }
    if (path === "/git/refs/heads/main" && method === "PATCH") {
      if (body.force) throw new Error("Force push attempted");
      if (this.commits.get(body.sha)!.parent !== this.head) {
        return { status: 422, body: { message: "Update is not a fast forward" } };
      }
      this.head = body.sha;
      return { status: 200, body: {} };
    }
    return { status: 404, body: { message: "Not Found" } };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.github.com") throw new Error(`Unexpected host ${url.origin}`);
    const path = url.pathname.replace("/repos/someone/solutions", "") + url.search;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    this.requests.push({ method, path, body, authorization: new Headers(init?.headers).get("authorization") });
    const reply = this.handle(method, path, body);
    return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status, headers: reply.headers ?? {} });
  };
}
