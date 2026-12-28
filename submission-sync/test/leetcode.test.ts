import assert from "node:assert/strict";
import { test } from "node:test";
import { LeetCodeWatcher, pathOf } from "../src/adapters/leetcode.ts";
import { checkLeetCodeEvent } from "../src/core/messages.ts";

const submit = (w: LeetCodeWatcher, id: number, code: string) =>
  w.read("/problems/two-sum/submit/", JSON.stringify({ lang: "python3", question_id: "1", typed_code: code }), JSON.stringify({ submission_id: id }));
const check = (w: LeetCodeWatcher, id: number, fields: object = {}) =>
  w.read(
    `/submissions/detail/${id}/v2/check/`,
    undefined,
    JSON.stringify({ state: "SUCCESS", status_code: 10, status_msg: "Accepted", lang: "python3", question_id: "1", submission_id: String(id), ...fields }),
  );

test("an accepted submission is joined to the code that was sent, once", () => {
  const w = new LeetCodeWatcher();
  assert.equal(submit(w, 7, "line 1\nline 2\n"), undefined);
  assert.equal(w.read("/submissions/detail/7/v2/check/", undefined, '{"state": "RUNNING_TESTS"}'), undefined);
  assert.deepEqual(check(w, 7), { kind: "accepted", problemId: "two-sum", language: "python3", code: "line 1\nline 2\n" });
  assert.equal(check(w, 7), undefined);
});

test("quick resubmits each get their own verdict, in any order", () => {
  const w = new LeetCodeWatcher();
  submit(w, 7, "first");
  submit(w, 8, "second");
  submit(w, 9, "third");
  assert.equal(check(w, 9)?.code, "third");
  assert.equal(check(w, 7, { status_msg: "Wrong Answer" }), undefined);
  assert.equal(check(w, 8)?.code, "second");
});

test("a verdict without its submit is ignored", () => {
  const w = new LeetCodeWatcher();
  assert.equal(check(w, 7), undefined);
  submit(w, 8, "a");
  assert.equal(check(w, 9), undefined);
  assert.equal(check(w, 8, { submission_id: "10" }), undefined);
  w.read("/problems/two-sum/submit/", '{"lang":"python3","typed_code":"x"}', '{"error":"slow down"}');
  assert.equal(check(w, 11), undefined);
});

test("only submit and numbered check requests on LeetCode are read", () => {
  const page = "https://leetcode.com/problems/two-sum/";
  assert.ok(pathOf("/problems/two-sum/submit/", page));
  assert.ok(pathOf("https://leetcode.com/submissions/detail/2226972109/v2/check/", page));
  for (const other of ["/problems/two-sum/interpret_solution/", "/submissions/detail/runcode_1_x/check/", "/graphql/", "https://evil.example/problems/a/submit/"]) {
    assert.equal(pathOf(other, page), undefined, other);
  }
});

test("messages from LeetCode's page are checked", () => {
  const good = { kind: "accepted", problemId: "two-sum", language: "python3", code: "x" };
  assert.deepEqual(checkLeetCodeEvent({ ...good, extra: 1 }), good);
  for (const bad of [null, { ...good, problemId: "../x" }, { ...good, code: "" }, { ...good, kind: "judged" }, { ...good, language: "a/b" }]) {
    assert.equal(checkLeetCodeEvent(bad), undefined);
  }
});
