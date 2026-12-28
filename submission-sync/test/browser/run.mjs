// Loads the built extension in Chromium against local stand-ins for
// neetcode.io and api.github.com. Needs Playwright: npm i --no-save playwright
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { FakeGitHub } from "../fake-github.ts";

const TOKEN = "github_pat_0123456789abcdefghij";
const BEARER = "Bearer site-session-token";
const dist = fileURLToPath(new URL("../../dist", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "submission-sync-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", join(work, "key"), "-out", join(work, "cert")], { stdio: "ignore" });

const github = new FakeGitHub();
const site = { history: [], calls: [] };
const PAGE = `<!doctype html><title>Problem</title><script>
  const headers = { "Content-Type": "application/json", Authorization: ${JSON.stringify(BEARER)} };
  window.viaXhr = (name, data) => new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/" + name);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.addEventListener("load", () => resolve(JSON.parse(xhr.responseText)));
    xhr.send(JSON.stringify({ data }));
  });
  window.viaFetch = (name, data) => fetch("/api/" + name, { method: "POST", headers, body: JSON.stringify({ data }) }).then((r) => r.json());
  window.seen = [];
  addEventListener("message", (e) => seen.push(JSON.stringify(e.data)));
  viaXhr("getProblemMetadataFunctionHttp", { problemId: location.pathname.split("/")[2] });
</script>`;

// The shapes LeetCode sent in a real session, with its polling.
const LEETCODE = `<!doctype html><title>LeetCode</title><script>
  // LeetCode's client asks for blobs.
  const call = (method, url, body) => new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.responseType = "blob";
    xhr.onload = async () => resolve(JSON.parse(await xhr.response.text()));
    xhr.send(body && JSON.stringify(body));
  });
  window.submit = async (slug, question_id, typed_code) => {
    const { submission_id } = await call("POST", "/problems/" + slug + "/submit/", { lang: "python3", question_id, typed_code });
    for (let state = ""; state !== "SUCCESS"; ) {
      ({ state } = await call("GET", "/submissions/detail/" + submission_id + "/v2/check/"));
    }
  };
</script>`;
let polls = 0;

function leetcode(path, body) {
  if (path === "/graphql/") {
    const { operationName, variables } = JSON.parse(body);
    if (operationName === "userProgressQuestionList") {
      return { data: { userProgressQuestionList: { totalNum: 1, questions: [{ titleSlug: "two-sum", questionStatus: "SOLVED" }] } } };
    }
    if (operationName === "submissionList") {
      return { data: { questionSubmissionList: { lastKey: null, hasNext: false, submissions: [{ id: "8", statusDisplay: "Accepted" }, { id: "7", statusDisplay: "Accepted" }] } } };
    }
    const code = `past ${variables.submissionId}`;
    return { data: { submissionDetails: { code, timestamp: 1780968569, statusCode: 10, lang: { name: "python3" }, question: { titleSlug: "two-sum" } } } };
  }
  if (path.endsWith("/submit/")) return { submission_id: 2226972109 };
  if (!path.endsWith("/check/")) return { type: "text/html", body: LEETCODE };
  if (polls++ < 2) return { state: "RUNNING_TESTS" };
  return { state: "SUCCESS", status_code: 10, status_msg: "Accepted", lang: "python3", question_id: "1", submission_id: "2226972109" };
}

function neetcode(path, body, authorization) {
  if (!path.startsWith("/api/")) return { type: "text/html", body: PAGE };
  const { data } = JSON.parse(body);
  site.calls.push({ path, data, authorization });
  const status = { description: data.rawCode?.includes("wrong") ? "Wrong Answer" : "Accepted" };
  if (path.endsWith("/getProblemMetadataFunctionHttp")) {
    const submissionHistory = data.problemId === "two-integer-sum" ? site.history : [];
    return { data: { id: data.problemId, tag: "NeetCode150", submissionHistory } };
  }
  if (path.endsWith("/callableFunctionHttp")) return { data: { "Arrays & Hashing": ["two-sum/", "contains-duplicate/"] } };
  if (path.endsWith("/executeCodeFunctionHttp") && data.problemId === "two-integer-sum") {
    site.history.push({ statusDescription: status.description, language: data.lang, code: data.rawCode, date: "2026-01-01T00:00:00Z" });
  }
  return { data: { status } };
}

