import { CHANNEL, checkHistoryRequest, type HistoryReply, type HistoryRequest } from "../core/messages.ts";

// Taken before the site's scripts run, and before this extension wraps it.
const originalFetch = window.fetch;

/** Posts JSON to the page's own site. Returns the parsed answer, or why it failed. */
export async function ask(path: string, body: object, headers: Record<string, string> = {}): Promise<{ json: unknown } | HistoryReply> {
  const response = await originalFetch.call(window, path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  });
  if (response.status === 401 || response.status === 403) return { ok: false, reason: "signed_out" };
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after"));
    return { ok: false, reason: "rate_limited", ...(retryAfter > 0 ? { retryAfter } : {}) };
  }
  if (!response.ok) return { ok: false, reason: "failed" };
  return { json: await response.json() };
}

/** Answers the extension's requests for past submissions. */
export function answerHistory(answer: (request: HistoryRequest) => Promise<HistoryReply>): void {
  window.addEventListener("message", (message) => {
    if (message.source !== window || message.origin !== location.origin) return;
    const { channel, type, id, request } = (message.data ?? {}) as Record<string, unknown>;
    if (channel !== CHANNEL || type !== "history-request" || typeof id !== "string") return;
    const checked = checkHistoryRequest(request);
    if (!checked) return;
    void answer(checked)
      .catch((): HistoryReply => ({ ok: false, reason: "failed" }))
      .then((reply) => window.postMessage({ channel: CHANNEL, type: "history-reply", id, reply }, location.origin));
  });
}
