// Runs inside LeetCode's page. It reports accepted submissions, and it fetches
// past ones when the extension asks, using the page's own sign-in.
import {
  codeQuery,
  type GraphQL,
  LeetCodeWatcher,
  pathOf,
  problemsQuery,
  readCode,
  readProblems,
  readSubmissions,
  submissionsQuery,
} from "../adapters/leetcode.ts";
import { CHANNEL, type HistoryReply } from "../core/messages.ts";
import { answerHistory, ask } from "./history.ts";
import { observe } from "./observe.ts";

const watcher = new LeetCodeWatcher();

observe({
  match: (url) => pathOf(url, location.href),
  reads: () => true,
  report(path, request, response) {
    const event = watcher.read(path, request, response);
    if (event) window.postMessage({ channel: CHANNEL, type: "event", event }, location.origin);
  },
});

const SIGNED_OUT: HistoryReply = { ok: false, reason: "signed_out" };

async function query(body: GraphQL): Promise<{ data: unknown } | HistoryReply> {
  const answer = await ask("/graphql/", body);
  return "json" in answer ? { data: (answer.json as { data?: unknown } | null)?.data } : answer;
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
