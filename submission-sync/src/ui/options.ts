import type { ConnectionReport } from "../core/github.ts";
import { byId, count, type PublicState, send, watch } from "./common.ts";

const input = (id: string) => byId<HTMLInputElement>(id);
const form = byId<HTMLFormElement>("form");
let filled = false;

function show(text: string, kind: "good" | "bad" | "" = ""): void {
  byId("result").textContent = text;
  byId("result").className = kind;
}

async function draw(): Promise<void> {
  const state = await send<PublicState>("state");
  // Fill the form once, so a background change never overwrites typing.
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
  byId("dry-run-note").textContent =
    state.settings.dryRun && files > 0
      ? `Turning this off writes the ${count(files, "previewed file")} to GitHub as soon as you save.`
      : "While this is on, the popup shows the paths and commits, and nothing is written.";
}

async function save(): Promise<void> {
  const settings = {
    owner: input("owner").value,
    repo: input("repo").value,
    branch: input("branch").value,
    dryRun: input("dry-run").checked,
  };
  await send("save", { settings, token: input("token").value });
  input("token").value = "";
}

async function run(action: () => Promise<string>): Promise<void> {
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
    const report = await send<ConnectionReport>("test");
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
