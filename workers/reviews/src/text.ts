// Text rules for comments and names. No imports, so seed/words-sql.ts can load it with plain Node.

const TASHKEEL = /[ؐ-ًؚ-ٰٟۖ-ۜ۟-۪ۨ-ۭ]/g;
const TATWEEL = /ـ/g;
/** Zero-width and direction marks, soft hyphen, the Arabic letter mark and the BOM. */
const INVISIBLE = /[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;
const ALEF_FORMS = /[آأإٱٲٳ]/g;
const YA_FORMS = /[ىیے]/g;
const TA_MARBUTA = /ة/g;
/** A letter repeated three or more times. Digits are left alone, so phone numbers keep their length. */
const REPEATED_LETTER = /(\p{L})\1{2,}/gu;

/**
 * The checked copy of a text: tashkeel, tatweel and invisible characters removed; alef, ya and ta
 * marbuta forms unified; Arabic-Indic digits made ASCII; runs of three or more of one letter cut to two; Latin
 * lower-cased. The stored text is never this copy.
 */
export function cleanText(text: string, collapseRepeats = true): string {
  const unified = text
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replace(TASHKEEL, "")
    .replace(TATWEEL, "")
    .replace(ALEF_FORMS, "ا")
    .replace(YA_FORMS, "ي")
    .replace(TA_MARBUTA, "ه")
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .toLowerCase();
  return collapseRepeats ? unified.replace(REPEATED_LETTER, "$1$1") : unified;
}

/** The cleaned text as words of letters and digits, one space apart. */
export function cleanWords(text: string): string {
  return cleanText(text)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const TLDS = [
  "com", "net", "org", "info", "biz", "io", "co", "me", "ly", "gl", "app", "dev", "link", "site", "online",
  "store", "shop", "xyz", "top", "club", "live", "tv", "fm", "ai", "gg", "cc", "ws", "to", "tk", "ml", "ga",
  "cf", "gq", "ru", "uk", "us", "ca", "de", "fr", "eg", "sa", "ae", "kw", "qa", "bh", "om", "jo", "lb", "ma",
  "dz", "tn", "iq", "sy", "ps", "ye", "sd", "tr", "pk", "in", "id", "my", "edu", "gov", "page", "blog",
];
const LINK_PATTERNS = [
  /\b[a-z][a-z0-9+.-]*:\/\//i,
  /\bwww\./i,
  new RegExp(`\\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9-]+)*\\.(?:${TLDS.join("|")})\\b`, "i"),
];
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;

/** Whether the cleaned copy of [text] holds a link. */
export function hasLink(text: string): boolean {
  // Repeats are kept here: collapsing them would turn `www.` into `w.`.
  // An email's domain is a contact, refused as such by hasContact, not a link.
  const cleaned = cleanText(text, false).replace(new RegExp(EMAIL.source, "gi"), " ");
  return LINK_PATTERNS.some((pattern) => pattern.test(cleaned));
}

/** Whether [text] holds an email, or 8 or more digits once spaces, dashes, dots and brackets go. */
export function hasContact(text: string): boolean {
  const cleaned = cleanText(text, false);
  if (EMAIL.test(cleaned)) return true;
  return /\d{8,}/.test(cleaned.replace(/[\s\-.()[\]{}_‐-―]+/g, ""));
}

export interface WordEntry {
  word: string;
  kind: "word" | "reserved_name";
}

/** Whether a word-list entry (kind `word`) is a whole word or phrase of the cleaned text. */
export function hitsWordList(text: string, entries: readonly WordEntry[]): boolean {
  const padded = ` ${cleanWords(text)} `;
  return entries.some((entry) => entry.kind === "word" && entry.word !== "" && padded.includes(` ${entry.word} `));
}

/** Whether the cleaned name, spaces removed, contains a cleaned reserved name. */
export function hitsReservedName(name: string, entries: readonly WordEntry[]): boolean {
  const compact = cleanWords(name).replace(/ /g, "");
  return entries.some(
    (entry) => entry.kind === "reserved_name" && entry.word !== "" && compact.includes(entry.word.replace(/ /g, ""))
  );
}

/** Length in Unicode code points, the unit of the comment and name limits. */
export function codePoints(text: string): number {
  return [...text].length;
}

export const MAX_WORD_CHARS = 60;

/** The stored form of a word-list entry, or null when it is empty or too long after cleaning. */
export function storedWord(word: string): string | null {
  const cleaned = cleanWords(word);
  return cleaned === "" || codePoints(cleaned) > MAX_WORD_CHARS ? null : cleaned;
}
