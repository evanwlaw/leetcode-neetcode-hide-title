// Runs inside NeetCode's page. It watches the site's own API calls and reports
// submissions, and it fetches past submissions when the extension asks.
//
// The site's sign-in token stays in this closure. It is only ever sent back to
// neetcode.io, and never to the extension.
import { endpointOf, readCompleted, readExchange, readPastProblem, WATCHED } from "../adapters/neetcode.ts";
import { CHANNEL, type HistoryReply } from "../core/messages.ts";
import { answerHistory, ask } from "./history.ts";
import { observe } from "./observe.ts";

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
  const answer = await ask(`/api/${endpoint}`, { data }, { Authorization: authorization });
  if ("json" in answer) return { data: (answer.json as { data?: unknown } | null)?.data };
  if (!answer.ok && answer.reason === "signed_out") authorization = undefined;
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
