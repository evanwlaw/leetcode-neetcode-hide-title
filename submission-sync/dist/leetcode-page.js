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

  // src/core/messages.ts
  var CHANNEL = "submission-sync/v1";

  // src/page/observe.ts
  function observe(observer) {
    const report = (name, request, response) => {
      try {
        observer.report(name, request, response);
      } catch {
      }
    };
    const originalFetch = window.fetch;
    window.fetch = async function(input, init) {
      const name = observer.match(input instanceof Request ? input.url : String(input));
      if (!name) return Reflect.apply(originalFetch, this, [input, init]);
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
      const response = await Reflect.apply(originalFetch, this, [input, init]);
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
            const { responseType } = this;
            if (responseType === "" || responseType === "text") report(name, body, this.responseText);
            else if (responseType === "json") report(name, body, JSON.stringify(this.response));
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
})();
