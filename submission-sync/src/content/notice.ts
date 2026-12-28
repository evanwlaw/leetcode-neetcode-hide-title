import type { Notice } from "../core/types.ts";

const SHOWN_FOR = 6_000;

const STYLE = `
  :host { all: initial; }
  div {
    position: fixed; right: 20px; bottom: 20px; z-index: 2147483647; box-sizing: border-box; max-width: 320px;
    padding: 12px 14px; border: 1px solid #3a4046; border-left: 4px solid #58c79f; border-radius: 6px;
    background: #1f2327; color: #e6e8ea; font: 14px/1.4 system-ui, sans-serif; overflow-wrap: anywhere;
    box-shadow: 0 4px 16px rgb(0 0 0 / 35%); pointer-events: none;
  }
  div.problem { border-left-color: #ff9a8f; }
`;

let host: HTMLElement | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Shows one short message in the corner of the page. A new one replaces it. */
export function showNotice({ text, problem }: Notice): void {
  host?.remove();
  clearTimeout(timer);
  host = document.createElement("submission-sync-notice");
  const root = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = STYLE;
  const box = document.createElement("div");
  box.setAttribute("role", "status");
  if (problem) box.className = "problem";
  box.textContent = text;
  root.append(style, box);
  document.documentElement.append(host);
  timer = setTimeout(() => host?.remove(), SHOWN_FOR);
}
