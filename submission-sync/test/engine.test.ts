import assert from "node:assert/strict";
import { test } from "node:test";
import type { NeetCodeEvent } from "../src/adapters/neetcode.ts";
import { checkSettings, Engine } from "../src/background/engine.ts";
import type { HistoryReply, HistoryRequest } from "../src/core/messages.ts";
import { FakeGitHub } from "./fake-github.ts";

const TOKEN = "github_pat_0123456789abcdefghij";
const dir = "Data Structures & Algorithms/two-integer-sum";

class Setup {
  github = new FakeGitHub();
  saved: Record<string, unknown> = {};
  time = 1_000_000;
  wakeups = false;
  asked: HistoryRequest[] = [];
  answer: (request: HistoryRequest) => HistoryReply | undefined | Promise<HistoryReply | undefined> = () => undefined;
  engine = this.start();

  /** A new engine over the same storage, as after a worker restart. */
  start(): Engine {
    return (this.engine = new Engine({
      store: {
        // Copies in and out, like the real storage.
        get: async (keys) => structuredClone(Object.fromEntries(keys.filter((k) => k in this.saved).map((k) => [k, this.saved[k]]))),
        set: async (values) => void Object.assign(this.saved, JSON.parse(JSON.stringify(values))),
      },
      askPage: async (_site, request) => {
        this.asked.push(request);
        return this.answer(request);
      },
      setWakeups: async (on) => void (this.wakeups = on),
      fetch: this.github.fetch,
      now: () => this.time,
      sleep: async (ms) => void (this.time += ms),
    }));
  }

  async connect(dryRun: boolean): Promise<this> {
    const problem = await this.engine.saveSettings({ owner: "someone", repo: "solutions", branch: "main", dryRun }, TOKEN);
    assert.equal(problem, undefined);
    await this.engine.settled();
    return this;
  }

  async event(event: NeetCodeEvent): Promise<void> {
    await this.engine.onNeetCodeEvent(event);
    await this.engine.settled();
  }

  get writes() {
    return this.github.requests.filter((r) => r.method !== "GET");
  }
}

const accepted = (code: string): NeetCodeEvent => ({ kind: "judged", problemId: "two-integer-sum", accepted: true, language: "python", code });
const rejected: NeetCodeEvent = { kind: "judged", problemId: "two-integer-sum", accepted: false };
const opened = (historyLength: number): NeetCodeEvent => ({ kind: "problem", problemId: "two-integer-sum", tag: "NeetCode150", historyLength });

test("dry run is the default and writes nothing", async () => {
  const s = new Setup();
  assert.equal((await s.engine.publicState()).settings.dryRun, true);
  const checked = checkSettings({ owner: "a", repo: "b", branch: "main" });
  assert.ok(typeof checked === "object" && checked.dryRun);

  await s.connect(true);
  await s.event(opened(3));
  await s.event(accepted("one"));
  await s.event(accepted("two"));
  const state = await s.engine.publicState();
  assert.deepEqual(state.preview?.commits, [
    { message: "Add: two-integer-sum - submission-3", paths: [`${dir}/submission-3.py`] },
    { message: "Add: two-integer-sum - submission-4", paths: [`${dir}/submission-4.py`] },
  ]);
  assert.equal(s.writes.length, 0);
  assert.ok(!JSON.stringify(state).includes(TOKEN));

  // Turning it off writes exactly what was previewed.
  await s.connect(false);
  assert.deepEqual(s.github.log, ["Add: two-integer-sum - submission-3", "Add: two-integer-sum - submission-4"]);
  const after = await s.engine.publicState();
  assert.equal(after.pending, 0);
  assert.equal(after.preview, null);
});

test("failed submissions take a number but are never written", async () => {
  const s = await new Setup().connect(false);
  await s.event(opened(5));
  await s.event(rejected);
  await s.event(accepted("ok"));
  assert.deepEqual(s.github.log, ["Add: two-integer-sum - submission-6"]);
  assert.equal(s.github.files.get(`${dir}/submission-6.py`), "ok");
});

test("unchanged code makes no commit", async () => {
  const s = await new Setup().connect(false);
  await s.event(accepted("same"));
  await s.event(accepted("same"));
  assert.equal(s.github.log.length, 1);
  assert.equal((await s.engine.publicState()).alreadySaved, 1);
});

test("submissions from several tabs at once are written one at a time", async () => {
  const s = await new Setup().connect(false);
  await Promise.all(Array.from({ length: 6 }, (_, i) => s.engine.onNeetCodeEvent(accepted(`tab ${i}`))));
  await s.engine.settled();
  assert.equal(s.github.log.length, 6);
  assert.equal(new Set(s.github.log).size, 6);
});

