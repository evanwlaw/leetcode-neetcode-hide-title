import { byId, count, el, type PublicState, send, watch, when } from "./common.ts";

const MAX_COMMITS = 50;
const SITES = ["neetcode", "leetcode"] as const;

async function draw(): Promise<void> {
  const state = await send<PublicState>("state");
  const { settings, history, block } = state;

  const status = byId("status");
  const blocked = block !== null && block.until > Date.now();
  status.textContent = !state.connected
    ? "Not set up"
    : blocked
      ? "Needs attention"
      : `${settings.owner}/${settings.repo}`;
  status.className = !state.connected ? "tag" : blocked ? "tag bad" : "tag good";
  byId("setup").hidden = state.connected;
  byId("branch").textContent = state.connected ? `Branch: ${settings.branch}` : "";

  byId("mode").textContent = settings.dryRun ? "Dry run: nothing is written to GitHub" : "Writing to GitHub";
  byId("mode").className = settings.dryRun ? "mode" : "mode live";
  byId("last").textContent = state.lastSync ? `${when(state.lastSync.at)} · ${state.lastSync.message}` : "Nothing written yet";
  byId("pending").textContent = `${count(state.pending, "submission")} waiting · ${state.alreadySaved.toLocaleString()} already in the repo`;

  for (const site of SITES) byId<HTMLInputElement>(site).checked = settings.sites[site];

  const running = history.status === "running";
  const resumable = history.status === "cancelled" || history.status === "failed";
  const start = byId<HTMLButtonElement>("history-start");
  start.textContent = resumable ? "Resume past submissions" : "Sync past submissions";
  start.hidden = running;
  start.disabled = !settings.sites.neetcode;
  byId("history-cancel").hidden = !running;
  byId("history-reset").hidden = !resumable;
  const progress = byId<HTMLProgressElement>("history-progress");
  progress.hidden = history.status === "idle" || history.total === 0;
  progress.max = Math.max(history.total, 1);
  progress.value = history.cursor;
  const position = `${history.cursor} of ${count(history.total, "problem")}, ${history.found.toLocaleString()} accepted found`;
  byId("history-text").textContent =
    history.status === "idle"
      ? ""
      : [
          history.status === "done" ? "Finished:" : resumable ? "Stopped at" : "",
          history.total ? position : running ? "Getting your list of completed problems" : "the start",
          history.message ? `· ${history.message}` : "",
        ]
          .filter(Boolean)
          .join(" ");

  const preview = byId("preview");
  const commits = state.preview?.commits ?? [];
  byId("preview-section").hidden = !settings.dryRun || commits.length === 0;
  const files = commits.reduce((n, c) => n + c.paths.length, 0);
  byId("preview-title").textContent = `Would make ${count(commits.length, "commit")} with ${count(files, "file")}`;
  preview.replaceChildren(
    ...commits.slice(0, MAX_COMMITS).map((commit) => {
      const item = el("li");
      item.append(el("strong", commit.message.split("\n")[0]));
      for (const path of commit.paths) item.append(el("code", path));
      return item;
    }),
    ...(commits.length > MAX_COMMITS ? [el("li", `and ${count(commits.length - MAX_COMMITS, "more commit")}`)] : []),
  );

  const problems = [
    ...state.held.map((h) => el("li", `Not filed: ${h.problemId}. ${h.reason}`)),
    ...state.errors.map((e) => el("li", `${when(e.at)}: ${e.message}`)),
  ];
  byId("errors-section").hidden = problems.length === 0;
  byId("errors").replaceChildren(...problems);
  byId("discard").hidden = state.pending + state.held.length === 0;
}

function on(id: string, type: string, fields: object = {}): void {
  byId(id).addEventListener("click", () => {
    void send(type, fields).catch((error: Error) => (byId("message").textContent = error.message));
  });
}

on("history-start", "history-start");
on("history-cancel", "history-cancel");
on("history-reset", "history-reset");
on("retry", "retry");
byId("options").addEventListener("click", () => void chrome.runtime.openOptionsPage());
byId("setup-button").addEventListener("click", () => void chrome.runtime.openOptionsPage());
for (const site of SITES) {
  byId<HTMLInputElement>(site).addEventListener("change", (event) => {
    void send("set-site", { site, on: (event.target as HTMLInputElement).checked });
  });
}

// Discarding needs a second press, since a popup cannot safely open a dialog.
const discard = byId<HTMLButtonElement>("discard");
discard.addEventListener("click", () => {
  if (discard.dataset.armed) {
    delete discard.dataset.armed;
    discard.textContent = "Clear waiting";
    void send("discard");
    return;
  }
  discard.dataset.armed = "yes";
  discard.textContent = "Press again to clear";
  setTimeout(() => {
    delete discard.dataset.armed;
    discard.textContent = "Clear waiting";
  }, 4_000);
});

watch(draw);
