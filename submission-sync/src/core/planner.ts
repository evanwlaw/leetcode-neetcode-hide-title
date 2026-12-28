import { extensionFor } from "./languages.ts";
import { place } from "./mapping.ts";
import type { QueueItem } from "./types.ts";

export const BULK_COMMIT_SIZE = 25;

/** Path -> git blob SHA for every file on the branch. */
export type Snapshot = ReadonlyMap<string, string>;

export interface PlannedFile {
  itemId: string;
  path: string;
  problemId: string;
  number: number;
  content: string;
}

export interface PlannedCommit {
  message: string;
  files: PlannedFile[];
}

export interface Plan {
  commits: PlannedCommit[];
  /** Items whose exact code is already in the problem's folder. */
  duplicates: { itemId: string; path: string }[];
  held: { itemId: string; reason: string }[];
}

/** The SHA-1 git gives a file with this content. */
export async function gitBlobSha(content: string): Promise<string> {
  const body = new TextEncoder().encode(content);
  const header = new TextEncoder().encode(`blob ${body.length}\0`);
  const bytes = new Uint8Array(header.length + body.length);
  bytes.set(header);
  bytes.set(body, header.length);
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

interface Folder {
  numbers: Set<number>;
  pathBySha: Map<string, string>;
}

const FILE = /^(.+)\/submission-(\d+)\.[^/.]+$/;

function readFolders(snapshot: Snapshot): Map<string, Folder> {
  const folders = new Map<string, Folder>();
  for (const [path, sha] of snapshot) {
    const match = FILE.exec(path);
    if (!match) continue;
    const folder = folderAt(folders, match[1]!);
    folder.numbers.add(Number(match[2]));
    folder.pathBySha.set(sha, path);
  }
  return folders;
}

function folderAt(folders: Map<string, Folder>, path: string): Folder {
  let folder = folders.get(path);
  if (!folder) folders.set(path, (folder = { numbers: new Set(), pathBySha: new Map() }));
  return folder;
}

/**
 * Decides the path and commit for each item. Every path is new: an existing
 * number is never reused, whatever its extension.
 */
export async function planCommits(items: readonly QueueItem[], snapshot: Snapshot): Promise<Plan> {
  const folders = readFolders(snapshot);
  const plan: Plan = { commits: [], duplicates: [], held: [] };
  const live: PlannedFile[] = [];
  const bulk: PlannedFile[] = [];

  // Live submissions first, so a long past sync never delays them.
  const ordered = [...items.filter((i) => i.origin === "live"), ...items.filter((i) => i.origin === "bulk")];
  for (const item of ordered) {
    const placement = place(item);
    if (!placement.ok) {
      plan.held.push({ itemId: item.id, reason: placement.reason });
      continue;
    }
    const directory = `${placement.topic}/${placement.problemId}`;
    const folder = folderAt(folders, directory);
    const sha = await gitBlobSha(item.code);
    const existing = folder.pathBySha.get(sha);
    if (existing) {
      plan.duplicates.push({ itemId: item.id, path: existing });
      continue;
    }

    const free = item.index !== undefined && !folder.numbers.has(item.index);
    const number = free ? item.index! : Math.max(-1, ...folder.numbers) + 1;
    const path = `${directory}/submission-${number}.${extensionFor(item.language)}`;
    folder.numbers.add(number);
    folder.pathBySha.set(sha, path);
    (item.origin === "live" ? live : bulk).push({
      itemId: item.id,
      path,
      problemId: placement.problemId,
      number,
      content: item.code,
    });
  }

  for (const file of live) plan.commits.push({ message: addLine(file), files: [file] });
  const siteOf = new Map(items.map((i) => [i.id, i.site]));
  for (const site of ["neetcode", "leetcode"] as const) {
    const files = bulk.filter((f) => siteOf.get(f.itemId) === site);
    for (let i = 0; i < files.length; i += BULK_COMMIT_SIZE) {
      const batch = files.slice(i, i + BULK_COMMIT_SIZE);
      const message =
        batch.length === 1
          ? addLine(batch[0]!)
          : `Add: ${batch.length} submissions - ${site} bulk sync\n\n${batch.map(addLine).join("\n")}`;
      plan.commits.push({ message, files: batch });
    }
  }
  return plan;
}

function addLine(file: PlannedFile): string {
  return `Add: ${file.problemId} - submission-${file.number}`;
}
