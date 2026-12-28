import table from "./problem-table.json" with { type: "json" };
import { PROBLEM_ID } from "./ids.ts";
import type { Submission } from "./types.ts";

/** LeetCode slug -> NeetCode ID, or null when NeetCode has no page for it. */
const NEETCODE_ID_BY_SLUG = new Map(Object.entries(table as Record<string, string | null>));
const SLUG_BY_NEETCODE_ID = new Map<string, string>();
for (const [slug, id] of NEETCODE_ID_BY_SLUG) if (id) SLUG_BY_NEETCODE_ID.set(id, slug);

export const ALGORITHMS = "Data Structures & Algorithms";

// NeetCode's own mapping from a problem's tag to its topic folder.
const TOPIC_BY_TAG: Record<string, string> = {
  NeetCode150: ALGORITHMS,
  Sorting: ALGORITHMS,
  "Implement Data Structures": ALGORITHMS,
  Graphs: ALGORITHMS,
  "Dynamic Programming": ALGORITHMS,
  "Python For Beginners": "Python For Beginners",
  "Python Coding Interviews": "Python Coding Interviews",
  SQL: "SQL",
  "Python OOP": "Python OOP",
  "Design Patterns": "Design Patterns",
  "Machine Learning": "Machine Learning",
};

export type Placement = { ok: true; topic: string; problemId: string } | { ok: false; reason: string };

export function neetcodeIdForSlug(slug: string): string | undefined {
  return NEETCODE_ID_BY_SLUG.get(slug) ?? undefined;
}

export function place(submission: Pick<Submission, "site" | "problemId" | "tag" | "database">): Placement {
  const { site, problemId, tag, database } = submission;
  if (problemId.length > 150 || !PROBLEM_ID.test(problemId)) {
    return { ok: false, reason: "The problem ID is not a valid folder name." };
  }

  if (site === "neetcode") {
    if (tag !== undefined && Object.hasOwn(TOPIC_BY_TAG, tag)) {
      return { ok: true, topic: TOPIC_BY_TAG[tag]!, problemId };
    }
    if (SLUG_BY_NEETCODE_ID.has(problemId)) return { ok: true, topic: ALGORITHMS, problemId };
    return {
      ok: false,
      reason: `The topic folder for "${problemId}" is not known yet. Open the problem on NeetCode and it is filed by itself.`,
    };
  }

  const known = NEETCODE_ID_BY_SLUG.get(problemId);
  if (known) return { ok: true, topic: ALGORITHMS, problemId: known };
  const other = SLUG_BY_NEETCODE_ID.get(problemId);
  if (other) {
    return {
      ok: false,
      reason: `LeetCode's "${problemId}" has the same name as NeetCode's folder for a different problem ("${other}").`,
    };
  }
  return { ok: true, topic: database ? "SQL" : ALGORITHMS, problemId };
}
