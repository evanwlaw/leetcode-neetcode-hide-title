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
  history: HistoryState;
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
  tags: {},
  counts: {},
};

export type PublicState = Omit<State, "token" | "queue" | "tags" | "counts" | "history"> & {
  hasToken: boolean;
  connected: boolean;
  pending: number;
  held: { problemId: string; reason: string }[];
  history: Pick<HistoryState, "status" | "cursor" | "found" | "waitUntil" | "message"> & { total: number };
};

export interface EngineOptions {
  store: Store;
  /** Asks an open, signed-in NeetCode tab. Undefined means no tab answered. */
  askPage(request: HistoryRequest): Promise<HistoryReply | undefined>;
  /** Wakes the worker about once a minute while there is unfinished work. */
  setWakeups(on: boolean): Promise<void>;
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const UNTIL_RETRY = Number.MAX_SAFE_INTEGER;
const MAX_CONFLICTS = 5;
const STEP_DELAY = 1_500;
const STEP_ATTEMPTS = 4;
/** Longest wait to sit through; anything longer is left to the wake-up alarm. */
const LONGEST_SLEEP = 20_000;

const HISTORY_FAILURES: Record<HistoryFailure | "no_tab", string> = {
  no_tab: "Open neetcode.io in a tab, sign in, then press Resume.",
  signed_out: "NeetCode did not accept the request. Reload your signed-in neetcode.io tab, then press Resume.",
  rate_limited: "NeetCode asked to slow down. Waiting before the next request.",
  failed: "NeetCode did not answer as expected. Trying again shortly.",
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
  #walk: Promise<void> | undefined;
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
    const { token, queue, tags: _tags, counts: _counts, history, ...rest } = await this.#read();
    return {
      ...rest,
      hasToken: token !== "",
      connected: token !== "" && rest.settings.owner !== "" && rest.settings.repo !== "",
      pending: queue.filter((i) => !i.held).length,
      held: queue.filter((i) => i.held).map((i) => ({ problemId: i.problemId, reason: i.held! })),
      history: {
        status: history.status,
        cursor: history.cursor,
        total: history.problemIds.length,
        found: history.found,
        waitUntil: history.waitUntil,
        ...(history.message ? { message: history.message } : {}),
      },
    };
  }

  // ---- Commands ----------------------------------------------------------

  /** Continues whatever a stopped worker left behind. */
  async resume(): Promise<void> {
    void this.#startWalk();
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
      ...(sameTarget(settings, state.settings) ? {} : { preview: null }),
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
    if (site === "neetcode" && !on) await this.cancelHistory();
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
    await this.#options.setWakeups(waiting || blockedPreview || state.history.status === "running");
  }

  // ---- Past submissions ----------------------------------------------------

