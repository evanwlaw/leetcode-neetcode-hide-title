// Everything that crosses from a web page into the extension is checked here.
// The page is untrusted: any script on it could imitate these messages.
import type { NeetCodeEvent, PastProblem } from "../adapters/neetcode.ts";
import type { LeetCodeEvent, PastCode, ProblemPage, SubmissionPage } from "../adapters/leetcode.ts";
import { PROBLEM_ID } from "./ids.ts";

export const CHANNEL = "submission-sync/v1";
export const MAX_CODE_BYTES = 200_000;
const MAX_HISTORY = 5_000;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && v.length <= 150 && PROBLEM_ID.test(v);
const isIndex = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 100_000;
const isLanguage = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9+#_-]{1,40}$/.test(v);
const isTag = (v: unknown): v is string => typeof v === "string" && /^[\w &+-]{1,60}$/.test(v);
const isDate = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));

function code(v: unknown): string | undefined {
  if (typeof v !== "string" || v.trim() === "" || v.length > MAX_CODE_BYTES) return undefined;
  // Git stores UTF-8, which cannot hold half of a surrogate pair.
  return v.toWellFormed();
}

/** Rebuilds the event from known fields only, or returns undefined. */
export function checkNeetCodeEvent(value: unknown): NeetCodeEvent | undefined {
  if (!isObject(value) || !isId(value.problemId)) return undefined;
  const { problemId } = value;
  if (value.kind === "problem") {
    return {
      kind: "problem",
      problemId,
      ...(isTag(value.tag) ? { tag: value.tag } : {}),
      ...(isIndex(value.historyLength) ? { historyLength: value.historyLength } : {}),
    };
  }
  if (value.kind !== "judged") return undefined;
  if (value.accepted === false) return { kind: "judged", problemId, accepted: false };
  const checked = code(value.code);
  if (value.accepted !== true || !checked || !isLanguage(value.language)) return undefined;
  return {
    kind: "judged",
    problemId,
    accepted: true,
    language: value.language.toLowerCase(),
    code: checked,
    ...(isDate(value.submittedAt) ? { submittedAt: value.submittedAt } : {}),
  };
}

export function checkLeetCodeEvent(value: unknown): LeetCodeEvent | undefined {
  if (!isObject(value) || value.kind !== "accepted" || !isId(value.problemId) || !isLanguage(value.language)) return undefined;
  const checked = code(value.code);
  if (!checked) return undefined;
  return { kind: "accepted", problemId: value.problemId, language: value.language.toLowerCase(), code: checked };
}

export type HistoryRequest =
  | { op: "completed" }
  | { op: "problem"; problemId: string }
  | { op: "lc-problems"; skip: number }
  | { op: "lc-submissions"; slug: string; offset: number }
  | { op: "lc-code"; slug: string; id: string };

const isSubmissionId = (v: unknown): v is string => typeof v === "string" && /^\d{1,20}$/.test(v);

export function checkHistoryRequest(value: unknown): HistoryRequest | undefined {
  if (!isObject(value)) return undefined;
  if (value.op === "completed") return { op: "completed" };
  if (value.op === "problem" && isId(value.problemId)) return { op: "problem", problemId: value.problemId };
  if (value.op === "lc-problems" && isIndex(value.skip)) return { op: "lc-problems", skip: value.skip };
  if (!isId(value.slug)) return undefined;
  if (value.op === "lc-submissions" && isIndex(value.offset)) return { op: "lc-submissions", slug: value.slug, offset: value.offset };
  if (value.op === "lc-code" && isSubmissionId(value.id)) return { op: "lc-code", slug: value.slug, id: value.id };
  return undefined;
}

export type HistoryFailure = "signed_out" | "rate_limited" | "failed";
export type HistoryReply =
  | { ok: true; op: "completed"; slugs: string[] }
  | { ok: true; op: "problem"; problem: PastProblem }
  | { ok: true; op: "lc-problems"; page: ProblemPage }
  | { ok: true; op: "lc-submissions"; page: SubmissionPage }
  | { ok: true; op: "lc-code"; past: PastCode }
  | { ok: false; reason: HistoryFailure; retryAfter?: number };

/** Checks a page's reply against the request that asked for it. */
export function checkHistoryReply(request: HistoryRequest, value: unknown): HistoryReply {
  const failed: HistoryReply = { ok: false, reason: "failed" };
  if (!isObject(value)) return failed;
  if (value.ok === false) {
    const reason = value.reason === "signed_out" || value.reason === "rate_limited" ? value.reason : "failed";
    const wait = value.retryAfter;
    return { ok: false, reason, ...(typeof wait === "number" && wait > 0 && wait <= 86_400 ? { retryAfter: wait } : {}) };
  }
  if (value.ok !== true) return failed;
  if (request.op === "completed") {
    const ids = value.slugs;
    if (!Array.isArray(ids) || ids.length > 10_000 || !ids.every(isId)) return failed;
    return { ok: true, op: "completed", slugs: [...new Set(ids)] };
  }
  if (request.op === "lc-problems" || request.op === "lc-submissions") {
    const page = value.page;
    if (!isObject(page)) return failed;
    // The next page must be further on, so a bad answer cannot cause a loop.
    const from = request.op === "lc-problems" ? request.skip : request.offset;
    const { next } = page;
    if (next !== null && !(isIndex(next) && next > from)) return failed;
    if (request.op === "lc-problems") {
      const { slugs } = page;
      if (!Array.isArray(slugs) || slugs.length > 500 || !slugs.every(isId)) return failed;
      return { ok: true, op: "lc-problems", page: { slugs, next } };
    }
    const { ids } = page;
    if (!Array.isArray(ids) || ids.length > 500 || !ids.every(isSubmissionId)) return failed;
    return { ok: true, op: "lc-submissions", page: { ids, next } };
  }
  if (request.op === "lc-code") {
    const past = value.past;
    if (!isObject(past) || past.slug !== request.slug || !isLanguage(past.language)) return failed;
    const checked = code(past.code);
    if (!checked) return failed;
    return {
      ok: true,
      op: "lc-code",
      past: {
        slug: request.slug,
        language: past.language.toLowerCase(),
        code: checked,
        ...(isDate(past.submittedAt) ? { submittedAt: past.submittedAt } : {}),
      },
    };
  }
  const problem = value.problem;
  if (!isObject(problem) || problem.problemId !== request.problemId || !Array.isArray(problem.submissions)) return failed;
  if (problem.submissions.length > MAX_HISTORY) return failed;
  const submissions: PastProblem["submissions"] = [];
  for (const entry of problem.submissions as unknown[]) {
    if (!isObject(entry) || !isIndex(entry.index) || !isLanguage(entry.language)) return failed;
    const checked = code(entry.code);
    if (!checked) return failed;
    submissions.push({
      index: entry.index,
      language: entry.language.toLowerCase(),
      code: checked,
      ...(isDate(entry.submittedAt) ? { submittedAt: entry.submittedAt } : {}),
    });
  }
  return {
    ok: true,
    op: "problem",
    problem: { problemId: request.problemId, ...(isTag(problem.tag) ? { tag: problem.tag } : {}), submissions },
  };
}
