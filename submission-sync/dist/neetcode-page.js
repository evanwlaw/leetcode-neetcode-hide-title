"use strict";
(() => {
  // src/core/ids.ts
  var PROBLEM_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  // src/adapters/neetcode.ts
  var MAX_CODE = 2e5;
  var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  var text = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max ? value : void 0;
  function parse(body) {
    try {
      const value = JSON.parse(body);
      return isObject(value) ? value : void 0;
    } catch {
      return void 0;
    }
  }
  function endpointOf(url, base) {
    try {
      const parsed = new URL(url, base);
      if (parsed.origin !== "https://neetcode.io") return void 0;
      return /^\/api\/([A-Za-z]+)$/.exec(parsed.pathname)?.[1];
    } catch {
      return void 0;
    }
  }
  var WATCHED = /* @__PURE__ */ new Set(["executeCodeFunctionHttp", "runSqlFunctionHttp", "getProblemMetadataFunctionHttp"]);
  function readExchange(endpoint, requestBody, responseBody) {
    if (!WATCHED.has(endpoint)) return void 0;
    const request = parse(requestBody)?.data;
    const result = parse(responseBody)?.data;
    if (!isObject(request) || !isObject(result)) return void 0;
    const problemId = text(request.problemId, 150);
    if (!problemId) return void 0;
    if (endpoint === "getProblemMetadataFunctionHttp") {
      const event = { kind: "problem", problemId };
      const tag = text(result.tag, 60);
      if (tag) event.tag = tag;
      if (Array.isArray(result.submissionHistory)) event.historyLength = result.submissionHistory.length;
      return event;
    }
    const sql = endpoint === "runSqlFunctionHttp";
    if (sql && request.runOnly !== false) return void 0;
    const verdict = isObject(result.status) ? result.status.description : void 0;
    if (typeof verdict !== "string") return void 0;
    if (verdict !== "Accepted") return { kind: "judged", problemId, accepted: false };
    const code = text(request.rawCode, MAX_CODE);
    const language = sql ? "sql" : text(request.lang, 40);
    if (!code || !language) return void 0;
    const submittedAt = text(result.date, 40);
    return { kind: "judged", problemId, accepted: true, language, code, ...submittedAt ? { submittedAt } : {} };
  }
  function readCompleted(data) {
    if (!isObject(data)) throw new Error("NeetCode's list of completed problems had an unexpected format.");
    const slugs = /* @__PURE__ */ new Set();
    for (const list of Object.values(data)) {
      if (!Array.isArray(list)) throw new Error("NeetCode's list of completed problems had an unexpected format.");
      for (const entry of list) {
        if (typeof entry !== "string") continue;
        const slug = entry.replace(/\/$/, "");
        if (PROBLEM_ID.test(slug)) slugs.add(slug);
      }
    }
    return [...slugs];
  }
  function readPastProblem(problemId, data) {
    if (!isObject(data)) throw new Error("NeetCode's problem details had an unexpected format.");
    const problem = { problemId, submissions: [] };
    const tag = text(data.tag, 60);
    if (tag) problem.tag = tag;
    const history = Array.isArray(data.submissionHistory) ? data.submissionHistory : [];
    history.forEach((entry, index) => {
      if (!isObject(entry) || entry.statusDescription !== "Accepted") return;
      const code = text(entry.code, MAX_CODE);
      const language = text(entry.language, 40);
      if (!code || !language) return;
      const submittedAt = text(entry.date, 40);
      problem.submissions.push({ index, language, code, ...submittedAt ? { submittedAt } : {} });
    });
    return problem;
  }

  // src/core/messages.ts
  var CHANNEL = "submission-sync/v1";
  var isObject2 = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  var isId = (v) => typeof v === "string" && v.length <= 150 && PROBLEM_ID.test(v);
  var isIndex = (v) => Number.isInteger(v) && v >= 0 && v <= 1e5;
  var isSubmissionId = (v) => typeof v === "string" && /^\d{1,20}$/.test(v);
  function checkHistoryRequest(value) {
    if (!isObject2(value)) return void 0;
    if (value.op === "completed") return { op: "completed" };
    if (value.op === "problem" && isId(value.problemId)) return { op: "problem", problemId: value.problemId };
    if (value.op === "lc-problems" && isIndex(value.skip)) return { op: "lc-problems", skip: value.skip };
    if (!isId(value.slug)) return void 0;
    if (value.op === "lc-submissions" && isIndex(value.offset)) return { op: "lc-submissions", slug: value.slug, offset: value.offset };
    if (value.op === "lc-code" && isSubmissionId(value.id)) return { op: "lc-code", slug: value.slug, id: value.id };
    return void 0;
  }

  // src/page/history.ts
  var originalFetch = window.fetch;
  async function ask(path, body, headers = {}) {
    const response = await originalFetch.call(window, path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25e3)
    });
    if (response.status === 401 || response.status === 403) return { ok: false, reason: "signed_out" };
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      return { ok: false, reason: "rate_limited", ...retryAfter > 0 ? { retryAfter } : {} };
    }
    if (!response.ok) return { ok: false, reason: "failed" };
    return { json: await response.json() };
  }
  function answerHistory(answer) {
    window.addEventListener("message", (message) => {
      if (message.source !== window || message.origin !== location.origin) return;
      const { channel, type, id, request } = message.data ?? {};
      if (channel !== CHANNEL || type !== "history-request" || typeof id !== "string") return;
      const checked = checkHistoryRequest(request);
      if (!checked) return;
      void answer(checked).catch(() => ({ ok: false, reason: "failed" })).then((reply) => window.postMessage({ channel: CHANNEL, type: "history-reply", id, reply }, location.origin));
    });
  }

  // src/page/observe.ts
  async function textOf(xhr) {
    const response = xhr.response;
    if (typeof response === "string") return response;
    if (response instanceof Blob) return response.text();
    if (response instanceof ArrayBuffer) return new TextDecoder().decode(response);
    return JSON.stringify(response);
  }
  function observe(observer) {
    const report = (name, request, response) => {
      try {
        observer.report(name, request, response);
      } catch {
      }
    };
    const originalFetch2 = window.fetch;
    window.fetch = async function(input, init) {
      const name = observer.match(input instanceof Request ? input.url : String(input));
      if (!name) return Reflect.apply(originalFetch2, this, [input, init]);
      let body = Promise.resolve(init?.body);
      try {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : void 0));
        const value = headers.get("authorization");
        if (value) observer.authorization?.(value);
        if (init?.body === void 0 && input instanceof Request && observer.reads(name)) {
          body = input.clone().text().catch(() => void 0);
        }
      } catch {
      }
      const response = await Reflect.apply(originalFetch2, this, [input, init]);
      if (response.ok && observer.reads(name)) {
        const copy = response.clone();
        void Promise.all([body, copy.text()]).then(([sent, received]) => report(name, sent, received), () => {
        });
      }
      return response;
    };
    const names = /* @__PURE__ */ new WeakMap();
    const { open, send, setRequestHeader } = XMLHttpRequest.prototype;
    XMLHttpRequest.prototype.open = function(...args) {
      const name = observer.match(String(args[1]));
      if (name) names.set(this, name);
      else names.delete(this);
      return Reflect.apply(open, this, args);
    };
    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
      if (names.has(this) && name.toLowerCase() === "authorization") observer.authorization?.(value);
      return Reflect.apply(setRequestHeader, this, [name, value]);
    };
    XMLHttpRequest.prototype.send = function(body) {
      const name = names.get(this);
      if (name && observer.reads(name)) {
        this.addEventListener(
          "load",
          () => {
            if (this.status < 200 || this.status > 299) return;
            void textOf(this).then((text2) => report(name, body, text2), () => {
            });
          },
          { once: true }
        );
      }
      return Reflect.apply(send, this, [body]);
    };
  }

  // src/page/neetcode.ts
  var authorization;
  observe({
    match: (url) => endpointOf(url, location.href),
    reads: (endpoint) => WATCHED.has(endpoint),
    authorization: (value) => authorization = value,
    report(endpoint, request, response) {
      if (typeof request !== "string") return;
      const event = readExchange(endpoint, request, response);
      if (event) window.postMessage({ channel: CHANNEL, type: "event", event }, location.origin);
    }
  });
  async function callSite(endpoint, data) {
    if (!authorization) return { ok: false, reason: "signed_out" };
    const answer = await ask(`/api/${endpoint}`, { data }, { Authorization: authorization });
    if ("json" in answer) return { data: answer.json?.data };
    if (!answer.ok && answer.reason === "signed_out") authorization = void 0;
    return answer;
  }
  answerHistory(async (request) => {
    if (request.op === "completed") {
      const result = await callSite("callableFunctionHttp", { functionId: "getCompletedProblems" });
      return "ok" in result ? result : { ok: true, op: "completed", slugs: readCompleted(result.data) };
    }
    if (request.op === "problem") {
      const result = await callSite("getProblemMetadataFunctionHttp", { problemId: request.problemId });
      return "ok" in result ? result : { ok: true, op: "problem", problem: readPastProblem(request.problemId, result.data) };
    }
    return { ok: false, reason: "failed" };
  });
})();
