export type Site = "neetcode" | "leetcode";

/** An accepted submission, after validation. */
export interface Submission {
  site: Site;
  /** The site's own problem identifier: a NeetCode ID or a LeetCode slug. */
  problemId: string;
  /** The site's own language key, lower case. */
  language: string;
  code: string;
  /** Position in the site's submission history, when known. NeetCode only. */
  index?: number;
  /** NeetCode's `tag`, when known. Decides the topic folder. */
  tag?: string;
  /** Marks a database problem, which LeetCode files under SQL. */
  database?: boolean;
  submittedAt?: string;
}

export interface QueueItem extends Submission {
  id: string;
  origin: "live" | "bulk";
  queuedAt: number;
  /** LeetCode's number for a past submission, so it is fetched only once. */
  remoteId?: string;
  /** Set when the item cannot be filed without a person's help. */
  held?: string;
}

export interface Settings {
  owner: string;
  repo: string;
  branch: string;
  dryRun: boolean;
  sites: Record<Site, boolean>;
}

export const DEFAULT_SETTINGS: Settings = {
  owner: "",
  repo: "",
  branch: "main",
  dryRun: true,
  sites: { neetcode: true, leetcode: true },
};

/** A short message for the page a submission came from. */
export interface Notice {
  text: string;
  problem: boolean;
}

export interface ErrorEntry {
  at: number;
  code: string;
  message: string;
}

export type HistoryStatus = "idle" | "running" | "cancelled" | "failed" | "done";

export interface HistoryState {
  status: HistoryStatus;
  /** False until the list of problems has been fetched. */
  listed: boolean;
  problemIds: string[];
  cursor: number;
  found: number;
  /** Consecutive failures of the current step, for backoff. */
  attempts: number;
  /** Problems skipped in a row, to notice when every request is failing. */
  skipped: number;
  waitUntil: number;
  /** LeetCode: where the next page of the current list starts. */
  offset: number;
  /** LeetCode: submissions of the current problem still to fetch. */
  codes: string[];
  /** LeetCode: whether `codes` holds the whole list for the current problem. */
  collected: boolean;
  message?: string;
}

export const EMPTY_HISTORY: HistoryState = {
  status: "idle",
  listed: false,
  problemIds: [],
  cursor: 0,
  found: 0,
  attempts: 0,
  skipped: 0,
  waitUntil: 0,
  offset: 0,
  codes: [],
  collected: false,
};
