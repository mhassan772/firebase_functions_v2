// Text rules for comments and names. No imports, so seed/words-sql.ts can load it with plain Node.
// Link and contact refusals are hard blocks, so each rule is drawn to miss ordinary review text.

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
export function cleanText(text: string, collapseRepeats = true, lowerCase = true): string {
  const unified = text
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replace(TASHKEEL, "")
    .replace(TATWEEL, "")
    .replace(ALEF_FORMS, "ا")
    .replace(YA_FORMS, "ي")
    .replace(TA_MARBUTA, "ه")
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
  const cased = lowerCase ? unified.toLowerCase() : unified;
  return collapseRepeats ? cased.replace(REPEATED_LETTER, "$1$1") : cased;
}

/** The cleaned text as words of letters and digits, one space apart. */
export function cleanWords(text: string): string {
  return cleanText(text)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Suffixes that make `label.suffix` a link wherever they appear. */
const GENERIC_SUFFIXES = new Set([
  "com", "net", "org", "me", "io", "co", "info", "link", "ly", "app", "tv", "xyz", "site", "online", "store",
  "shop", "live", "cc", "gg", "biz", "dev", "page", "blog", "club", "top", "edu", "gov", "fm", "ai", "ws",
]);
/** Two-letter country suffixes: a link only with a scheme, `www.`, a path, or a label of 3+ letters. */
const COUNTRY_SUFFIXES = new Set([
  "be", "gl", "to", "tk", "ml", "ga", "cf", "gq", "ru", "uk", "us", "ca", "de", "fr", "eg", "sa", "ae", "kw",
  "qa", "bh", "om", "jo", "lb", "ma", "dz", "tn", "iq", "sy", "ps", "ye", "sd", "tr", "pk", "in", "id", "my",
]);
/** Arabic-script spellings of suffixes, after a dot: `موقع.كوم`. */
const ARABIC_SUFFIXES = new Set(["كوم", "نت", "اورج"]);
const SCHEME = /(?:^|[^\p{L}\p{N}])[a-z][a-z0-9+.-]*:\/\//u;
const WWW = /(?:^|[^\p{L}\p{N}])www\./u;
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;

/**
 * The cleaned copy with written-out and look-alike dots turned into `.`, and letters typed one
 * by one joined: `example [dot] com`, `t . me`, `w w w . x . c o m`. Case is kept, so a capital
 * after a dot can mark the start of a sentence.
 */
function withDots(text: string): string {
  return (
    cleanText(text, false, false)
      .replace(/[\u3002\uFF61\uFF0E]/g, ".")
      // Runs of one-character tokens (letters, digits, dots) are joined: `w w w . x` -> `www.x`.
      .replace(/(?:^|(?<=\s))[a-z0-9](?:\s+[a-z0-9.](?=\s))*\s+[a-z0-9](?=\s|$)/gi, (run) => run.replace(/\s+/g, ""))
      .replace(/[([{]\s*(?:\.|dot)\s*[)\]}]/gi, ".")
      .replace(/(?<=[a-z0-9])\s+(?:dot|نقطه|دوت)\s+(?=[a-z0-9])/gi, ".")
      .replace(/(?<=[\p{L}\p{N}])\s+\.\s+(?=[\p{L}\p{N}])/gu, ".")
  );
}

/** Whether one whitespace-free token reads as a domain or a URL. */
function tokenIsLink(token: string): boolean {
  const lower = token.toLowerCase();
  const hasPath = /\.[\p{L}\p{N}-]+\/\S/u.test(lower);
  const apostrophe = /['’]/.test(lower);
  for (const match of lower.matchAll(/(?<=([\p{L}\p{N}_-]+))\.([\p{L}]+)(?=$|[./?#:'’),!؟،])/gu)) {
    const [, label, suffix] = match;
    if (GENERIC_SUFFIXES.has(suffix) || ARABIC_SUFFIXES.has(suffix)) return true;
    if (!COUNTRY_SUFFIXES.has(suffix)) continue;
    if (hasPath) return true;
    // A capital right after the dot starts a sentence (`book.In`), unless the label is in capitals too.
    const original = token.slice(match.index! + 1, match.index! + 2);
    const startsSentence = original !== original.toLowerCase() && label !== label.toUpperCase();
    const letters = (label.match(/\p{L}/gu) ?? []).length;
    if (letters >= 3 && !apostrophe && !startsSentence) return true;
  }
  return false;
}

/** Whether the cleaned copy of [text] holds a link. */
export function hasLink(text: string): boolean {
  // An email's domain is a contact, refused as such by hasContact, not a link.
  const dotted = withDots(text).replace(new RegExp(EMAIL.source, "gi"), " ");
  const lower = dotted.toLowerCase();
  if (SCHEME.test(lower) || WWW.test(lower)) return true;
  return dotted.split(/\s+/).some((token) => token.includes(".") && tokenIsLink(token));
}

/** Characters that may stand between the digits of a phone number. */
const DIGIT_SEPARATORS = "\\s\\-.()\\[\\]{}_/,،‐-―";
/** A run of digits with separators between them; a Latin `o` touching digits counts as 0. */
const DIGIT_RUN = new RegExp(`\\d(?:[${DIGIT_SEPARATORS}]*\\d|o+(?=\\d))*`, "g");
const ISBN_BEFORE = /(?:isbn|ردمك)[\s:#-]*(?:1[03])?[\s:#-]*$/;

function isYear(digits: string): boolean {
  const value = Number(digits);
  return digits.length === 4 && ((value >= 1300 && value <= 1500) || (value >= 1900 && value <= 2100));
}

/**
 * Whether [text] holds an email, or a run of 8 or more digits once separators go. Two years
 * together (`1445-1446`) and an ISBN of 10 or 13 digits after `isbn` or `ردمك` are allowed.
 */
export function hasContact(text: string): boolean {
  const cleaned = cleanText(text, false);
  if (EMAIL.test(cleaned)) return true;
  for (const match of cleaned.matchAll(DIGIT_RUN)) {
    const digits = match[0].replace(/o/g, "0").replace(/\D/g, "");
    if (digits.length < 8) continue;
    const groups = match[0].split(new RegExp(`[${DIGIT_SEPARATORS}]+`));
    if (groups.length === 2 && groups.every(isYear)) continue;
    if ((digits.length === 10 || digits.length === 13) && ISBN_BEFORE.test(cleaned.slice(0, match.index))) continue;
    return true;
  }
  return false;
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

/** Persian and Urdu letter forms, and Cyrillic and Greek look-alikes of Latin letters. */
const LOOKALIKES: Record<string, string> = {
  "ک": "ك", "ں": "ن", "ۆ": "و", "ۇ": "و", "ڤ": "ف", "گ": "ك", "پ": "ب", "چ": "ج", "ھ": "ه", "ہ": "ه",
  "а": "a", "в": "b", "е": "e", "ё": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c",
  "т": "t", "у": "y", "х": "x", "і": "i", "ї": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ӏ": "l", "ԛ": "q",
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t",
  "υ": "u", "χ": "x", "μ": "m",
};
const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t" };

/**
 * A stricter fold for reserved names only, applied to both sides: look-alike letters folded, leet
 * digits inside Latin words read as letters, everything but letters removed, and every repeated
 * letter cut to one. `م ن ط و ق`, `mant00q` and `admіn` (Cyrillic і) all match.
 */
export function foldName(text: string): string {
  return cleanText(text, false)
    .replace(/./gsu, (char) => LOOKALIKES[char] ?? char)
    .replace(/(?<=[a-z])[013457]+|[013457]+(?=[a-z])/g, (digits) => digits.replace(/./g, (digit) => LEET[digit]))
    .replace(/[^\p{L}]+/gu, "")
    .replace(/(\p{L})\1+/gu, "$1");
}

/** Whether the folded name contains a folded reserved name. Holds the name; never refuses it. */
export function hitsReservedName(name: string, entries: readonly WordEntry[]): boolean {
  const folded = foldName(name);
  return entries.some((entry) => {
    if (entry.kind !== "reserved_name") return false;
    const word = foldName(entry.word);
    return word !== "" && folded.includes(word);
  });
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
