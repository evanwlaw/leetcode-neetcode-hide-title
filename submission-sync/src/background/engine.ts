import type { LeetCodeEvent } from "../adapters/leetcode.ts";
import type { NeetCodeEvent } from "../adapters/neetcode.ts";
import { GitHubClient, GitHubError, type ConnectionReport, type RepoTarget } from "../core/github.ts";
import { isDatabaseLanguage } from "../core/languages.ts";
import { neetcodeIdForSlug } from "../core/mapping.ts";
import type { HistoryFailure, HistoryReply, HistoryRequest } from "../core/messages.ts";
import { BULK_COMMIT_SIZE, planCommits } from "../core/planner.ts";
import {
  DEFAULT_SETTINGS,
  EMPTY_HISTORY,
  type ErrorEntry,
  type HistoryState,
  type Notice,
  type QueueItem,
  type Settings,
  type Site,
} from "../core/types.ts";

export interface Store {
  get(keys: string[]): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}

export interface Preview {
  at: number;
  commits: { message: string; paths: string[] }[];
}

interface Block {
  until: number;
  attempts: number;
  code: string;
  message: string;
}

/** Everything the extension remembers. All of it survives a worker restart. */
interface State {
  settings: Settings;
  token: string;
  tokenExpiresAt: string;
  queue: QueueItem[];
  preview: Preview | null;
  errors: ErrorEntry[];
  lastSync: { at: number; message: string; files: number } | null;
  alreadySaved: number;
  block: Block | null;
  /** NeetCode's past sync. Kept under this name since the first version. */
  history: HistoryState;
  leetcodeHistory: HistoryState;
  /** Past LeetCode submissions known to be in the repo. */
  leetcodeSaved: string[];
  /** NeetCode's tag for each problem seen, which decides its topic folder. */
  tags: Record<string, string>;
  /** Length of NeetCode's submission history for each problem seen. */
  counts: Record<string, number>;
}

const EMPTY: State = {
  settings: DEFAULT_SETTINGS,
  token: "",
  tokenExpiresAt: "",
  queue: [],
  preview: null,
  errors: [],
  lastSync: null,
  alreadySaved: 0,
  block: null,
  history: EMPTY_HISTORY,
  leetcodeHistory: EMPTY_HISTORY,
  leetcodeSaved: [],
  tags: {},
  counts: {},
};

export type PublicHistory = Pick<HistoryState, "status" | "cursor" | "found" | "waitUntil" | "message"> & { total: number };

export type PublicState = Pick<
  State,
  "settings" | "tokenExpiresAt" | "preview" | "errors" | "lastSync" | "alreadySaved" | "block"
> & {
  hasToken: boolean;
  connected: boolean;
  pending: number;
  held: { problemId: string; reason: string }[];
  histories: Record<Site, PublicHistory>;
};

