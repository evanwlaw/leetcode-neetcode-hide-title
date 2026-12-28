import type { PublicHistory, PublicState } from "../background/engine.ts";

export type { PublicHistory, PublicState };

export async function send<T = unknown>(type: string, fields: object = {}): Promise<T> {
  const reply = (await chrome.runtime.sendMessage({ type, ...fields })) as { ok: boolean; result?: T; error?: string } | undefined;
  if (!reply?.ok) throw new Error(reply?.error ?? "The extension did not answer. Try again.");
  return reply.result as T;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing #${id}`);
  return element as T;
}

export function count(n: number, noun: string): string {
  return `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
}

export function when(at: number): string {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Builds an element from plain text only, so page data can never become HTML. */
export function el(tag: string, text = "", className = ""): HTMLElement {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

/** Runs `draw` now and after every change to what the extension remembers. */
export function watch(draw: () => Promise<void>): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => void draw().catch((error: unknown) => console.warn("[Submission Sync]", error));
  chrome.storage.local.onChanged.addListener(() => {
    clearTimeout(timer);
    timer = setTimeout(run, 80);
  });
  run();
}