const server = createServer({ key: await readFile(join(work, "key")), cert: await readFile(join(work, "cert")) }, async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  if (req.headers.host === "api.github.com") {
    const reply = await github.fetch(`https://api.github.com${req.url}`, { method: req.method, headers: { authorization: req.headers.authorization ?? "" }, ...(body ? { body } : {}) });
    res.writeHead(reply.status, { "Content-Type": "application/json" }).end(await reply.text());
    return;
  }
  const reply = req.headers.host === "leetcode.com" ? leetcode(req.url, body) : neetcode(req.url, body, req.headers.authorization);
  res.writeHead(200, { "Content-Type": reply.type ?? "application/json" }).end(reply.type ? reply.body : JSON.stringify(reply));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const context = await chromium.launchPersistentContext(join(work, "profile"), {
  channel: "chromium",
  headless: true,
  args: [
    `--disable-extensions-except=${dist}`,
    `--load-extension=${dist}`,
    `--host-resolver-rules=MAP * 127.0.0.1:${server.address().port}`,
    "--ignore-certificate-errors",
    "--no-proxy-server",
  ],
});

async function until(check, what, tries = 100) {
  for (let i = 0; i < tries; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(`Timed out: ${what}`);
}

try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  const logs = [];
  worker.on("console", (m) => logs.push(m.text()));

  const options = await context.newPage();
  await options.goto(`${base}/options.html`);
  assert.equal(await options.isChecked("#dry-run"), true, "dry run starts on");
  await options.fill("#token", TOKEN);
  await options.fill("#owner", "someone");
  await options.fill("#repo", "solutions");
  await options.click("button[type=submit]");
  await options.waitForSelector("#result.good");
  await options.click("#test");
  await until(async () => (await options.textContent("#result")).startsWith("Connected"), "connection test");
  assert.equal(await options.inputValue("#token"), "");
  if (process.env.SHOTS) await options.screenshot({ path: `${process.env.SHOTS}/options.png`, fullPage: true });

  const tab = await context.newPage();
  tab.on("console", (m) => logs.push(m.text()));
  await tab.goto("https://neetcode.io/problems/two-integer-sum/question");
  await tab.evaluate(() => viaXhr("runCodeFunctionHttp", { problemId: "two-integer-sum", rawCode: "just a run", lang: "python" }));
  await tab.evaluate(() => viaXhr("executeCodeFunctionHttp", { problemId: "two-integer-sum", rawCode: "wrong", lang: "python" }));
  await tab.evaluate(() => viaXhr("executeCodeFunctionHttp", { problemId: "two-integer-sum", rawCode: "first\n", lang: "python" }));
  await tab.waitForSelector("submission-sync-notice", { state: "attached" });
  if (process.env.SHOTS) await tab.screenshot({ path: `${process.env.SHOTS}/notice.png` });

  // In-page navigation, then a second tab, using fetch instead.
  await tab.evaluate(() => history.pushState({}, "", "/problems/duplicate-integer/question"));
  await tab.evaluate(() => viaFetch("getProblemMetadataFunctionHttp", { problemId: "duplicate-integer" }));
  await tab.evaluate(() => viaFetch("executeCodeFunctionHttp", { problemId: "duplicate-integer", rawCode: "second", lang: "java" }));
  const other = await context.newPage();
  await other.goto("https://neetcode.io/problems/two-integer-sum/question");
  await other.waitForTimeout(300);
  await other.evaluate(() => viaFetch("executeCodeFunctionHttp", { problemId: "two-integer-sum", rawCode: "third", lang: "cpp" }));

  const popup = await context.newPage();
  await popup.setViewportSize({ width: 360, height: 640 });
  await popup.goto(`${base}/popup.html`);
  await until(async () => (await popup.textContent("#preview-title")) === "Would make 3 commits with 3 files", "dry-run preview");
  const algorithms = "Data Structures & Algorithms";
  assert.deepEqual(await popup.locator("#preview code").allTextContents(), [
    `${algorithms}/two-integer-sum/submission-1.py`,
    `${algorithms}/duplicate-integer/submission-0.java`,
    `${algorithms}/two-integer-sum/submission-2.cpp`,
  ]);
  if (process.env.SHOTS) await popup.screenshot({ path: `${process.env.SHOTS}/popup.png`, fullPage: true });
  assert.equal(github.log.length, 0, "dry run writes nothing");

  // A page script can imitate a message, but cannot reach settings or odd paths.
  await tab.evaluate(() => {
    const event = { kind: "judged", problemId: "../../.github/x", accepted: true, language: "python", code: "bad" };
    postMessage({ channel: "submission-sync/v1", type: "event", event }, location.origin);
    postMessage({ channel: "submission-sync/v1", type: "save", settings: { dryRun: false } }, location.origin);
  });
  assert.equal(await tab.evaluate(() => typeof globalThis.chrome?.storage), "undefined");

  await options.reload();
  await until(async () => (await options.textContent("#dry-run-note")).includes("3 previewed files"), "write warning");
  await options.uncheck("#dry-run");
  await options.click("button[type=submit]");
  await until(() => github.log.length === 3, "real writes");
  assert.equal(github.files.get(`${algorithms}/two-integer-sum/submission-1.py`), "first\n");

  site.history.push({ statusDescription: "Accepted", language: "python", code: "older", date: "2025-01-01T00:00:00Z" });
  await popup.click("#neetcode-start");
  await until(async () => (await popup.textContent("#neetcode-text")).startsWith("Finished:"), "past sync");
  await until(() => github.log.length === 4, "past sync commit");
  assert.equal(github.log[3], "Add: two-integer-sum - submission-3");
  const asked = site.calls.filter((c) => c.data.functionId === "getCompletedProblems");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].authorization, BEARER);

  const lc = await context.newPage();
  await lc.goto("https://leetcode.com/problems/two-sum/");
  await lc.evaluate(() => submit("two-sum", "1", "from leetcode"));
  await until(() => github.log.length === 5, "LeetCode commit");
  assert.equal(github.files.get(`${algorithms}/two-integer-sum/submission-4.py`), "from leetcode");
  await lc.waitForSelector("submission-sync-notice", { state: "attached" });

  await popup.click("#leetcode-start");
  await until(() => github.log.length === 6, "past LeetCode sync", 200);
  assert.match(github.log[5], /^Add: 2 submissions - leetcode bulk sync/);
  assert.equal(github.files.get(`${algorithms}/two-integer-sum/submission-5.py`), "past 7");
  if (process.env.SHOTS) await popup.screenshot({ path: `${process.env.SHOTS}/popup.png`, fullPage: true });

  // Secrets stay where they belong.
  assert.ok(github.requests.every((r) => r.authorization === `Bearer ${TOKEN}`));
  assert.ok(site.calls.every((c) => !JSON.stringify(c).includes(TOKEN)));
  for (const page of [tab, other]) {
    const seen = (await page.evaluate(() => seen)).join("\n");
    assert.ok(!seen.includes(TOKEN) && !seen.includes(BEARER));
  }
  const kept = JSON.stringify(await worker.evaluate(() => chrome.storage.local.get(null)));
  assert.ok(kept.includes(TOKEN) && !kept.includes("site-session-token"));
  assert.ok(!logs.join("\n").includes("github_pat"));
  console.log("Browser run passed.");
} finally {
  await context.close();
  server.close();
  await rm(work, { recursive: true, force: true });
}