test("a conflict refetches, renumbers and keeps the other change", async () => {
  const s = await new Setup().connect(false);
  let raced = false;
  s.github.intercept = (method, path) => {
    if (method === "POST" && path === "/git/commits" && !raced) {
      raced = true;
      s.github.push(`${dir}/submission-0.py`, "from elsewhere");
    }
  };
  await s.event(accepted("mine"));
  assert.equal(s.github.files.get(`${dir}/submission-0.py`), "from elsewhere");
  assert.equal(s.github.files.get(`${dir}/submission-1.py`), "mine");
});

test("the queue survives a restart, and a lost reply is not written twice", async () => {
  const s = await new Setup().connect(false);
  s.github.intercept = () => ({ status: 503 });
  await s.event(accepted("kept"));
  assert.equal((await s.engine.publicState()).block?.code, "unavailable");
  assert.equal(s.wakeups, true);

  // The write lands on GitHub, but its answer never arrives.
  s.github.intercept = undefined;
  s.start();
  s.time += 60_000;
  const handle = s.github.handle.bind(s.github);
  s.github.handle = (method, path, body) => {
    const reply = handle(method, path, body);
    return method === "PATCH" ? { status: 502 } : reply;
  };
  await s.engine.resume();
  await s.engine.settled();
  assert.equal(s.github.log.length, 1);

  s.github.handle = handle;
  s.start();
  s.time += 3_600_000;
  await s.engine.resume();
  await s.engine.settled();
  assert.equal(s.github.log.length, 1);
  const state = await s.engine.publicState();
  assert.equal(state.pending, 0);
  assert.equal(state.block, null);
  assert.equal(s.wakeups, false);
});

test("the page is told what happened, without naming the problem", async () => {
  const s = new Setup();
  const tell = async (code: string) => {
    const id = await s.engine.onNeetCodeEvent(accepted(code));
    return s.engine.notice(id!);
  };
  assert.match((await tell("a")).text, /Finish setup/);
  await s.connect(true);
  assert.match((await tell("b")).text, /Dry run: would save submission-1\.py/);
  await s.connect(false);
  assert.match((await tell("c")).text, /Saved to GitHub as submission-2\.py/);
  assert.match((await tell("c")).text, /already in your repo/);
  s.github.intercept = () => ({ status: 401 });
  const failed = await tell("d");
  assert.ok(failed.problem && /rejected the token/.test(failed.text) && !/two-integer-sum/.test(failed.text));
  assert.equal(await s.engine.onNeetCodeEvent(rejected), undefined);
});

test("a bad token stops requests until Retry or a new token", async () => {
  const s = await new Setup().connect(false);
  s.github.intercept = () => ({ status: 401 });
  await s.event(accepted("one"));
  const count = s.github.requests.length;
  await s.event(accepted("two"));
  assert.equal(s.github.requests.length, count);
  assert.equal(s.wakeups, false);

  s.github.intercept = undefined;
  await s.engine.retry();
  assert.equal(s.github.log.length, 2);
});

test("a rate limit waits until GitHub's reset time", async () => {
  const s = await new Setup().connect(false);
  s.github.intercept = () => ({ status: 429, headers: { "retry-after": "120" } });
  await s.event(accepted("one"));
  s.github.intercept = undefined;
  const until = (await s.engine.publicState()).block!.until;
  s.time = until - 1;
  await s.engine.resume();
  assert.equal(s.github.log.length, 0);
  s.time = until;
  await s.engine.resume();
  assert.equal(s.github.log.length, 1);
});

test("a problem with an unknown topic is held until its page is opened", async () => {
  const s = await new Setup().connect(false);
  await s.event({ kind: "judged", problemId: "python-hello-world", accepted: true, language: "python", code: "x" });
  assert.equal((await s.engine.publicState()).held.length, 1);
  assert.equal(s.wakeups, false);
  await s.event({ kind: "problem", problemId: "python-hello-world", tag: "Python For Beginners" });
  assert.deepEqual([...s.github.files.keys()].slice(1), ["Python For Beginners/python-hello-world/submission-0.py"]);
});

test("LeetCode code lands in NeetCode's folder with the next number", async () => {
  const s = await new Setup().connect(false);
  await s.event(accepted("from neetcode"));
  const leetcode = (code: string, problemId = "two-sum", language = "python3") =>
    s.engine.onLeetCodeEvent({ kind: "accepted", problemId, language, code });
  await leetcode("from leetcode");
  await leetcode("from neetcode");
  await leetcode("SELECT 1", "made-up-database-problem", "mysql");
  await s.engine.settled();
  assert.deepEqual(s.github.log, [
    "Add: two-integer-sum - submission-0",
    "Add: two-integer-sum - submission-1",
    "Add: made-up-database-problem - submission-0",
  ]);
  assert.equal(s.github.files.get(`${dir}/submission-1.py`), "from leetcode");
  assert.ok(s.github.files.has("SQL/made-up-database-problem/submission-0.sql"));
  await s.engine.setSite("leetcode", false);
  assert.equal(await leetcode("off"), undefined);
});