export interface EngineOptions {
  store: Store;
  /** Asks an open, signed-in tab of that site. Undefined means no tab answered. */
  askPage(site: Site, request: HistoryRequest): Promise<HistoryReply | undefined>;
  /** Wakes the worker about once a minute while there is unfinished work. */
  setWakeups(on: boolean): Promise<void>;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const UNTIL_RETRY = Number.MAX_SAFE_INTEGER;
const MAX_CONFLICTS = 5;
const STEP_DELAY: Record<Site, number> = { neetcode: 1_500, leetcode: 2_000 };
const SITES = ["neetcode", "leetcode"] as const;
const STEP_ATTEMPTS = 4;
/** Longest wait to sit through; anything longer is left to the wake-up alarm. */
const LONGEST_SLEEP = 20_000;

const NAME: Record<Site, string> = { neetcode: "NeetCode", leetcode: "LeetCode" };
const HISTORY_KEY = { neetcode: "history", leetcode: "leetcodeHistory" } as const;
const FAILURES: Record<HistoryFailure | "no_tab", (site: Site) => string> = {
  no_tab: (site) => `Open ${site}.${site === "neetcode" ? "io" : "com"} in a tab, sign in, then press Resume.`,
  signed_out: (site) => `${NAME[site]} did not accept the request. Reload your signed-in ${NAME[site]} tab, then press Resume.`,
  rate_limited: (site) => `${NAME[site]} asked to slow down. Waiting before the next request.`,
  failed: (site) => `${NAME[site]} did not answer as expected. Trying again shortly.`,
};

const sameTarget = (a: RepoTarget, b: RepoTarget) => a.owner === b.owner && a.repo === b.repo && a.branch === b.branch;

export function checkSettings(value: unknown): Settings | string {
  const v = (value ?? {}) as Record<string, unknown>;
  const field = (key: string) => (typeof v[key] === "string" ? (v[key] as string).trim() : "");
  const owner = field("owner");
  const repo = field("repo");
  const branch = field("branch");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) return "Enter the owner's GitHub username.";
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo) || /^\.+$/.test(repo)) return "Enter the repo name only, not its link.";
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(branch) || /\.\.|^\/|\/$|\/\//.test(branch)) return "Enter a valid branch name.";
  const sites = (v.sites ?? {}) as Record<string, unknown>;
  return {
    owner,
    repo,
    branch,
    // Anything other than an explicit false keeps writes off.
    dryRun: v.dryRun !== false,
    sites: { neetcode: sites.neetcode !== false, leetcode: sites.leetcode !== false },
  };
}

export class Engine {
  readonly #options: EngineOptions;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #lock: Promise<unknown> = Promise.resolve();
  #sync: Promise<void> | undefined;
  #syncAgain = false;
  readonly #walks = new Map<Site, Promise<void>>();
  /** Live submissions whose page is waiting to hear what happened. */
  readonly #notices = new Map<string, Notice | undefined>();

  constructor(options: EngineOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // ---- State -------------------------------------------------------------

  async #read(): Promise<State> {
    const stored = await this.#options.store.get(Object.keys(EMPTY));
    return { ...EMPTY, ...stored } as State;
  }

