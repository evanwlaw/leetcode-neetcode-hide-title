// Runs inside LeetCode's page and reports accepted submissions.
import { LeetCodeWatcher, pathOf } from "../adapters/leetcode.ts";
import { CHANNEL } from "../core/messages.ts";
import { observe } from "./observe.ts";

const watcher = new LeetCodeWatcher();

observe({
  match: (url) => pathOf(url, location.href),
  reads: () => true,
  report(path, request, response) {
    const event = watcher.read(path, request, response);
    if (event) window.postMessage({ channel: CHANNEL, type: "event", event }, location.origin);
  },
});
