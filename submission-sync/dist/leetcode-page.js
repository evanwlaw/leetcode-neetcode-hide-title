"use strict";
(() => {
  // src/core/ids.ts
  var PROBLEM_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

  // src/adapters/leetcode.ts
  var MAX_CODE = 2e5;
  function parse(body) {
    if (typeof body !== "string") return void 0;
    try {
      const value = JSON.parse(body);
      return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
    } catch {
      return void 0;
    }
  }
  var SUBMIT = /^\/problems\/([a-z0-9-]+)\/submit\/?$/;
  var CHECK = /^\/submissions\/detail\/(\d+)\/(?:v\d+\/)?check\/?$/;
  function pathOf(url, base) {
    try {
      const { origin, pathname } = new URL(url, base);
      return origin === "https://leetcode.com" && (SUBMIT.test(pathname) || CHECK.test(pathname)) ? pathname : void 0;
    } catch {
      return void 0;
    }
  }
  var LeetCodeWatcher = class {
    #waiting = /* @__PURE__ */ new Map();
    read(path, requestBody, responseBody) {
      const slug = SUBMIT.exec(path)?.[1];
      if (slug !== void 0) {
        this.#submitted(slug, parse(requestBody), parse(responseBody));
        return void 0;
      }
      const id = CHECK.exec(path)?.[1];
      return id === void 0 ? void 0 : this.#checked(id, parse(responseBody));
    }
    #submitted(slug, request, response) {
      const id = response?.submission_id;
      if (!request || !Number.isSafeInteger(id) || !PROBLEM_ID.test(slug)) return;
      const { lang, typed_code: code } = request;
      if (typeof lang !== "string" || typeof code !== "string" || !code || code.length > MAX_CODE) return;
      this.#waiting.set(String(id), { kind: "accepted", problemId: slug, language: lang, code });
    }
    #checked(id, result) {
      if (result?.state !== "SUCCESS") return void 0;
      const submission = this.#waiting.get(id);
      this.#waiting.delete(id);
      return result.status_msg === "Accepted" && String(result.submission_id) === id ? submission : void 0;
    }
  };
  var PROBLEMS_PER_PAGE = 50;
  var SUBMISSIONS_PER_PAGE = 20;
  var ACCEPTED = 10;
  var problemsQuery = (skip) => ({
    operationName: "userProgressQuestionList",
    query: `query userProgressQuestionList($filters: UserProgressQuestionListInput) {
  userProgressQuestionList(filters: $filters) { totalNum questions { titleSlug questionStatus } }
}`,
    variables: { filters: { skip, limit: PROBLEMS_PER_PAGE } }
  });
  var submissionsQuery = (questionSlug, offset) => ({
    operationName: "submissionList",
    query: `query submissionList($offset: Int!, $limit: Int!, $lastKey: String, $questionSlug: String!, $lang: Int, $status: Int) {
  questionSubmissionList(offset: $offset, limit: $limit, lastKey: $lastKey, questionSlug: $questionSlug, lang: $lang, status: $status) {
    hasNext submissions { id statusDisplay }
  }
}`,
    variables: { questionSlug, offset, limit: SUBMISSIONS_PER_PAGE, lastKey: null, status: ACCEPTED }
  });
  var codeQuery = (submissionId) => ({
    operationName: "submissionDetails",
    query: `query submissionDetails($submissionId: ID!) {
  submissionDetails(submissionIdV2: $submissionId) { code timestamp statusCode lang { name } question { titleSlug } }
}`,
    variables: { submissionId }
  });
  var isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
  var odd = () => new Error("LeetCode's answer had an unexpected format.");
  function readProblems(data, skip) {
    if (!isObject(data)) throw odd();
    const list = data.userProgressQuestionList;
    if (list === null) return null;
    if (!isObject(list) || !Array.isArray(list.questions) || typeof list.totalNum !== "number") throw odd();
    const slugs = list.questions.flatMap(
      (q) => isObject(q) && q.questionStatus === "SOLVED" && typeof q.titleSlug === "string" && PROBLEM_ID.test(q.titleSlug) ? [q.titleSlug] : []
    );
    const end = skip + list.questions.length;
    return { slugs, next: list.questions.length > 0 && end < list.totalNum ? end : null };
  }
  function readSubmissions(data, offset) {
    if (!isObject(data)) throw odd();
    const list = data.questionSubmissionList;
    if (list === null) return null;
    if (!isObject(list) || !Array.isArray(list.submissions)) throw odd();
    const ids = list.submissions.flatMap(
      (s) => isObject(s) && s.statusDisplay === "Accepted" && /^\d{1,20}$/.test(String(s.id)) ? [String(s.id)] : []
    );
    const more = list.hasNext === true && list.submissions.length > 0;
    return { ids, next: more ? offset + list.submissions.length : null };
  }
  function readCode(data) {
    if (!isObject(data)) throw odd();
    const details = data.submissionDetails;
    if (details === null) return null;
    if (!isObject(details) || !isObject(details.lang) || !isObject(details.question)) throw odd();
    const { code, statusCode, timestamp } = details;
    const language = details.lang.name;
    const slug = details.question.titleSlug;
    if (statusCode !== ACCEPTED || typeof slug !== "string" || typeof language !== "string") throw odd();
    if (typeof code !== "string" || !code || code.length > MAX_CODE) throw odd();
    const at = typeof timestamp === "number" && timestamp > 0 ? new Date(timestamp * 1e3) : void 0;
    return { slug, language, code, ...at && !Number.isNaN(at.getTime()) ? { submittedAt: at.toISOString() } : {} };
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
            void textOf(this).then((text) => report(name, body, text), () => {
            });
          },
          { once: true }
        );
      }
      return Reflect.apply(send, this, [body]);
    };
  }

  // src/page/leetcode.ts
  var watcher = new LeetCodeWatcher();
  observe({
    match: (url) => pathOf(url, location.href),
    reads: () => true,
    report(path, request, response) {
      const event = watcher.read(path, request, response);
      if (event) window.postMessage({ channel: CHANNEL, type: "event", event }, location.origin);
    }
  });
  var SIGNED_OUT = { ok: false, reason: "signed_out" };
  async function query(body) {
    const answer = await ask("/graphql/", body);
    return "json" in answer ? { data: answer.json?.data } : answer;
  }
  answerHistory(async (request) => {
    if (request.op === "lc-problems") {
      const result = await query(problemsQuery(request.skip));
      if ("ok" in result) return result;
      const page = readProblems(result.data, request.skip);
      return page ? { ok: true, op: request.op, page } : SIGNED_OUT;
    }
    if (request.op === "lc-submissions") {
      const result = await query(submissionsQuery(request.slug, request.offset));
      if ("ok" in result) return result;
      const page = readSubmissions(result.data, request.offset);
      return page ? { ok: true, op: request.op, page } : SIGNED_OUT;
    }
    if (request.op === "lc-code") {
      const result = await query(codeQuery(request.id));
      if ("ok" in result) return result;
      const past = readCode(result.data);
      return past ? { ok: true, op: request.op, past } : { ok: false, reason: "failed" };
    }
    return { ok: false, reason: "failed" };
  });
})();
