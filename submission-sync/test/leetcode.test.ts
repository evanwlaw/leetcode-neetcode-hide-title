import assert from "node:assert/strict";
import { test } from "node:test";
import { LeetCodeWatcher, pathOf } from "../src/adapters/leetcode.ts";
import { checkLeetCodeEvent } from "../src/core/messages.ts";

const submit = (w: LeetCodeWatcher, code: string, question = "1", slug = "two-sum") =>
  w.read(`/problems/${slug}/submit/`, JSON.stringify({ favorite_slug: "", lang: "python3", question_id: question, typed_code: code }), "");
const check = (w: LeetCodeWatcher, id: string, fields: object = {}) =>
  w.read(
    `/submissions/detail/${id}/v2/check/`,
    undefined,
    JSON.stringify({ state: "SUCCESS", status_code: 10, status_msg: "Accepted", lang: "python3", question_id: "1", submission_id: id, ...fields }),
  );

test("an accepted submission is joined to the code that was sent", () => {
  const w = new LeetCodeWatcher();
  assert.equal(submit(w, "line 1\nline 2\n"), undefined);
  assert.equal(w.read("/submissions/detail/7/v2/check/", undefined, '{"state": "RUNNING_TESTS"}'), undefined);
  assert.deepEqual(check(w, "7"), { kind: "accepted", problemId: "two-sum", language: "python3", code: "line 1\nline 2\n" });
  assert.equal(check(w, "7"), undefined);
});

test("other verdicts are ignored and do not leak into the next submission", () => {
  const w = new LeetCodeWatcher();
  submit(w, "wrong");
  assert.equal(check(w, "7", { status_code: 11, status_msg: "Wrong Answer" }), undefined);
  assert.equal(check(w, "8"), undefined);
  submit(w, "right");
  const event = check(w, "9");
  assert.equal(event?.code, "right");
});

test("a verdict without a matching submit is ignored", () => {
  const w = new LeetCodeWatcher();
  assert.equal(check(w, "7"), undefined);
  submit(w, "a");
  assert.equal(check(w, "8", { question_id: "2" }), undefined);
  assert.equal(check(w, "9", { submission_id: "10" }), undefined);
  assert.equal(check(w, "11", { lang: "java" }), undefined);
});

test("two different codes in flight for one problem are not guessed at", () => {
  const w = new LeetCodeWatcher();
  submit(w, "first");
  submit(w, "second");
  assert.equal(check(w, "7"), undefined);
  submit(w, "third");
  assert.equal(check(w, "8")?.code, "third");
});

test("a submission that never got a verdict does not block later ones", () => {
  let time = 0;
  const w = new LeetCodeWatcher(() => time);
  submit(w, "lost");
  time = 120_000;
  submit(w, "next");
  assert.equal(check(w, "7")?.code, "next");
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
