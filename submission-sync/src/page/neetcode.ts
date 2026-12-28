// Runs inside NeetCode's page. It watches the site's own API calls and reports
// submissions, and it fetches past submissions when the extension asks.
//
// The site's sign-in token stays in this closure. It is only ever sent back to
// neetcode.io, and never to the extension.
import { endpointOf, readCompleted, readExchange, readPastProblem, WATCHED } from "../adapters/neetcode.ts";
import { CHANNEL, checkHistoryRequest, type HistoryReply, type HistoryRequest } from "../core/messages.ts";
import { observe } from "./observe.ts";

const originalFetch = window.fetch;
let authorization: string | undefined;

observe({
  match: (url) => endpointOf(url, location.href),
  reads: (endpoint) => WATCHED.has(endpoint),
  authorization: (value) => (authorization = value),
  report(endpoint, request, response) {
    if (typeof request !== "string") return;
    const event = readExchange(endpoint, request, response);
    if (event) window.postMessage({ channel: CHANNEL, type: "event", event }, location.origin);
  },
});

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
