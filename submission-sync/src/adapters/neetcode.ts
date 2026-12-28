// NeetCode's request and response shapes, as read from its public site code.
// Nothing here touches the page, so it can be tested on its own.
import { PROBLEM_ID } from "../core/ids.ts";

const MAX_CODE = 200_000;

/** What the page script reports. Never contains tokens or account details. */
export type NeetCodeEvent =
  | { kind: "judged"; problemId: string; accepted: false }
  | { kind: "judged"; problemId: string; accepted: true; language: string; code: string; submittedAt?: string }
  | { kind: "problem"; problemId: string; tag?: string; historyLength?: number };

export interface PastSubmission {
  index: number;
  language: string;
  code: string;
  submittedAt?: string;
}

export interface PastProblem {
  problemId: string;
  tag?: string;
  submissions: PastSubmission[];
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

function parse(body: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The endpoint name for a request to NeetCode's own API, or undefined. */
export function endpointOf(url: string, base: string): string | undefined {
  try {
    const parsed = new URL(url, base);
    if (parsed.origin !== "https://neetcode.io") return undefined;
    return /^\/api\/([A-Za-z]+)$/.exec(parsed.pathname)?.[1];
  } catch {
    return undefined;
  }
}

/** Endpoints worth reading. "Run" uses runCodeFunctionHttp, which is left out on purpose. */
export const WATCHED = new Set(["executeCodeFunctionHttp", "runSqlFunctionHttp", "getProblemMetadataFunctionHttp"]);

export function readExchange(endpoint: string, requestBody: string, responseBody: string): NeetCodeEvent | undefined {
  if (!WATCHED.has(endpoint)) return undefined;
  const request = parse(requestBody)?.data;
  const result = parse(responseBody)?.data;
  if (!isObject(request) || !isObject(result)) return undefined;
  const problemId = text(request.problemId, 150);
  if (!problemId) return undefined;

  if (endpoint === "getProblemMetadataFunctionHttp") {
    const event: NeetCodeEvent = { kind: "problem", problemId };
    const tag = text(result.tag, 60);
    if (tag) event.tag = tag;
    if (Array.isArray(result.submissionHistory)) event.historyLength = result.submissionHistory.length;
    return event;
  }

  const sql = endpoint === "runSqlFunctionHttp";
  // The same SQL endpoint serves "Run", marked by runOnly.
  if (sql && request.runOnly !== false) return undefined;
  const verdict = isObject(result.status) ? result.status.description : undefined;
  if (typeof verdict !== "string") return undefined;
  if (verdict !== "Accepted") return { kind: "judged", problemId, accepted: false };

  const code = text(request.rawCode, MAX_CODE);
  const language = sql ? "sql" : text(request.lang, 40);
  if (!code || !language) return undefined;
  const submittedAt = text(result.date, 40);
  return { kind: "judged", problemId, accepted: true, language, code, ...(submittedAt ? { submittedAt } : {}) };
}

/**
 * NeetCode lists completed problems per topic by LeetCode slug, such as
 * { "Stack": ["valid-parentheses/"] }. Returns the slugs.
 */
export function readCompleted(data: unknown): string[] {
  if (!isObject(data)) throw new Error("NeetCode's list of completed problems had an unexpected format.");
  const slugs = new Set<string>();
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

export function readPastProblem(problemId: string, data: unknown): PastProblem {
  if (!isObject(data)) throw new Error("NeetCode's problem details had an unexpected format.");
  const problem: PastProblem = { problemId, submissions: [] };
  const tag = text(data.tag, 60);
  if (tag) problem.tag = tag;
  const history = Array.isArray(data.submissionHistory) ? data.submissionHistory : [];
  history.forEach((entry: unknown, index) => {
    if (!isObject(entry) || entry.statusDescription !== "Accepted") return;
    const code = text(entry.code, MAX_CODE);
    const language = text(entry.language, 40);
    if (!code || !language) return;
    const submittedAt = text(entry.date, 40);
    problem.submissions.push({ index, language, code, ...(submittedAt ? { submittedAt } : {}) });
  });
  return problem;
}
