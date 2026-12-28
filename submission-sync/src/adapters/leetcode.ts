// LeetCode's request and response shapes, as captured from a signed-in session:
//   POST /problems/<slug>/submit/                  { question_id, lang, typed_code } -> { submission_id }
//   GET  /submissions/detail/<number>/v2/check/    { state, status_msg, question_id, lang, submission_id }
// Past submissions come from three of the site's own GraphQL queries, observed
// the same way and cut down to the fields used here.
import { PROBLEM_ID } from "../core/ids.ts";

const MAX_CODE = 200_000;

export interface LeetCodeEvent {
  kind: "accepted";
  problemId: string;
  language: string;
  code: string;
}

type Json = Record<string, unknown>;

function parse(body: unknown): Json | undefined {
  if (typeof body !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
  } catch {
    return undefined;
  }
}

const SUBMIT = /^\/problems\/([a-z0-9-]+)\/submit\/?$/;
// Only numbered submissions. Anything else, such as a Run, is not one.
const CHECK = /^\/submissions\/detail\/(\d+)\/(?:v\d+\/)?check\/?$/;

/** The path of a submit or verdict request on LeetCode, or undefined. */
export function pathOf(url: string, base: string): string | undefined {
  try {
    const { origin, pathname } = new URL(url, base);
    return origin === "https://leetcode.com" && (SUBMIT.test(pathname) || CHECK.test(pathname)) ? pathname : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Joins the code from a submit request to its verdict, which arrives later in
 * a separate polling request. Both carry the submission's number.
 */
export class LeetCodeWatcher {
  readonly #waiting = new Map<string, LeetCodeEvent>();

  read(path: string, requestBody: unknown, responseBody: string): LeetCodeEvent | undefined {
    const slug = SUBMIT.exec(path)?.[1];
    if (slug !== undefined) {
      this.#submitted(slug, parse(requestBody), parse(responseBody));
      return undefined;
    }
    const id = CHECK.exec(path)?.[1];
    return id === undefined ? undefined : this.#checked(id, parse(responseBody));
  }

  #submitted(slug: string, request: Json | undefined, response: Json | undefined): void {
    const id = response?.submission_id;
    if (!request || !Number.isSafeInteger(id) || !PROBLEM_ID.test(slug)) return;
    const { lang, typed_code: code } = request;
    if (typeof lang !== "string" || typeof code !== "string" || !code || code.length > MAX_CODE) return;
    this.#waiting.set(String(id), { kind: "accepted", problemId: slug, language: lang, code });
  }

  #checked(id: string, result: Json | undefined): LeetCodeEvent | undefined {
    // Still judging: { "state": "RUNNING_TESTS" }.
    if (result?.state !== "SUCCESS") return undefined;
    const submission = this.#waiting.get(id);
    this.#waiting.delete(id);
    return result.status_msg === "Accepted" && String(result.submission_id) === id ? submission : undefined;
  }
}

// ---- Past submissions ----

export const PROBLEMS_PER_PAGE = 50;
export const SUBMISSIONS_PER_PAGE = 20;
const ACCEPTED = 10;

export interface GraphQL {
  operationName: string;
  query: string;
  variables: Json;
}

export const problemsQuery = (skip: number): GraphQL => ({
  operationName: "userProgressQuestionList",
  query: `query userProgressQuestionList($filters: UserProgressQuestionListInput) {
  userProgressQuestionList(filters: $filters) { totalNum questions { titleSlug questionStatus } }
}`,
  variables: { filters: { skip, limit: PROBLEMS_PER_PAGE } },
});

export const submissionsQuery = (questionSlug: string, offset: number): GraphQL => ({
  operationName: "submissionList",
  query: `query submissionList($offset: Int!, $limit: Int!, $lastKey: String, $questionSlug: String!, $lang: Int, $status: Int) {
  questionSubmissionList(offset: $offset, limit: $limit, lastKey: $lastKey, questionSlug: $questionSlug, lang: $lang, status: $status) {
    hasNext submissions { id statusDisplay }
  }
}`,
  variables: { questionSlug, offset, limit: SUBMISSIONS_PER_PAGE, lastKey: null, status: ACCEPTED },
});

export const codeQuery = (submissionId: string): GraphQL => ({
  operationName: "submissionDetails",
  query: `query submissionDetails($submissionId: ID!) {
  submissionDetails(submissionIdV2: $submissionId) { code timestamp statusCode lang { name } question { titleSlug } }
}`,
  variables: { submissionId },
});

export interface ProblemPage {
  slugs: string[];
  /** Where the next page starts, or null after the last one. */
  next: number | null;
}
export interface SubmissionPage {
  /** Accepted submissions, newest first. */
  ids: string[];
  next: number | null;
}
export interface PastCode {
  slug: string;
  language: string;
  code: string;
  submittedAt?: string;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const odd = () => new Error("LeetCode's answer had an unexpected format.");

/** Each reader returns null when LeetCode has no data for a signed-out visitor. */
export function readProblems(data: unknown, skip: number): ProblemPage | null {
  if (!isObject(data)) throw odd();
  const list = data.userProgressQuestionList;
  if (list === null) return null;
  if (!isObject(list) || !Array.isArray(list.questions) || typeof list.totalNum !== "number") throw odd();
  const slugs = list.questions.flatMap((q: unknown) =>
    isObject(q) && q.questionStatus === "SOLVED" && typeof q.titleSlug === "string" && PROBLEM_ID.test(q.titleSlug) ? [q.titleSlug] : [],
  );
  const end = skip + list.questions.length;
  return { slugs, next: list.questions.length > 0 && end < list.totalNum ? end : null };
}

export function readSubmissions(data: unknown, offset: number): SubmissionPage | null {
  if (!isObject(data)) throw odd();
  const list = data.questionSubmissionList;
  if (list === null) return null;
  if (!isObject(list) || !Array.isArray(list.submissions)) throw odd();
  const ids = list.submissions.flatMap((s: unknown) =>
    isObject(s) && s.statusDisplay === "Accepted" && /^\d{1,20}$/.test(String(s.id)) ? [String(s.id)] : [],
  );
  const more = list.hasNext === true && list.submissions.length > 0;
  return { ids, next: more ? offset + list.submissions.length : null };
}

export function readCode(data: unknown): PastCode | null {
  if (!isObject(data)) throw odd();
  const details = data.submissionDetails;
  if (details === null) return null;
  if (!isObject(details) || !isObject(details.lang) || !isObject(details.question)) throw odd();
  const { code, statusCode, timestamp } = details;
  const language = details.lang.name;
  const slug = details.question.titleSlug;
  if (statusCode !== ACCEPTED || typeof slug !== "string" || typeof language !== "string") throw odd();
  if (typeof code !== "string" || !code || code.length > MAX_CODE) throw odd();
  const at = typeof timestamp === "number" && timestamp > 0 ? new Date(timestamp * 1000) : undefined;
  return { slug, language, code, ...(at && !Number.isNaN(at.getTime()) ? { submittedAt: at.toISOString() } : {}) };
}
