"use strict";
(() => {
  // src/ui/common.ts
  async function send(type, fields = {}) {
    const reply = await chrome.runtime.sendMessage({ type, ...fields });
    if (!reply?.ok) throw new Error(reply?.error ?? "The extension did not answer. Try again.");
    return reply.result;
  }
  function byId(id) {
    const element = document.getElementById(id);
    if (!element) throw new Error(`Missing #${id}`);
    return element;
  }
  function count(n, noun) {
    return `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
  }
  function when(at) {
    return new Date(at).toLocaleString(void 0, { dateStyle: "medium", timeStyle: "short" });
  }
  function el(tag, text = "", className = "") {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  }
  function watch(draw2) {
    let timer;
    const run = () => void draw2().catch((error) => console.warn("[Submission Sync]", error));
    chrome.storage.local.onChanged.addListener(() => {
      clearTimeout(timer);
      timer = setTimeout(run, 80);
    });
    run();
  }

  // src/ui/popup.ts
  var MAX_COMMITS = 50;
  var SITES = ["neetcode", "leetcode"];
  function drawHistory(site, history, enabled) {
    const running = history.status === "running";
    const resumable = history.status === "cancelled" || history.status === "failed";
    const start = byId(`${site}-start`);
    start.textContent = resumable ? "Resume past submissions" : "Sync past submissions";
    start.hidden = running;
    start.disabled = !enabled;
    byId(`${site}-cancel`).hidden = !running;
    byId(`${site}-reset`).hidden = !resumable;
    const progress = byId(`${site}-progress`);
    progress.hidden = history.status === "idle" || history.total === 0;
    progress.max = Math.max(history.total, 1);
    progress.value = history.cursor;
    const position = `${history.cursor} of ${count(history.total, "problem")}, ${history.found.toLocaleString()} accepted found`;
    byId(`${site}-text`).textContent = history.status === "idle" ? "" : [
      history.status === "done" ? "Finished:" : resumable ? "Stopped at" : "",
      history.total ? position : running ? "Getting your list of solved problems" : "the start",
      history.message ? `· ${history.message}` : ""
    ].filter(Boolean).join(" ");
  }
  async function draw() {
    const state = await send("state");
    const { settings, block } = state;
    const status = byId("status");
    const blocked = block !== null && block.until > Date.now();
    status.textContent = !state.connected ? "Not set up" : blocked ? "Needs attention" : `${settings.owner}/${settings.repo}`;
    status.className = !state.connected ? "tag" : blocked ? "tag bad" : "tag good";
    byId("setup").hidden = state.connected;
    byId("branch").textContent = state.connected ? `Branch: ${settings.branch}` : "";
    byId("mode").textContent = settings.dryRun ? "Dry run: nothing is written to GitHub" : "Writing to GitHub";
    byId("mode").className = settings.dryRun ? "mode" : "mode live";
    byId("last").textContent = state.lastSync ? `${when(state.lastSync.at)} · ${state.lastSync.message}` : "Nothing written yet";
    byId("pending").textContent = `${count(state.pending, "submission")} waiting · ${state.alreadySaved.toLocaleString()} already in the repo`;
    for (const site of SITES) byId(site).checked = settings.sites[site];
    for (const site of SITES) drawHistory(site, state.histories[site], settings.sites[site]);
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
      ...commits.length > MAX_COMMITS ? [el("li", `and ${count(commits.length - MAX_COMMITS, "more commit")}`)] : []
    );
    const problems = [
      ...state.held.map((h) => el("li", `Not filed: ${h.problemId}. ${h.reason}`)),
      ...state.errors.map((e) => el("li", `${when(e.at)}: ${e.message}`))
    ];
    byId("errors-section").hidden = problems.length === 0;
    byId("errors").replaceChildren(...problems);
    byId("discard").hidden = state.pending + state.held.length === 0;
  }
  function on(id, type, fields = {}) {
    byId(id).addEventListener("click", () => {
      void send(type, fields).catch((error) => byId("message").textContent = error.message);
    });
  }
  for (const site of SITES) {
    for (const action of ["start", "cancel", "reset"]) on(`${site}-${action}`, `history-${action}`, { site });
  }
  on("retry", "retry");
  byId("options").addEventListener("click", () => void chrome.runtime.openOptionsPage());
  byId("setup-button").addEventListener("click", () => void chrome.runtime.openOptionsPage());
  for (const site of SITES) {
    byId(site).addEventListener("change", (event) => {
      void send("set-site", { site, on: event.target.checked });
    });
  }
  var discard = byId("discard");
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
    }, 4e3);
  });
  watch(draw);
})();
