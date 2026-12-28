import type { HistoryReply, HistoryRequest } from "../core/messages.ts";
import { checkLeetCodeEvent, checkNeetCodeEvent } from "../core/messages.ts";
import { Engine } from "./engine.ts";

const ALARM = "continue";
const NEETCODE = "https://neetcode.io";
const LEETCODE = "https://leetcode.com";

// Content scripts must never be able to read the token.
const locked = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });

const engine = new Engine({
  store: {
    get: async (keys) => {
      await locked;
      return chrome.storage.local.get(keys);
    },
    set: async (values) => {
      await locked;
      await chrome.storage.local.set(values);
    },
  },
  askPage,
  setWakeups: async (on) => {
    if (on) await chrome.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
    else await chrome.alarms.clear(ALARM);
  },
});

async function askPage(request: HistoryRequest): Promise<HistoryReply | undefined> {
  const tabs = await chrome.tabs.query({ url: `${NEETCODE}/*` });
  let answer: HistoryReply | undefined;
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    try {
      const reply = (await chrome.tabs.sendMessage(tab.id, { type: "history-request", request }, { frameId: 0 })) as
        | HistoryReply
        | undefined;
      if (!reply) continue;
      answer = reply;
      // Another tab may still be signed in.
      if (reply.ok || reply.reason !== "signed_out") return reply;
    } catch {
      // This tab was open before the extension was installed or reloaded.
    }
  }
  return answer;
}

async function notify(tab: number, id: string): Promise<void> {
  const notice = await engine.notice(id);
  // The tab may have been closed meanwhile.
  await chrome.tabs.sendMessage(tab, { type: "notice", notice }, { frameId: 0 }).catch(() => {});
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void engine.resume();
});
chrome.runtime.onStartup.addListener(() => void engine.resume());
chrome.runtime.onInstalled.addListener(() => void engine.resume());

type Sender = chrome.runtime.MessageSender;

function fromExtensionPage(sender: Sender): boolean {
  return sender.id === chrome.runtime.id && (sender.url ?? "").startsWith(chrome.runtime.getURL(""));
}

/** Saves a page's report. Undefined means it was not a valid one. */
function siteEvent(sender: Sender, event: unknown): Promise<string | undefined> | undefined {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || sender.tab === undefined) return undefined;
  if (sender.origin === NEETCODE) {
    const checked = checkNeetCodeEvent(event);
    return checked && engine.onNeetCodeEvent(checked);
  }
  if (sender.origin === LEETCODE) {
    const checked = checkLeetCodeEvent(event);
    return checked && engine.onLeetCodeEvent(checked);
  }
  return undefined;
}

async function command(message: Record<string, unknown>): Promise<unknown> {
  switch (message.type) {
    case "state":
      return engine.publicState();
    case "save": {
      const problem = await engine.saveSettings(message.settings, message.token);
      if (problem) throw new Error(problem);
      return engine.publicState();
    }
    case "remove-token":
      return engine.removeToken();
    case "test":
      return engine.testConnection();
    case "set-site":
      return engine.setSite(message.site, message.on);
    case "retry":
      return engine.retry();
    case "discard":
      return engine.discardPending();
    case "history-start":
      return engine.startHistory();
    case "history-cancel":
      return engine.cancelHistory();
    case "history-reset":
      return engine.resetHistory();
    default:
      throw new Error("Unknown request.");
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, respond) => {
  if (typeof message !== "object" || message === null) return;
  const data = message as Record<string, unknown>;

  let work: Promise<unknown>;
  if (data.type === "site-event") {
    const saved = siteEvent(sender, data.event);
    if (!saved) return;
    const tab = sender.tab!.id;
    work = saved.then((id) => {
      if (id && tab !== undefined) void notify(tab, id);
    });
  } else {
    // Web pages and content scripts cannot reach settings or commands.
    if (!fromExtensionPage(sender)) return;
    work = command(data);
  }
  work.then(
    (result) => respond({ ok: true, result }),
    (error: unknown) => respond({ ok: false, error: error instanceof Error ? error.message : "Something went wrong." }),
  );
  return true;
});
