"use strict";
(() => {
  // src/core/ids.ts
  var PROBLEM_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  // src/core/messages.ts
  var CHANNEL = "submission-sync/v1";
  var MAX_CODE_BYTES = 2e5;
  var MAX_HISTORY = 5e3;
  var isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  var isId = (v) => typeof v === "string" && v.length <= 150 && PROBLEM_ID.test(v);
  var isIndex = (v) => Number.isInteger(v) && v >= 0 && v <= 1e5;
  var isLanguage = (v) => typeof v === "string" && /^[A-Za-z0-9+#_-]{1,40}$/.test(v);
  var isTag = (v) => typeof v === "string" && /^[\w &+-]{1,60}$/.test(v);
  var isDate = (v) => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
  function code(v) {
    if (typeof v !== "string" || v.trim() === "" || v.length > MAX_CODE_BYTES) return void 0;
    return v.toWellFormed();
  }
  function checkNeetCodeEvent(value) {
    if (!isObject(value) || !isId(value.problemId)) return void 0;
    const { problemId } = value;
    if (value.kind === "problem") {
      return {
        kind: "problem",
        problemId,
        ...isTag(value.tag) ? { tag: value.tag } : {},
        ...isIndex(value.historyLength) ? { historyLength: value.historyLength } : {}
      };
    }
    if (value.kind !== "judged") return void 0;
    if (value.accepted === false) return { kind: "judged", problemId, accepted: false };
    const checked = code(value.code);
    if (value.accepted !== true || !checked || !isLanguage(value.language)) return void 0;
    return {
      kind: "judged",
      problemId,
      accepted: true,
      language: value.language.toLowerCase(),
      code: checked,
      ...isDate(value.submittedAt) ? { submittedAt: value.submittedAt } : {}
    };
  }
  function checkHistoryRequest(value) {
    if (!isObject(value)) return void 0;
    if (value.op === "completed") return { op: "completed" };
    if (value.op === "problem" && isId(value.problemId)) return { op: "problem", problemId: value.problemId };
    return void 0;
  }
  function checkHistoryReply(request, value) {
    const failed = { ok: false, reason: "failed" };
    if (!isObject(value)) return failed;
    if (value.ok === false) {
      const reason = value.reason === "signed_out" || value.reason === "rate_limited" ? value.reason : "failed";
      const wait = value.retryAfter;
      return { ok: false, reason, ...typeof wait === "number" && wait > 0 && wait <= 86400 ? { retryAfter: wait } : {} };
    }
    if (value.ok !== true) return failed;
    if (request.op === "completed") {
      const ids = value.slugs;
      if (!Array.isArray(ids) || ids.length > 1e4 || !ids.every(isId)) return failed;
      return { ok: true, op: "completed", slugs: [...new Set(ids)] };
    }
    const problem = value.problem;
    if (!isObject(problem) || problem.problemId !== request.problemId || !Array.isArray(problem.submissions)) return failed;
    if (problem.submissions.length > MAX_HISTORY) return failed;
    const submissions = [];
    for (const entry of problem.submissions) {
      if (!isObject(entry) || !isIndex(entry.index) || !isLanguage(entry.language)) return failed;
      const checked = code(entry.code);
      if (!checked) return failed;
      submissions.push({
        index: entry.index,
        language: entry.language.toLowerCase(),
        code: checked,
        ...isDate(entry.submittedAt) ? { submittedAt: entry.submittedAt } : {}
      });
    }
    return {
      ok: true,
      op: "problem",
      problem: { problemId: request.problemId, ...isTag(problem.tag) ? { tag: problem.tag } : {}, submissions }
    };
  }

  // src/content/bridge.ts
  var RETRY_DELAYS = [0, 500, 2e3, 5e3];
  var waiting = /* @__PURE__ */ new Map();
  async function deliver(event) {
    for (const delay of RETRY_DELAYS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        const reply = await chrome.runtime.sendMessage({ type: "neetcode-event", event });
        if (reply?.ok) return;
      } catch {
      }
    }
    console.warn("[Submission Sync] A submission could not be handed to the extension. Reload this tab.");
  }
  var deliveries = Promise.resolve();
  window.addEventListener("message", (message) => {
    if (message.source !== window || message.origin !== location.origin) return;
    const data = message.data;
    if (typeof data !== "object" || data === null || data.channel !== CHANNEL) return;
    if (data.type === "event") {
      const event = checkNeetCodeEvent(data.event);
      if (event) deliveries = deliveries.then(() => deliver(event));
    } else if (data.type === "history-reply" && typeof data.id === "string") {
      waiting.get(data.id)?.(data.reply);
    }
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.type !== "history-request") return;
    const request = checkHistoryRequest(message.request);
    if (!request) return;
    const id = crypto.randomUUID();
    const finish = (reply) => {
      clearTimeout(timer);
      waiting.delete(id);
      respond(checkHistoryReply(request, reply));
    };
    const timer = setTimeout(finish, 28e3, void 0);
    waiting.set(id, finish);
    window.postMessage({ channel: CHANNEL, type: "history-request", id, request }, location.origin);
    return true;
  });
})();
