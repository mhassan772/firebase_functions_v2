import { WordEntry } from "../text";

const CACHE_MS = 60_000;
let cache: { at: number; entries: WordEntry[] } | null = null;

/** Drops this isolate's copy; the admin route and tests call it. */
export function resetWordCache(): void {
  cache = null;
}

/**
 * The word list and reserved names, kept per isolate for a minute: every comment and name is
 * checked against it, and the table is small.
 */
export async function readWords(db: D1Database, now: number): Promise<WordEntry[]> {
  if (cache && now - cache.at < CACHE_MS) return cache.entries;
  const { results } = await db.prepare("SELECT word, kind FROM words").all<WordEntry>();
  cache = { at: now, entries: results };
  return results;
}

export interface WordRow {
  word: string;
  kind: "word" | "reserved_name";
  added_by: string;
  added_at: number;
}

export async function listWords(db: D1Database): Promise<WordRow[]> {
  const { results } = await db
    .prepare("SELECT word, kind, added_by, added_at FROM words ORDER BY kind, word")
    .all<WordRow>();
  return results;
}
