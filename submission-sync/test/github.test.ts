import assert from "node:assert/strict";
import { test } from "node:test";
import { GitHubClient, GitHubError, parseExpiry } from "../src/core/github.ts";
import { FakeGitHub } from "./fake-github.ts";

const target = { owner: "someone", repo: "solutions", branch: "main" };
const TOKEN = "github_pat_SECRET";

async function failure(status: number, options: { message?: string; headers?: Record<string, string>; expires?: string } = {}) {
  const github = new FakeGitHub();
  github.intercept = () => ({ status, body: { message: options.message ?? "" }, headers: options.headers ?? {} });
  const client = new GitHubClient(TOKEN, target, { fetch: github.fetch, ...(options.expires ? { tokenExpiresAt: options.expires } : {}) });
  const error = await client.readHead().then(
    () => assert.fail("expected an error"),
    (e: unknown) => e,
  );
  assert.ok(error instanceof GitHubError);
  assert.ok(!error.message.includes("SECRET"));
  return error;
}

test("each GitHub failure has its own error", async () => {
  assert.equal((await failure(401)).code, "token_rejected");
  assert.equal((await failure(401, { expires: "2020-01-01 00:00:00 UTC" })).code, "token_expired");
  assert.equal((await failure(401, { expires: "2999-01-01 00:00:00 UTC" })).code, "token_rejected");
  assert.equal((await failure(403, { message: "Resource not accessible by personal access token" })).code, "missing_permission");
  assert.equal((await failure(404)).code, "repo_not_found");
  assert.equal((await failure(409, { message: "Git Repository is empty." })).code, "repo_empty");
  assert.equal((await failure(409)).code, "conflict");
  assert.equal((await failure(422, { message: "Update is not a fast forward" })).code, "conflict");
  assert.equal((await failure(422, { message: "Repository rule violations found" })).code, "rejected");
  assert.equal((await failure(502)).code, "unavailable");
});

test("rate limits say when to try again", async () => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const primary = await failure(403, { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } });
  assert.equal(primary.code, "rate_limited");
  assert.equal(primary.retryAt, reset * 1000);

  const secondary = await failure(403, { message: "You have exceeded a secondary rate limit", headers: { "retry-after": "30" } });
  assert.equal(secondary.code, "rate_limited");
  assert.ok(Math.abs(secondary.retryAt! - Date.now() - 30_000) < 5_000);
  assert.equal((await failure(429)).code, "rate_limited");
});

test("a missing branch is told apart from a missing repo", async () => {
  const client = new GitHubClient(TOKEN, { ...target, branch: "nope" }, { fetch: new FakeGitHub().fetch });
  await assert.rejects(client.readHead(), (e: GitHubError) => e.code === "branch_not_found");
});

test("network failure and an unlisted repo are reported", async () => {
  const offline = new GitHubClient(TOKEN, target, { fetch: () => Promise.reject(new TypeError("no network")) });
  await assert.rejects(offline.readHead(), (e: GitHubError) => e.code === "unavailable");

  const github = new FakeGitHub();
  github.intercept = (_m, path) => (path.includes("recursive") ? { status: 200, body: { truncated: true, tree: [] } } : undefined);
  await assert.rejects(new GitHubClient(TOKEN, target, { fetch: github.fetch }).readHead(), (e: GitHubError) => e.code === "too_large");
});

test("a write is refused when the branch has moved", async () => {
  const github = new FakeGitHub();
  const client = new GitHubClient(TOKEN, target, { fetch: github.fetch });
  const head = await client.readHead();
  github.push("other.txt", "x");
  const commit = { message: "Add", files: [{ itemId: "1", path: "a.py", problemId: "a", number: 0, content: "a" }] };
  await assert.rejects(client.commit(head, commit), (e: GitHubError) => e.code === "conflict");
  assert.equal(github.files.has("a.py"), false);
});

test("the connection test moves no branch", async () => {
  const github = new FakeGitHub();
  const before = github.head;
  const report = await new GitHubClient(TOKEN, target, { fetch: github.fetch }).testConnection();
  assert.equal(report.files, 1);
  assert.equal(github.head, before);

  github.intercept = (method) => (method === "POST" ? { status: 403, body: { message: "Resource not accessible" } } : undefined);
  await assert.rejects(
    new GitHubClient(TOKEN, target, { fetch: github.fetch }).testConnection(),
    (e: GitHubError) => e.code === "missing_permission",
  );
});

test("expiry dates are read in both of GitHub's formats", () => {
  assert.equal(parseExpiry("2027-01-31 12:00:00 UTC"), Date.UTC(2027, 0, 31, 12));
  assert.equal(parseExpiry("2027-01-31 12:00:00 -0500"), Date.UTC(2027, 0, 31, 17));
  assert.equal(parseExpiry("soon"), undefined);
});
