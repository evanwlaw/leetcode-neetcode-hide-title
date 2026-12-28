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
  function watch(draw2) {
    let timer;
    const run2 = () => void draw2().catch((error) => console.warn("[Submission Sync]", error));
    chrome.storage.local.onChanged.addListener(() => {
      clearTimeout(timer);
      timer = setTimeout(run2, 80);
    });
    run2();
  }

  // src/ui/options.ts
  var input = (id) => byId(id);
  var form = byId("form");
  var filled = false;
  function show(text, kind = "") {
    byId("result").textContent = text;
    byId("result").className = kind;
  }
  async function draw() {
    const state = await send("state");
    if (!filled) {
      filled = true;
      input("owner").value = state.settings.owner;
      input("repo").value = state.settings.repo;
      input("branch").value = state.settings.branch;
      input("dry-run").checked = state.settings.dryRun;
    }
    input("token").placeholder = state.hasToken ? "Saved. Paste a new one to replace it." : "github_pat_…";
    byId("remove-token").hidden = !state.hasToken;
    byId("expiry").textContent = state.tokenExpiresAt ? `This token expires ${state.tokenExpiresAt}.` : "";
    const files = state.preview?.commits.reduce((n, c) => n + c.paths.length, 0) ?? 0;
    byId("dry-run-note").textContent = state.settings.dryRun && files > 0 ? `Turning this off writes the ${count(files, "previewed file")} to GitHub as soon as you save.` : "While this is on, the popup shows the paths and commits, and nothing is written.";
  }
  async function save() {
    const settings = {
      owner: input("owner").value,
      repo: input("repo").value,
      branch: input("branch").value,
      dryRun: input("dry-run").checked
    };
    await send("save", { settings, token: input("token").value });
    input("token").value = "";
  }
  async function run(action) {
    const buttons = [...document.querySelectorAll("button")];
    for (const button of buttons) button.disabled = true;
    show("Working…");
    try {
      show(await action(), "good");
    } catch (error) {
      show(error instanceof Error ? error.message : "Something went wrong.", "bad");
    } finally {
      for (const button of buttons) button.disabled = false;
    }
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void run(async () => {
      await save();
      return "Saved.";
    });
  });
  byId("test").addEventListener("click", () => {
    void run(async () => {
      const report = await send("test");
      const warning = report.private ? "" : " Note: this repo is public.";
      return `Connected. The token can read and write, and the branch has ${count(report.files, "file")}.${warning}`;
    });
  });
  byId("remove-token").addEventListener("click", () => {
    void run(async () => {
      await send("remove-token");
      return "Token removed from this browser. Delete it on GitHub too if you no longer need it.";
    });
  });
  watch(draw);
})();
