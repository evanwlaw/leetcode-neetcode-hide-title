import assert from "node:assert/strict";
import { test } from "node:test";
import { extensionFor } from "../src/core/languages.ts";
import { ALGORITHMS, place } from "../src/core/mapping.ts";

const at = (topic: string, problemId: string) => ({ ok: true, topic, problemId });

test("LeetCode slugs map to NeetCode's own problem ID", () => {
  for (const [slug, id] of [
    ["two-sum", "two-integer-sum"],
    ["contains-duplicate", "duplicate-integer"],
    ["3sum", "three-integer-sum"],
    ["4sum", "4sum"],
  ] as const) {
    assert.deepEqual(place({ site: "leetcode", problemId: slug }), at(ALGORITHMS, id));
  }
});

test("the same problem from either site lands in the same folder", () => {
  assert.deepEqual(
    place({ site: "neetcode", problemId: "two-integer-sum", tag: "NeetCode150" }),
    place({ site: "leetcode", problemId: "two-sum" }),
  );
});

test("a LeetCode problem that NeetCode lacks uses its own slug", () => {
  assert.deepEqual(place({ site: "leetcode", problemId: "not-on-neetcode-xyz" }), at(ALGORITHMS, "not-on-neetcode-xyz"));
  assert.deepEqual(place({ site: "leetcode", problemId: "debounce" }), at(ALGORITHMS, "debounce"));
  assert.deepEqual(place({ site: "leetcode", problemId: "not-on-neetcode-xyz", database: true }), at("SQL", "not-on-neetcode-xyz"));
});

test("a slug that is another problem's NeetCode folder is held, not guessed", () => {
  assert.equal(place({ site: "leetcode", problemId: "two-integer-sum" }).ok, false);
});

test("NeetCode's tag picks the topic folder", () => {
  assert.deepEqual(place({ site: "neetcode", problemId: "python-hello-world", tag: "Python For Beginners" }), at("Python For Beginners", "python-hello-world"));
  assert.deepEqual(place({ site: "neetcode", problemId: "two-integer-sum" }), at(ALGORITHMS, "two-integer-sum"));
  assert.equal(place({ site: "neetcode", problemId: "python-hello-world" }).ok, false);
  assert.equal(place({ site: "neetcode", problemId: "python-hello-world", tag: "constructor" }).ok, false);
});

test("unsafe problem IDs are never used as paths", () => {
  for (const problemId of ["../x", "a/b", "", "A", "-a", "a--b", ".github", "a".repeat(151)]) {
    assert.equal(place({ site: "leetcode", problemId }).ok, false, problemId);
  }
});

test("languages use NeetCode's extensions", () => {
  assert.equal(extensionFor("python"), "py");
  assert.equal(extensionFor("python3"), "py");
  assert.equal(extensionFor("CSharp"), "cs");
  assert.equal(extensionFor("golang"), "go");
  assert.equal(extensionFor("racket"), "txt");
  assert.equal(extensionFor("constructor"), "txt");
});
