// LeetCode's request and response shapes, as captured from a signed-in session:
//   POST /problems/<slug>/submit/                  { question_id, lang, typed_code } -> { submission_id }
//   GET  /submissions/detail/<number>/v2/check/    { state, status_msg, question_id, lang, submission_id }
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
