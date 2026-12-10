// Turns a JSON word list into SQL for `wrangler d1 execute`, cleaned exactly as PUT /admin/words
// cleans it. Usage: node seed/words-sql.ts <words.json> > seed/words.sql
// The JSON is an array of { "word": string, "kind": "word" | "reserved_name" }.
import { readFileSync } from "node:fs";
import { storedWord } from "../src/text.ts";

const KINDS = new Set(["word", "reserved_name"]);
const path = process.argv[2];
if (!path) {
  console.error("usage: node seed/words-sql.ts <words.json>");
  process.exit(2);
}

const entries: unknown = JSON.parse(readFileSync(path, "utf8"));
if (!Array.isArray(entries)) throw new Error("the file must hold a JSON array");

const seen = new Set<string>();
const lines: string[] = [];
const now = Date.now();
entries.forEach((entry, index) => {
  const { word, kind } = (entry ?? {}) as { word?: unknown; kind?: unknown };
  if (typeof word !== "string" || typeof kind !== "string" || !KINDS.has(kind)) {
    throw new Error(`entry ${index} needs a string word and a kind of word or reserved_name`);
  }
  const cleaned = storedWord(word);
  if (cleaned === null) throw new Error(`entry ${index} is empty or longer than 60 characters after cleaning`);
  const key = `${kind}\u0000${cleaned}`;
  if (seen.has(key)) return;
  seen.add(key);
  const quoted = cleaned.replace(/'/g, "''");
  lines.push(`INSERT OR IGNORE INTO words (word, kind, added_by, added_at) VALUES ('${quoted}', '${kind}', 'seed', ${now});`);
});

process.stdout.write(lines.join("\n") + (lines.length ? "\n" : ""));
console.error(`${lines.length} entries`);