  async startHistory(): Promise<void> {
    await this.#update(({ history, settings }) => {
      if (history.status === "running" || !settings.sites.neetcode) return undefined;
      const continuing = history.status === "cancelled" || history.status === "failed";
      const { message: _message, ...kept } = continuing ? history : EMPTY_HISTORY;
      return { history: { ...kept, status: "running", attempts: 0, skipped: 0, waitUntil: 0 } };
    });
    void this.#startWalk();
  }

  async cancelHistory(): Promise<void> {
    await this.#update(({ history }) =>
      history.status === "running" ? { history: { ...withoutMessage(history), status: "cancelled" } } : undefined,
    );
    void this.sync();
  }

  /** Forgets the saved position, so the next start covers everything again. */
  async resetHistory(): Promise<void> {
    await this.#update(({ history }) => (history.status === "running" ? undefined : { history: EMPTY_HISTORY }));
  }

  #startWalk(): Promise<void> {
    this.#walk ??= this.#walkHistory().finally(() => {
      this.#walk = undefined;
      return this.sync();
    });
    return this.#walk;
  }

  /** Waits for current background work. Used by tests. */
  async settled(): Promise<void> {
    while (this.#walk || this.#sync) await (this.#walk ?? this.#sync);
  }

  async #walkHistory(): Promise<void> {
    for (;;) {
      const { history } = await this.#read();
      if (history.status !== "running") return;
      await this.#options.setWakeups(true);
      const wait = history.waitUntil - this.#now();
      if (wait > LONGEST_SLEEP) return;
      if (wait > 0) {
        await this.#sleep(wait);
        continue;
      }
      if (history.listed && history.cursor >= history.problemIds.length) {
        await this.#update(({ history: h }) =>
          h.status === "running" ? { history: { ...withoutMessage(h), status: "done" } } : undefined,
        );
        return;
      }
      const request: HistoryRequest = history.listed
        ? { op: "problem", problemId: history.problemIds[history.cursor]! }
        : { op: "completed" };
      const reply = await this.#options.askPage(request);
      await this.#recordStep(request, reply);
      if (reply?.ok && reply.op === "problem") void this.sync();
    }
  }

  #recordStep(request: HistoryRequest, reply: HistoryReply | undefined): Promise<State> {
    return this.#update((state) => {
      const { history } = state;
      // The position was reset while this request was under way.
      const expected = history.listed ? history.problemIds[history.cursor] : undefined;
      if (history.status === "idle" || expected !== (request.op === "problem" ? request.problemId : undefined)) return undefined;
      if (history.status !== "running" && !reply?.ok) return undefined;
      const now = this.#now();
      const pause = now + STEP_DELAY + Math.random() * 500;
      const base = withoutMessage(history);

      if (reply?.ok && reply.op === "completed") {
        const problemIds = [...new Set(reply.slugs.map((slug) => neetcodeIdForSlug(slug) ?? slug))].sort();
        return { history: { ...base, listed: true, problemIds, attempts: 0, waitUntil: pause } };
      }
      if (reply?.ok) {
        const { problemId, tag, submissions } = reply.problem;
        const items = submissions.map((s) => this.#item("neetcode", "bulk", { problemId, ...(tag ? { tag } : {}), ...s }));
        return {
          queue: enqueue(state.queue, items),
          ...(tag ? { tags: { ...state.tags, [problemId]: tag } } : {}),
          history: {
            ...base,
            cursor: history.cursor + 1,
            found: history.found + items.length,
            attempts: 0,
            skipped: 0,
            waitUntil: pause,
          },
        };
      }

      const reason = reply ? reply.reason : "no_tab";
      const message = HISTORY_FAILURES[reason];
      if (reason === "no_tab" || reason === "signed_out") return { history: { ...base, status: "failed", message } };

      const attempts = history.attempts + 1;
      if (reason === "failed" && attempts >= STEP_ATTEMPTS) {
        if (request.op === "completed" || history.skipped >= 2) {
          const stopped = "NeetCode keeps answering in a way this extension does not understand. Your position is saved.";
          return {
            history: { ...base, status: "failed", message: stopped },
            errors: addError(state.errors, now, "neetcode_failed", stopped),
          };
        }
        const skipped = `Skipped "${request.problemId}": NeetCode did not return its submissions.`;
        return {
          history: { ...base, cursor: history.cursor + 1, attempts: 0, skipped: history.skipped + 1, waitUntil: pause },
          errors: addError(state.errors, now, "neetcode_skipped", skipped),
        };
      }
      const backoff = Math.min(5_000 * 2 ** (attempts - 1), 600_000);
      const asked = reply && !reply.ok && reply.retryAfter ? reply.retryAfter * 1000 : 0;
      return { history: { ...base, attempts, message, waitUntil: now + Math.max(backoff, asked) } };
    });
  }
}

/** Items to plan now. A past sync is written in full batches while it runs. */
function readyItems(state: State): QueueItem[] {
  const bulk = state.queue.filter((i) => i.origin === "bulk");
  const wait = state.history.status === "running" && bulk.length < BULK_COMMIT_SIZE;
  return state.queue
    .filter((i) => i.origin === "live" || !wait)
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