  /** Reads, changes and saves state as one step, so no two updates overlap. */
  #update(change: (state: State) => Partial<State> | undefined): Promise<State> {
    const run = this.#lock.then(async () => {
      const state = await this.#read();
      const changes = change(state);
      if (changes) await this.#options.store.set(changes);
      return { ...state, ...changes };
    });
    this.#lock = run.catch(() => {});
    return run;
  }

  async publicState(): Promise<PublicState> {
    const state = await this.#read();
    const { token, queue, settings, tokenExpiresAt, preview, errors, lastSync, alreadySaved, block } = state;
    const summary = (h: HistoryState): PublicHistory => ({
      status: h.status,
      cursor: h.cursor,
      total: h.problemIds.length,
      found: h.found,
      waitUntil: h.waitUntil,
      ...(h.message ? { message: h.message } : {}),
    });
    return {
      settings,
      tokenExpiresAt,
      preview,
      errors,
      lastSync,
      alreadySaved,
      block,
      hasToken: token !== "",
      connected: token !== "" && settings.owner !== "" && settings.repo !== "",
      pending: queue.filter((i) => !i.held).length,
      held: queue.filter((i) => i.held).map((i) => ({ problemId: i.problemId, reason: i.held! })),
      histories: { neetcode: summary(state.history), leetcode: summary(state.leetcodeHistory) },
    };
  }

  // ---- Commands ----------------------------------------------------------

  /** Continues whatever a stopped worker left behind. */
  async resume(): Promise<void> {
    for (const site of SITES) void this.#startWalk(site);
    await this.sync();
  }

  /** Records the event. Returns the ID of a submission that `notice` can report on. */
  async onNeetCodeEvent(event: NeetCodeEvent): Promise<string | undefined> {
    const { problemId } = event;
    let id: string | undefined;
    await this.#update((state) => {
      if (event.kind === "problem") {
        return {
          ...(event.tag ? { tags: { ...state.tags, [problemId]: event.tag } } : {}),
          ...(event.historyLength === undefined ? {} : { counts: { ...state.counts, [problemId]: event.historyLength } }),
        };
      }
      // Failed submissions take a number too, so they are counted.
      const index = Object.hasOwn(state.counts, problemId) ? state.counts[problemId] : undefined;
      const counts = index === undefined ? state.counts : { ...state.counts, [problemId]: index + 1 };
      if (!event.accepted || !state.settings.sites.neetcode) return { counts };
      const item = this.#item("neetcode", "live", {
        problemId,
        language: event.language,
        code: event.code,
        ...(index === undefined ? {} : { index }),
        ...(event.submittedAt ? { submittedAt: event.submittedAt } : {}),
      });
      id = item.id;
      return { counts, queue: enqueue(state.queue, [item]) };
    });
    if (id) this.#notices.set(id, undefined);
    void this.sync();
    return id;
  }

  async onLeetCodeEvent(event: LeetCodeEvent): Promise<string | undefined> {
    const { problemId, language, code } = event;
    const item = this.#item("leetcode", "live", {
      problemId,
      language,
      code,
      ...(isDatabaseLanguage(language) ? { database: true } : {}),
    });
    const state = await this.#update(({ settings, queue }) =>
      settings.sites.leetcode ? { queue: enqueue(queue, [item]) } : undefined,
    );
    if (!state.settings.sites.leetcode) return undefined;
    this.#notices.set(item.id, undefined);
    void this.sync();
    return item.id;
  }

  /**
   * Waits for the submission's sync to finish and says what happened. Names the
   * file but not the problem, which some people hide while practising.
   */
  async notice(id: string): Promise<Notice> {
    await this.sync();
    const known = this.#notices.get(id);
    this.#notices.delete(id);
    if (known) return known;
    const { token, settings, block } = await this.#read();
    if (!token || !settings.repo) return { text: "Accepted solution picked up. Finish setup in Options to save it.", problem: true };
    if (block && block.until > this.#now()) return { text: `Accepted solution picked up, not saved yet. ${block.message}`, problem: true };
    return { text: "Accepted solution picked up. It is waiting to be saved.", problem: false };
  }

  #tell(id: string, text: string, problem = false): void {
    if (this.#notices.has(id)) this.#notices.set(id, { text, problem });
  }

  #item(site: Site, origin: QueueItem["origin"], fields: Omit<QueueItem, "id" | "site" | "origin" | "queuedAt">): QueueItem {
    return { id: crypto.randomUUID(), site, origin, queuedAt: this.#now(), ...fields };
  }

  async saveSettings(value: unknown, token: unknown): Promise<string | undefined> {
    const settings = checkSettings(value);
    if (typeof settings === "string") return settings;
    const newToken = typeof token === "string" ? token.trim() : "";
    if (newToken && !/^[A-Za-z0-9_]{20,300}$/.test(newToken)) return "That does not look like a GitHub token.";
    await this.#update((state) => ({
      settings: { ...settings, sites: state.settings.sites },
      block: null,
      ...(sameTarget(settings, state.settings) ? {} : { preview: null, leetcodeSaved: [] }),
      ...(newToken ? { token: newToken, tokenExpiresAt: "" } : {}),
    }));
    void this.sync();
    return undefined;
  }

  async removeToken(): Promise<void> {
    await this.#update(() => ({ token: "", tokenExpiresAt: "", block: null }));
  }

  async setSite(site: unknown, on: unknown): Promise<void> {
    if ((site !== "neetcode" && site !== "leetcode") || typeof on !== "boolean") return;
    await this.#update(({ settings }) => ({ settings: { ...settings, sites: { ...settings.sites, [site]: on } } }));
    if (!on) await this.cancelHistory(site);
  }

  async retry(): Promise<void> {
    await this.#update(() => ({ block: null, errors: [] }));
    await this.sync();
  }

  /** Empties the queue. Nothing on GitHub changes. */
  async discardPending(): Promise<void> {
    await this.#update(() => ({ queue: [], preview: null, block: null }));
  }

  async testConnection(): Promise<ConnectionReport> {
    const state = await this.#read();
    if (!state.token || !state.settings.repo) throw new Error("Save the token, owner and repo first.");
    const client = this.#client(state);
    try {
      return await client.testConnection();
    } finally {
      await this.#rememberExpiry(client);
    }
  }

  // ---- Writing to GitHub ---------------------------------------------------

  #client(state: State): GitHubClient {
    return new GitHubClient(state.token, state.settings, {
      ...(this.#options.fetch ? { fetch: this.#options.fetch } : {}),
      ...(state.tokenExpiresAt ? { tokenExpiresAt: state.tokenExpiresAt } : {}),
    });
  }

  async #rememberExpiry(client: GitHubClient): Promise<void> {
    const expiry = client.tokenExpiresAt;
    if (expiry) await this.#update((s) => (s.tokenExpiresAt === expiry ? undefined : { tokenExpiresAt: expiry }));
  }

  /** Works through the queue. Only one pass runs at a time. */
  sync(): Promise<void> {
    if (this.#sync) {
      this.#syncAgain = true;
      return this.#sync;
    }
    this.#sync = (async () => {
      try {
        do {
          this.#syncAgain = false;
          await this.#syncOnce();
        } while (this.#syncAgain);
      } finally {
        this.#sync = undefined;
        await this.#updateWakeups();
      }
    })();
    return this.#sync;
  }

  async #syncOnce(): Promise<void> {
    for (let conflicts = 0; ; ) {
      const state = await this.#read();
      if (!state.token || !state.settings.repo) return;
      if (state.block && state.block.until > this.#now()) return;
      const items = readyItems(state);
      if (items.length === 0) return;

      const client = this.#client(state);
      try {
        await this.#updateWakeups();
        await this.#writeQueue(client, state, items);
        await this.#update((s) => (s.block ? { block: null } : undefined));
        return;
      } catch (error) {
        const failure =
          error instanceof GitHubError ? error : new GitHubError("unavailable", "Something went wrong while syncing.");
        if (failure.code === "conflict" && ++conflicts < MAX_CONFLICTS) {
          await this.#sleep(300 * 2 ** conflicts);
          continue;
        }
        await this.#block(failure);
        return;
      } finally {
        await this.#rememberExpiry(client);
      }
    }
  }

  async #writeQueue(client: GitHubClient, state: State, items: QueueItem[]): Promise<void> {
    const { settings } = state;
    const head = await client.readHead();
    const plan = await planCommits(items, head.files);

    const done = new Set(plan.duplicates.map((d) => d.itemId));
    const held = new Map(plan.held.map((h) => [h.itemId, h.reason]));
    const planned = new Set(items.map((i) => i.id));
    await this.#update((s) => ({
      ...(settings.dryRun ? {} : { leetcodeSaved: remember(s, done) }),
      alreadySaved: s.alreadySaved + s.queue.filter((i) => done.has(i.id)).length,
      queue: s.queue
        .filter((i) => !done.has(i.id))
        .map((i) => {
          if (!planned.has(i.id)) return i;
          const { held: _old, ...item } = i;
          const reason = held.get(i.id);
          return reason ? { ...item, held: reason } : item;
        }),
      preview:
        settings.dryRun && s.settings.dryRun && sameTarget(settings, s.settings)
          ? { at: this.#now(), commits: plan.commits.map((c) => ({ message: c.message, paths: c.files.map((f) => f.path) })) }
          : null,
    }));
    for (const { itemId } of plan.duplicates) this.#tell(itemId, "Accepted. This code is already in your repo.");
    for (const { itemId } of plan.held) this.#tell(itemId, "Accepted solution picked up, but it needs your attention. Open the extension.", true);
    if (settings.dryRun) {
      for (const file of plan.commits.flatMap((c) => c.files)) {
        this.#tell(file.itemId, `Accepted. Dry run: would save ${fileName(file.path)}.`);
      }
      return;
    }

    let tip: { commit: string; tree: string } = head;
    for (const commit of plan.commits) {
      // Stop at once if the person changed something while this was running.
      const latest = await this.#read();
      if (latest.settings.dryRun || latest.token !== state.token || !sameTarget(latest.settings, settings)) {
        this.#syncAgain = true;
        return;
      }
      const queued = new Set(latest.queue.map((i) => i.id));
      if (!commit.files.every((f) => queued.has(f.itemId))) {
        this.#syncAgain = true;
        return;
      }
      tip = await client.commit(tip, commit);
      const written = new Set(commit.files.map((f) => f.itemId));
      for (const file of commit.files) this.#tell(file.itemId, `Accepted. Saved to GitHub as ${fileName(file.path)}.`);
      await this.#update((s) => ({
        leetcodeSaved: remember(s, written),
        queue: s.queue.filter((i) => !written.has(i.id)),
        lastSync: { at: this.#now(), message: commit.message.split("\n")[0]!, files: commit.files.length },
      }));
    }
  }

  async #block(error: GitHubError): Promise<void> {
    await this.#update((state) => {
      const attempts = (state.block?.attempts ?? 0) + 1;
      const passing = error.code === "unavailable" || error.code === "conflict";
      const until =
        error.code === "rate_limited"
          ? (error.retryAt ?? this.#now() + 60_000)
          : passing
            ? this.#now() + Math.min(30_000 * 2 ** (attempts - 1), 3_600_000)
            : UNTIL_RETRY;
      return {
        block: { until, attempts, code: error.code, message: error.message },
        errors: addError(state.errors, this.#now(), error.code, error.message),
      };
    });
  }

  async #updateWakeups(): Promise<void> {
    const state = await this.#read();
    const waiting = state.token !== "" && state.block?.until !== UNTIL_RETRY && !state.settings.dryRun && readyItems(state).some((i) => !i.held);
    const blockedPreview = state.settings.dryRun && state.block !== null && state.block.until !== UNTIL_RETRY;
    await this.#options.setWakeups(waiting || blockedPreview || SITES.some((site) => state[HISTORY_KEY[site]].status === "running"));
  }

  // ---- Past submissions ----------------------------------------------------

  async startHistory(site: Site): Promise<void> {
    const key = HISTORY_KEY[site];
    await this.#update((state) => {
      const history = state[key];
      if (history.status === "running" || !state.settings.sites[site]) return undefined;
      const continuing = history.status === "cancelled" || history.status === "failed";
      const kept = continuing ? withoutMessage({ ...EMPTY_HISTORY, ...history }) : EMPTY_HISTORY;
      return { [key]: { ...kept, status: "running", attempts: 0, skipped: 0, waitUntil: 0 } };
    });
    void this.#startWalk(site);
  }

  async cancelHistory(site: Site): Promise<void> {
    const key = HISTORY_KEY[site];
    await this.#update((state) =>
      state[key].status === "running" ? { [key]: { ...withoutMessage(state[key]), status: "cancelled" } } : undefined,
    );
    void this.sync();
  }

  /** Forgets the saved position, so the next start covers everything again. */
  async resetHistory(site: Site): Promise<void> {
    const key = HISTORY_KEY[site];
    await this.#update((state) =>
      state[key].status === "running" ? undefined : { [key]: EMPTY_HISTORY, ...(site === "leetcode" ? { leetcodeSaved: [] } : {}) },
    );
  }

  #startWalk(site: Site): Promise<void> {
    const current = this.#walks.get(site);
    if (current) return current;
    const walk = this.#walkHistory(site).finally(() => {
      this.#walks.delete(site);
      return this.sync();
    });
    this.#walks.set(site, walk);
    return walk;
  }

  /** Waits for current background work. Used by tests. */
  async settled(): Promise<void> {
    while (this.#walks.size > 0 || this.#sync) await Promise.all([...this.#walks.values(), this.#sync]);
  }

  async #walkHistory(site: Site): Promise<void> {
    const key = HISTORY_KEY[site];
    for (;;) {
      const state = await this.#read();
      const history = state[key];
      if (history.status !== "running") return;
      await this.#options.setWakeups(true);
      const wait = history.waitUntil - this.#now();
      if (wait > LONGEST_SLEEP) return;
      if (wait > 0) {
        await this.#sleep(wait);
        continue;
      }
      const request = nextRequest(site, history);
      if (!request) {
        await this.#update((s) =>
          s[key].status === "running" ? { [key]: { ...withoutMessage(s[key]), status: "done" } } : undefined,
        );
        return;
      }
      const reply = await this.#options.askPage(site, request);
      let before = 0;
      const after = await this.#update((s) => {
        before = bulkCount(s, site);
        return this.#recordStep(site, s, request, reply);
      });
      // Plan once per full batch, not once per submission.
      if (Math.floor(bulkCount(after, site) / BULK_COMMIT_SIZE) > Math.floor(before / BULK_COMMIT_SIZE)) void this.sync();
    }
  }

  #recordStep(site: Site, state: State, request: HistoryRequest, reply: HistoryReply | undefined): Partial<State> | undefined {
    const key = HISTORY_KEY[site];
    const history = state[key];
    // The position was reset while this request was under way.
    if (history.status === "idle" || JSON.stringify(nextRequest(site, history)) !== JSON.stringify(request)) return undefined;
    if (history.status !== "running" && !reply?.ok) return undefined;
    const now = this.#now();
    const pause = now + STEP_DELAY[site] + Math.random() * 500;

    if (reply?.ok) {
      const { history: moved, ...changes } = this.#advance(state, history, reply);
      return { ...changes, [key]: { ...withoutMessage(moved), attempts: 0, skipped: 0, waitUntil: pause } };
    }

    const base = withoutMessage(history);
    const reason = reply ? reply.reason : "no_tab";
    const message = FAILURES[reason](site);
    if (reason === "no_tab" || reason === "signed_out") return { [key]: { ...base, status: "failed", message } };

    const attempts = history.attempts + 1;
    if (reason === "failed" && attempts >= STEP_ATTEMPTS) {
      if (!history.listed || history.skipped >= 2) {
        const stopped = `${NAME[site]} keeps answering in a way this extension does not understand. Your position is saved.`;
        return {
          [key]: { ...base, status: "failed", message: stopped },
          errors: addError(state.errors, now, `${site}_failed`, stopped),
        };
      }
      const problem = history.problemIds[history.cursor]!;
      const one = request.op === "lc-code";
      const text = one
        ? `Skipped one submission of "${problem}": ${NAME[site]} did not return its code.`
        : `Skipped "${problem}": ${NAME[site]} did not return its submissions.`;
      const moved = one ? afterCode(base) : nextProblem(base);
      return {
        [key]: { ...moved, attempts: 0, skipped: history.skipped + 1, waitUntil: pause },
        errors: addError(state.errors, now, `${site}_skipped`, text),
      };
    }
    const backoff = Math.min(5_000 * 2 ** (attempts - 1), 600_000);
    const asked = reply && !reply.ok && reply.retryAfter ? reply.retryAfter * 1000 : 0;
    return { [key]: { ...base, attempts, message, waitUntil: now + Math.max(backoff, asked) } };
  }

  /** Moves the position past a good reply and queues what it brought. */
  #advance(state: State, history: HistoryState, reply: HistoryReply & { ok: true }): Partial<State> & { history: HistoryState } {
    switch (reply.op) {
      case "completed": {
        const problemIds = [...new Set(reply.slugs.map((slug) => neetcodeIdForSlug(slug) ?? slug))].sort();
        return { history: { ...history, listed: true, problemIds } };
      }
      case "problem": {
        const { problemId, tag, submissions } = reply.problem;
        const items = submissions.map((s) => this.#item("neetcode", "bulk", { problemId, ...(tag ? { tag } : {}), ...s }));
        return {
          queue: enqueue(state.queue, items),
          ...(tag ? { tags: { ...state.tags, [problemId]: tag } } : {}),
          history: { ...nextProblem(history), found: history.found + items.length },
        };
      }
      case "lc-problems": {
        const problemIds = [...new Set([...history.problemIds, ...reply.page.slugs])];
        const { next } = reply.page;
        return { history: { ...history, problemIds, listed: next === null, offset: next ?? 0 } };
      }
      case "lc-submissions": {
        const codes = [...new Set([...history.codes, ...reply.page.ids])];
        const { next } = reply.page;
        if (next !== null) return { history: { ...history, codes, offset: next } };
        const known = new Set(state.leetcodeSaved);
        // LeetCode lists the newest first. Files are numbered oldest first.
        const wanted = codes.filter((id) => !known.has(id)).reverse();
        if (wanted.length === 0) return { history: nextProblem(history) };
        return { history: { ...history, codes: wanted, collected: true, offset: 0 } };
      }
      case "lc-code": {
        const { slug, language, code, submittedAt } = reply.past;
        const item = this.#item("leetcode", "bulk", {
          problemId: slug,
          language,
          code,
          remoteId: history.codes[0]!,
          ...(isDatabaseLanguage(language) ? { database: true } : {}),
          ...(submittedAt ? { submittedAt } : {}),
        });
        return { queue: enqueue(state.queue, [item]), history: { ...afterCode(history), found: history.found + 1 } };
      }
    }
  }
}