test("a site that is switched off is ignored", async () => {
  const s = await new Setup().connect(false);
  await s.engine.setSite("neetcode", false);
  await s.event(accepted("x"));
  assert.equal(s.github.log.length, 0);
});

test("settings are checked", async () => {
  const s = new Setup();
  const good = { owner: "someone", repo: "solutions", branch: "main" };
  for (const bad of [{ owner: "" }, { owner: "a/b" }, { repo: "https://github.com/a/b" }, { repo: ".." }, { branch: "a..b" }]) {
    assert.equal(typeof (await s.engine.saveSettings({ ...good, ...bad }, "")), "string", JSON.stringify(bad));
  }
  assert.equal(typeof (await s.engine.saveSettings(good, "hello there")), "string");
});

// ---- Past submissions ----

const SLUGS = ["two-sum", "contains-duplicate", "3sum"];
const history = (request: HistoryRequest): HistoryReply =>
  request.op === "completed"
    ? { ok: true, op: "completed", slugs: SLUGS }
    : {
        ok: true,
        op: "problem",
        problem: {
          problemId: (request as { problemId: string }).problemId,
          tag: "NeetCode150",
          submissions: Array.from({ length: 11 }, (_, i) => ({ index: i * 2, language: "python", code: `${(request as { problemId: string }).problemId} ${i}` })),
        },
      };

test("a past sync batches its commits, throttles, and adds nothing the second time", async () => {
  const s = await new Setup().connect(false);
  s.answer = history;
  const started = s.time;
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  assert.deepEqual(s.asked.slice(1).map((r) => "problemId" in r && r.problemId), ["duplicate-integer", "three-integer-sum", "two-integer-sum"]);
  assert.ok(s.time - started >= 4 * 1_500);
  assert.equal(s.github.files.size, 1 + 33);
  assert.ok(s.github.files.has(`${dir}/submission-20.py`));
  assert.ok(s.github.log.length <= 3, s.github.log.join("\n"));
  assert.equal((await s.engine.publicState()).histories.neetcode.status, "done");
  assert.equal(s.wakeups, false);

  const commits = s.github.log.length;
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  assert.equal(s.github.log.length, commits);
  assert.equal((await s.engine.publicState()).pending, 0);
});

test("a past sync can be cancelled, and resumes where it stopped after a restart", async () => {
  const s = await new Setup().connect(true);
  s.answer = async (request) => {
    if (s.asked.length === 3) await s.engine.cancelHistory("neetcode");
    return history(request);
  };
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  const stopped = (await s.engine.publicState()).histories.neetcode;
  assert.equal(stopped.status, "cancelled");
  assert.equal(stopped.cursor, 2);

  s.answer = history;
  s.start();
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  assert.equal(s.asked.length, 4);
  assert.equal((await s.engine.publicState()).histories.neetcode.status, "done");
  assert.equal((await s.engine.publicState()).preview?.commits.reduce((n, c) => n + c.paths.length, 0), 33);
  assert.equal(s.writes.length, 0);
});

test("a past sync backs off when limited, and stops when signed out", async () => {
  const s = await new Setup().connect(true);
  let limited = 0;
  s.answer = (request) => (limited++ < 2 ? { ok: false, reason: "rate_limited", retryAfter: 15 } : history(request));
  const started = s.time;
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  assert.ok(s.time - started >= 30_000);
  assert.equal((await s.engine.publicState()).histories.neetcode.status, "done");

  s.answer = () => ({ ok: false, reason: "signed_out" });
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  assert.equal((await s.engine.publicState()).histories.neetcode.status, "failed");
  s.answer = () => undefined;
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  assert.match((await s.engine.publicState()).histories.neetcode.message ?? "", /Open neetcode\.io/);
});

test("a long wait is left to the alarm", async () => {
  const s = await new Setup().connect(true);
  s.answer = () => ({ ok: false, reason: "rate_limited", retryAfter: 900 });
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  assert.equal(s.asked.length, 1);
  assert.equal(s.wakeups, true);
  s.answer = history;
  s.time += 900_000;
  s.start();
  await s.engine.resume();
  await s.engine.settled();
  assert.equal((await s.engine.publicState()).histories.neetcode.status, "done");
});

