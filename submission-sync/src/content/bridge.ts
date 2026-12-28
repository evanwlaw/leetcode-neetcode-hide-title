// Passes checked messages between a site's page and the extension. It holds
// no settings and has no access to the GitHub token.
import {
  CHANNEL,
  checkHistoryReply,
  checkHistoryRequest,
  checkLeetCodeEvent,
  checkNeetCodeEvent,
  type HistoryReply,
} from "../core/messages.ts";
import type { Notice } from "../core/types.ts";
import { showNotice } from "./notice.ts";

const RETRY_DELAYS = [0, 500, 2_000, 5_000];
const checkEvent = location.origin === "https://leetcode.com" ? checkLeetCodeEvent : checkNeetCodeEvent;
const waiting = new Map<string, (reply: unknown) => void>();

async function deliver(event: unknown): Promise<void> {
  for (const delay of RETRY_DELAYS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      const reply: unknown = await chrome.runtime.sendMessage({ type: "site-event", event });
      if ((reply as { ok?: unknown } | undefined)?.ok) return;
    } catch {
      // The service worker was restarting, or the extension was reloaded.
    }
  }
  console.warn("[Submission Sync] A submission could not be handed to the extension. Reload this tab.");
}

// One at a time, so submissions keep their order.
let deliveries: Promise<void> = Promise.resolve();

window.addEventListener("message", (message) => {
  if (message.source !== window || message.origin !== location.origin) return;
  const data = message.data as Record<string, unknown> | null;
  if (typeof data !== "object" || data === null || data.channel !== CHANNEL) return;
  if (data.type === "event") {
    const event = checkEvent(data.event);
    if (event) deliveries = deliveries.then(() => deliver(event));
  } else if (data.type === "history-reply" && typeof data.id === "string") {
    waiting.get(data.id)?.(data.reply);
  }
});

chrome.runtime.onMessage.addListener((message: unknown, sender, respond: (reply: HistoryReply) => void) => {
  if (sender.id !== chrome.runtime.id) return;
  const type = (message as { type?: unknown } | null)?.type;
  if (type === "notice") {
    showNotice((message as { notice: Notice }).notice);
    return;
  }
  if (type !== "history-request") return;
  const request = checkHistoryRequest((message as { request?: unknown }).request);
  if (!request) return;
  const id = crypto.randomUUID();
  const finish = (reply: unknown) => {
    clearTimeout(timer);
    waiting.delete(id);
    respond(checkHistoryReply(request, reply));
  };
  const timer = setTimeout(finish, 28_000, undefined);
  waiting.set(id, finish);
  window.postMessage({ channel: CHANNEL, type: "history-request", id, request }, location.origin);
  return true;
});
