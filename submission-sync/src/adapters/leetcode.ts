// LeetCode's request and response shapes, as captured from a signed-in session:
//   POST /problems/<slug>/submit/                  { question_id, lang, typed_code }
//   GET  /submissions/detail/<number>/v2/check/    { state, status_msg, question_id, lang, submission_id }
// The submit response has not been captured, so nothing here depends on it.
import { PROBLEM_ID } from "../core/ids.ts";

const MAX_CODE = 200_000;
/** A submission with no verdict after this long was given up on. */
const ABANDONED_AFTER = 120_000;

export interface LeetCodeEvent {
  kind: "accepted";
  problemId: string;
  language: string;
  code: string;
}

interface Pending {
  problemId: string;
  language: string;
  code: string;
  sentAt: number;
  /** Another submission of the same problem was sent before this one's verdict. */
  unclear: boolean;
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
 * a separate polling request. Both name the question and the language.
 */
export class LeetCodeWatcher {
  readonly #pending = new Map<string, Pending>();
  readonly #judged = new Set<string>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  read(path: string, requestBody: unknown, responseBody: string): LeetCodeEvent | undefined {
    const slug = SUBMIT.exec(path)?.[1];
    if (slug !== undefined) {
      this.#submitted(slug, parse(requestBody));
      return undefined;
    }
    const id = CHECK.exec(path)?.[1];
    return id === undefined ? undefined : this.#checked(id, parse(responseBody));
  }

  #submitted(slug: string, request: Json | undefined): void {
    if (!request || !PROBLEM_ID.test(slug)) return;
    const { question_id: question, lang, typed_code: code } = request;
    if (typeof question !== "string" || typeof lang !== "string" || typeof code !== "string") return;
    if (!code || code.length > MAX_CODE) return;
    const earlier = this.#pending.get(question);
    const sentAt = this.#now();
    const waiting = earlier !== undefined && sentAt - earlier.sentAt < ABANDONED_AFTER;
    const unclear = waiting && (earlier.unclear || earlier.code !== code || earlier.language !== lang);
    this.#pending.set(question, { problemId: slug, language: lang, code, sentAt, unclear });
  }

  #checked(id: string, result: Json | undefined): LeetCodeEvent | undefined {
    // Still judging: { "state": "RUNNING_TESTS" }.
    if (result?.state !== "SUCCESS" || String(result.submission_id) !== id || this.#judged.has(id)) return undefined;
    this.#judged.add(id);
    const question = String(result.question_id);
    const pending = this.#pending.get(question);
    if (!pending) return undefined;
    this.#pending.delete(question);
    if (result.status_msg !== "Accepted" || result.lang !== pending.language || pending.unclear) return undefined;
    return { kind: "accepted", problemId: pending.problemId, language: pending.language, code: pending.code };
  }
}