/** The next thing to ask the site for, or undefined when everything is done. */
function nextRequest(site: Site, history: HistoryState): HistoryRequest | undefined {
  if (!history.listed) return site === "neetcode" ? { op: "completed" } : { op: "lc-problems", skip: history.offset };
  const problemId = history.problemIds[history.cursor];
  if (problemId === undefined) return undefined;
  if (site === "neetcode") return { op: "problem", problemId };
  if (history.collected) return { op: "lc-code", slug: problemId, id: history.codes[0]! };
  return { op: "lc-submissions", slug: problemId, offset: history.offset };
}

function nextProblem(history: HistoryState): HistoryState {
  return { ...history, cursor: history.cursor + 1, codes: [], collected: false, offset: 0 };
}

function afterCode(history: HistoryState): HistoryState {
  const codes = history.codes.slice(1);
  return codes.length > 0 ? { ...history, codes } : nextProblem(history);
}

function bulkCount(state: State, site: Site): number {
  return state.queue.filter((i) => i.origin === "bulk" && i.site === site).length;
}

/** Adds past LeetCode submissions that are now in the repo. */
function remember(state: State, itemIds: ReadonlySet<string>): string[] {
  const ids = state.queue.flatMap((i) => (i.remoteId && itemIds.has(i.id) ? [i.remoteId] : []));
  return ids.length > 0 ? [...new Set([...state.leetcodeSaved, ...ids])] : state.leetcodeSaved;
}

/** Items to plan now. A past sync is written in full batches while it runs. */
function readyItems(state: State): QueueItem[] {
  const waiting = new Set(
    SITES.filter((site) => state[HISTORY_KEY[site]].status === "running" && bulkCount(state, site) < BULK_COMMIT_SIZE),
  );
  return state.queue
    .filter((i) => i.origin === "live" || !waiting.has(i.site))
    .map((i) => (i.site === "neetcode" && i.tag === undefined && Object.hasOwn(state.tags, i.problemId) ? { ...i, tag: state.tags[i.problemId]! } : i));
}

function enqueue(queue: QueueItem[], items: QueueItem[]): QueueItem[] {
  const key = (i: QueueItem) => `${i.site}\n${i.problemId}\n${i.code}`;
  const seen = new Set(queue.map(key));
  return [...queue, ...items.filter((i) => !seen.has(key(i)) && seen.add(key(i)))];
}

function fileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function withoutMessage(history: HistoryState): HistoryState {
  const { message: _message, ...rest } = history;
  return rest;
}

function addError(errors: ErrorEntry[], at: number, code: string, message: string): ErrorEntry[] {
  return [{ at, code, message }, ...errors.filter((e) => e.message !== message)].slice(0, 10);
}
