import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { gitBlobSha, planCommits } from "../src/core/planner.ts";
import type { QueueItem } from "../src/core/types.ts";

let next = 0;
const item = (fields: Partial<QueueItem>): QueueItem => ({
  id: `item-${next++}`,
  site: "neetcode",
  origin: "live",
  queuedAt: 0,
  problemId: "two-integer-sum",
  language: "python",
  code: `code ${next}`,
  ...fields,
});
const dir = "Data Structures & Algorithms/two-integer-sum";
const paths = (plan: Awaited<ReturnType<typeof planCommits>>) => plan.commits.flatMap((c) => c.files.map((f) => f.path));

test("blob hashes match git's", async () => {
  for (const text of ["", "print('hi')\n", "# café 🎉\nno newline"]) {
    const expected = execFileSync("git", ["hash-object", "--stdin"], { input: text, encoding: "utf8" }).trim();
    assert.equal(await gitBlobSha(text), expected);
  }
});

test("a NeetCode submission keeps its own number and commit style", async () => {
  const plan = await planCommits([item({ index: 7 })], new Map([[`${dir}/submission-2.py`, "x"]]));
  assert.deepEqual(paths(plan), [`${dir}/submission-7.py`]);
  assert.equal(plan.commits[0]!.message, "Add: two-integer-sum - submission-7");
});

test("a taken number is never reused, even with another extension", async () => {
  const taken = new Map([[`${dir}/submission-0.py`, "x"], [`${dir}/submission-9.java`, "y"]]);
  assert.deepEqual(paths(await planCommits([item({ index: 9 })], taken)), [`${dir}/submission-10.py`]);
  assert.deepEqual(paths(await planCommits([item({ index: 0 })], taken)), [`${dir}/submission-10.py`]);
});

test("LeetCode submissions continue after the highest number, compared as numbers", async () => {
  const taken = new Map([[`${dir}/submission-9.py`, "x"], [`${dir}/submission-10.py`, "y"]]);
  const plan = await planCommits([item({ site: "leetcode", problemId: "two-sum" }), item({ site: "leetcode", problemId: "two-sum" })], taken);
  assert.deepEqual(paths(plan), [`${dir}/submission-11.py`, `${dir}/submission-12.py`]);
});

test("code already in the folder is skipped, across sites and within one run", async () => {
  const saved = new Map([[`${dir}/submission-3.py`, await gitBlobSha("same")]]);
  const plan = await planCommits(
    [item({ code: "same" }), item({ site: "leetcode", problemId: "two-sum", code: "new" }), item({ code: "new" })],
    saved,
  );
  assert.equal(plan.duplicates.length, 2);
  assert.deepEqual(paths(plan), [`${dir}/submission-4.py`]);
});

test("a past sync is batched, and live submissions go first in their own commits", async () => {
  const bulk = Array.from({ length: 27 }, (_, index) => item({ origin: "bulk", index }));
  const plan = await planCommits([...bulk, item({ index: 40 })], new Map());
  assert.deepEqual(plan.commits.map((c) => c.files.length), [1, 25, 2]);
  const [subject, blank, first] = plan.commits[1]!.message.split("\n");
  assert.equal(subject, "Add: 25 submissions - neetcode bulk sync");
  assert.equal(blank, "");
  assert.equal(first, "Add: two-integer-sum - submission-0");
});

test("an item that cannot be placed is held without stopping the rest", async () => {
  const plan = await planCommits([item({ problemId: "mystery-problem" }), item({ index: 1 })], new Map());
  assert.equal(plan.held.length, 1);
  assert.equal(plan.commits.length, 1);
});