test("one bad problem is skipped, but a run of them stops the sync", async () => {
  const s = await new Setup().connect(true);
  s.answer = (r) => (r.op === "problem" && r.problemId === "three-integer-sum" ? { ok: false, reason: "failed" } : history(r));
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  let state = await s.engine.publicState();
  assert.equal(state.histories.neetcode.status, "done");
  assert.equal(state.histories.neetcode.found, 22);
  assert.match(state.errors[0]!.message, /three-integer-sum/);

  s.answer = (r) => (r.op === "problem" ? { ok: false, reason: "failed" } : history(r));
  await s.engine.startHistory("neetcode");
  await s.engine.settled();
  state = await s.engine.publicState();
  assert.equal(state.histories.neetcode.status, "failed");
});

// ---- Past submissions on LeetCode ----

/** Two problems over two pages; two-sum's submissions also take two pages. */
function leetcode(request: HistoryRequest): HistoryReply {
  if (request.op === "lc-problems") {
    return { ok: true, op: request.op, page: request.skip === 0 ? { slugs: ["two-sum"], next: 50 } : { slugs: ["made-up"], next: null } };
  }
  if (request.op === "lc-submissions") {
    if (request.slug === "made-up") return { ok: true, op: request.op, page: { ids: ["9"], next: null } };
    return { ok: true, op: request.op, page: request.offset === 0 ? { ids: ["5", "4"], next: 20 } : { ids: ["3"], next: null } };
  }
  if (request.op === "lc-code") {
    return { ok: true, op: request.op, past: { slug: request.slug, language: "python3", code: `code ${request.id}` } };
  }
  return { ok: false, reason: "failed" };
}
const codesAsked = (s: Setup) => s.asked.flatMap((r) => (r.op === "lc-code" ? [r.id] : []));

test("past LeetCode submissions follow every page and are numbered oldest first", async () => {
  const s = await new Setup().connect(false);
  s.answer = leetcode;
  await s.engine.startHistory("leetcode");
  await s.engine.settled();
  assert.deepEqual(codesAsked(s), ["3", "4", "5", "9"]);
  assert.equal(s.github.files.get(`${dir}/submission-0.py`), "code 3");
  assert.equal(s.github.files.get(`${dir}/submission-2.py`), "code 5");
  assert.equal(s.github.files.get("Data Structures & Algorithms/made-up/submission-0.py"), "code 9");
  assert.equal(s.github.log.length, 1);
  assert.match(s.github.log[0]!, /^Add: 4 submissions - leetcode bulk sync\n/);

  // Nothing already written is fetched a second time.
  await s.engine.startHistory("leetcode");
  await s.engine.settled();
  assert.equal(codesAsked(s).length, 4);
  assert.equal((await s.engine.publicState()).histories.leetcode.status, "done");
});

test("a dry run does not count as saved, so clearing it loses nothing", async () => {
  const s = await new Setup().connect(true);
  s.answer = leetcode;
  await s.engine.startHistory("leetcode");
  await s.engine.settled();
  await s.engine.discardPending();
  await s.connect(false);
  await s.engine.startHistory("leetcode");
  await s.engine.settled();
  assert.equal(s.github.files.size, 1 + 4);
});

test("a past LeetCode sync resumes in the middle of a problem, without touching NeetCode's", async () => {
  const s = await new Setup().connect(false);
  s.answer = async (request) => {
    if (request.op === "lc-code" && request.id === "4") await s.engine.cancelHistory("leetcode");
    return leetcode(request);
  };
  await s.engine.startHistory("leetcode");
  await s.engine.settled();
  s.answer = leetcode;
  s.start();
  await s.engine.startHistory("leetcode");
  await s.engine.settled();
  assert.deepEqual(codesAsked(s), ["3", "4", "5", "9"]);
  assert.equal(s.github.files.size, 1 + 4);
  assert.equal((await s.engine.publicState()).histories.neetcode.status, "idle");
});

test("one LeetCode submission that cannot be read is skipped alone", async () => {
  const s = await new Setup().connect(false);
  s.answer = (r) => (r.op === "lc-code" && r.id === "4" ? { ok: false, reason: "failed" } : leetcode(r));
  await s.engine.startHistory("leetcode");
  await s.engine.settled();
  assert.equal(s.github.files.size, 1 + 3);
  assert.match((await s.engine.publicState()).errors[0]!.message, /one submission of "two-sum"/);
});

test("both sites can sync their past at the same time", async () => {
  const s = await new Setup().connect(false);
  s.answer = (r) => (r.op.startsWith("lc-") ? leetcode(r) : history(r));
  await Promise.all([s.engine.startHistory("leetcode"), s.engine.startHistory("neetcode")]);
  await s.engine.settled();
  assert.equal(s.github.files.size, 1 + 33 + 4);
  assert.equal((await s.engine.publicState()).pending, 0);
});
