// Runs inside NeetCode's page. It watches the site's own API calls and reports
// submissions, and it fetches past submissions when the extension asks.
//
// The site's sign-in token stays in this closure. It is only ever sent back to
// neetcode.io, and never to the extension.
import { endpointOf, readCompleted, readExchange, readPastProblem, WATCHED } from "../adapters/neetcode.ts";
import { CHANNEL, checkHistoryRequest, type HistoryReply, type HistoryRequest } from "../core/messages.ts";

const originalFetch = window.fetch;
let authorization: string | undefined;

function report(endpoint: string, request: unknown, response: string): void {
  try {
    if (typeof request !== "string") return;
    const event = readExchange(endpoint, request, response);
    if (event) window.postMessage({ channel: CHANNEL, type: "event", event }, location.origin);
  } catch {
    // Never let a surprise here break the site.
  }
}

window.fetch = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
  const url = input instanceof Request ? input.url : String(input);
  const endpoint = endpointOf(url, location.href);
  if (!endpoint) return Reflect.apply(originalFetch, this, [input, init]);

  let body: Promise<unknown> = Promise.resolve(init?.body);
  try {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    authorization = headers.get("authorization") ?? authorization;
    if (init?.body === undefined && input instanceof Request && WATCHED.has(endpoint)) {
      body = input.clone().text().catch(() => undefined);
    }
  } catch {
    // The site's own call below reports any real problem.
  }
  const response: Response = await Reflect.apply(originalFetch, this, [input, init]);
  if (response.ok && WATCHED.has(endpoint)) {
    const copy = response.clone();
    void Promise.all([body, copy.text()]).then(([sent, received]) => report(endpoint, sent, received), () => {});
  }
  return response;
};

const endpoints = new WeakMap<XMLHttpRequest, string>();
const { open, send, setRequestHeader } = XMLHttpRequest.prototype;

XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
  const endpoint = endpointOf(String(args[1]), location.href);
  if (endpoint) endpoints.set(this, endpoint);
  else endpoints.delete(this);
  return Reflect.apply(open, this, args);
} as typeof open;

XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
  if (endpoints.has(this) && name.toLowerCase() === "authorization") authorization = value;
  return Reflect.apply(setRequestHeader, this, [name, value]);
};

XMLHttpRequest.prototype.send = function (body) {
  const endpoint = endpoints.get(this);
  if (endpoint && WATCHED.has(endpoint)) {
    this.addEventListener(
      "load",
      () => {
        if (this.status < 200 || this.status > 299) return;
        const { responseType } = this;
        if (responseType === "" || responseType === "text") report(endpoint, body, this.responseText);
        else if (responseType === "json") report(endpoint, body, JSON.stringify(this.response));
      },
      { once: true },
    );
  }
  return Reflect.apply(send, this, [body]);
};

async function callSite(endpoint: string, data: object): Promise<{ data: unknown } | HistoryReply> {
  if (!authorization) return { ok: false, reason: "signed_out" };
  const response = await originalFetch.call(window, `/api/${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: JSON.stringify({ data }),
    signal: AbortSignal.timeout(25_000),
  });
  if (response.status === 401 || response.status === 403) {
    authorization = undefined;
    return { ok: false, reason: "signed_out" };
  }
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after"));
    return { ok: false, reason: "rate_limited", ...(retryAfter > 0 ? { retryAfter } : {}) };
  }
  if (!response.ok) return { ok: false, reason: "failed" };
  return { data: ((await response.json()) as { data?: unknown }).data };
}

async function answer(request: HistoryRequest): Promise<HistoryReply> {
  try {
    if (request.op === "completed") {
      const result = await callSite("callableFunctionHttp", { functionId: "getCompletedProblems" });
      return "ok" in result ? result : { ok: true, op: "completed", slugs: readCompleted(result.data) };
    }
    const result = await callSite("getProblemMetadataFunctionHttp", { problemId: request.problemId });
    return "ok" in result ? result : { ok: true, op: "problem", problem: readPastProblem(request.problemId, result.data) };
  } catch {
    return { ok: false, reason: "failed" };
  }
}

window.addEventListener("message", (message) => {
  if (message.source !== window || message.origin !== location.origin) return;
  const { channel, type, id, request } = (message.data ?? {}) as Record<string, unknown>;
  if (channel !== CHANNEL || type !== "history-request" || typeof id !== "string") return;
  const checked = checkHistoryRequest(request);
  if (!checked) return;
  void answer(checked).then((reply) =>
    window.postMessage({ channel: CHANNEL, type: "history-reply", id, reply }, location.origin),
  );
});
