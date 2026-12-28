// Rebuilds src/core/problem-table.json from NeetCode's public site bundle.
// The table pairs each LeetCode slug with NeetCode's own problem ID.
import { writeFile } from "node:fs/promises";

const get = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.text();
};

const html = await get("https://neetcode.io/");
const bundle = html.match(/src="(main\.[0-9a-f]+\.js)"/)?.[1];
if (!bundle) throw new Error("Could not find NeetCode's main bundle.");
const source = await get(`https://neetcode.io/${bundle}`);

const pairs = {};
const row = /\{problem:"(?:[^"\\]|\\.)*"((?:[^{}]|\{[^{}]*\})*)\}/g;
for (const [, body] of source.matchAll(row)) {
  const slug = body.match(/\blink:"([a-z0-9-]+)\/?"/)?.[1];
  if (!slug) continue;
  pairs[slug] = body.match(/\bncLink:"([a-z0-9-]+)\/?"/)?.[1] ?? null;
}

const count = Object.keys(pairs).length;
if (count < 1000) throw new Error(`Only ${count} problems found; NeetCode's format may have changed.`);
const ids = Object.values(pairs).filter(Boolean);
if (new Set(ids).size !== ids.length) throw new Error("Two LeetCode slugs share a NeetCode ID.");

const sorted = Object.fromEntries(Object.entries(pairs).sort(([a], [b]) => (a < b ? -1 : 1)));
await writeFile(new URL("../src/core/problem-table.json", import.meta.url), JSON.stringify(sorted, null, 1) + "\n");
console.log(`Wrote ${count} problems, ${ids.length} of them on NeetCode.`);
