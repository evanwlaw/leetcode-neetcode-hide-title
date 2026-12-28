import assert from "node:assert/strict";
import { test } from "node:test";
import { endpointOf, readCompleted, readExchange, readPastProblem } from "../src/adapters/neetcode.ts";
import { checkHistoryReply, checkNeetCodeEvent } from "../src/core/messages.ts";

const exchange = (endpoint: string, request: object, data: object) =>
  readExchange(endpoint, JSON.stringify({ data: request }), JSON.stringify({ data }));
const submit = { problemId: "two-integer-sum", rawCode: "a\nb\n", lang: "python" };
const verdict = (description: string) => ({ status: { description } });

test("only an exact Accepted verdict is accepted", () => {
  assert.deepEqual(exchange("executeCodeFunctionHttp", submit, verdict("Accepted")), {
    kind: "judged",
    problemId: "two-integer-sum",
    accepted: true,
    language: "python",
    code: "a\nb\n",
  });
  for (const other of ["Wrong Answer", "Time Limit Exceeded", "accepted", "Not Accepted", "Runtime Error (NZEC)", ""]) {
    assert.deepEqual(exchange("executeCodeFunctionHttp", submit, verdict(other)), {
      kind: "judged",
      problemId: "two-integer-sum",
      accepted: false,
    });
  }
  assert.equal(exchange("executeCodeFunctionHttp", submit, {}), undefined);
});

test("Run is ignored, for code and for SQL", () => {
  assert.equal(exchange("runCodeFunctionHttp", submit, verdict("Accepted")), undefined);
  const sql = { problemId: "sql-select", rawCode: "SELECT 1" };
  assert.equal(exchange("runSqlFunctionHttp", { ...sql, runOnly: true }, verdict("Accepted")), undefined);
  assert.equal(exchange("runSqlFunctionHttp", sql, verdict("Accepted")), undefined);
  const real = exchange("runSqlFunctionHttp", { ...sql, runOnly: false }, verdict("Accepted"));
  assert.ok(real?.kind === "judged" && real.accepted && real.language === "sql");
});

test("only NeetCode's own API is read", () => {
  const page = "https://neetcode.io/problems/x";
  assert.equal(endpointOf("/api/executeCodeFunctionHttp", page), "executeCodeFunctionHttp");
  assert.equal(endpointOf("https://evil.example/api/executeCodeFunctionHttp", page), undefined);
  assert.equal(endpointOf("//neetcode.io.evil.example/api/x", page), undefined);
  assert.equal(endpointOf("/other", page), undefined);
});

test("broken bodies are ignored", () => {
  assert.equal(readExchange("executeCodeFunctionHttp", "{", "{}"), undefined);
  assert.equal(readExchange("executeCodeFunctionHttp", "null", "[]"), undefined);
});

test("problem details give the tag and history length", () => {
  assert.deepEqual(exchange("getProblemMetadataFunctionHttp", { problemId: "x" }, { tag: "SQL", submissionHistory: [{}, {}] }), {
    kind: "problem",
    problemId: "x",
    tag: "SQL",
    historyLength: 2,
  });
});

test("past submissions keep their position and drop failures", () => {
  const entry = (statusDescription: string) => ({ statusDescription, language: "python", code: statusDescription });
  const past = readPastProblem("x", { submissionHistory: [entry("Wrong Answer"), entry("Accepted"), null, entry("Accepted")] });
  assert.deepEqual(past.submissions.map((s) => s.index), [1, 3]);
  assert.deepEqual(readPastProblem("x", {}).submissions, []);
  assert.throws(() => readPastProblem("x", null));
});

test("the completed list is flattened, and odd shapes are refused", () => {
  assert.deepEqual(readCompleted({ Stack: ["valid-parentheses/", "../x"], Trees: ["same-tree/", "same-tree/"] }), ["valid-parentheses", "same-tree"]);
  assert.throws(() => readCompleted([]));
  assert.throws(() => readCompleted({ Stack: "x" }));
});

test("messages from the page are rebuilt from known fields only", () => {
  const good = { kind: "judged", problemId: "two-sum", accepted: true, language: "Python", code: "x" };
  assert.deepEqual(checkNeetCodeEvent({ ...good, extra: 1, submittedAt: "not a date" }), { ...good, language: "python" });
  for (const bad of [
    null,
    "x",
    { ...good, kind: "save" },
    { ...good, problemId: "../../.github" },
    { ...good, problemId: { toString: () => "x" } },
    { ...good, accepted: "true" },
    { ...good, code: "   " },
    { ...good, code: "x".repeat(200_001) },
    { ...good, language: "py/../../x" },
  ]) {
    assert.equal(checkNeetCodeEvent(bad), undefined);
  }
  const split = checkNeetCodeEvent({ ...good, code: "\ud800" });
  assert.ok(split?.kind === "judged" && split.accepted && split.code === "\ufffd");
});

test("a history reply must answer the question that was asked", () => {
  const request = { op: "problem", problemId: "x" } as const;
  const problem = { problemId: "x", submissions: [{ index: 0, language: "python", code: "a" }] };
  assert.equal(checkHistoryReply(request, { ok: true, problem }).ok, true);
  assert.equal(checkHistoryReply(request, { ok: true, problem: { ...problem, problemId: "y" } }).ok, false);
  assert.equal(checkHistoryReply(request, { ok: true, slugs: [] }).ok, false);
  assert.equal(checkHistoryReply(request, undefined).ok, false);
  assert.equal(checkHistoryReply({ op: "completed" }, { ok: true, slugs: ["ok", "../no"] }).ok, false);
});
