import { ApiError } from "./http";

/**
 * An opaque keyset cursor: the list it belongs to and the sort key of the last row returned.
 * Keys hold only ratings, counts, times and row ids, never a uid.
 */
export function encodeCursor(list: string, key: (number | string)[]): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ l: list, k: key }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The key of a cursor made for [list] with [types] as its key's types, or bad_cursor. */
export function decodeCursor(cursor: string, list: string, types: ("number" | "string")[]): (number | string)[] {
  try {
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { l?: unknown; k?: unknown };
    if (parsed.l !== list || !Array.isArray(parsed.k) || parsed.k.length !== types.length) throw new Error();
    parsed.k.forEach((value, index) => {
      if (typeof value !== types[index] || (typeof value === "number" && !Number.isFinite(value))) throw new Error();
    });
    return parsed.k as (number | string)[];
  } catch {
    throw new ApiError("bad_cursor", "Cursor is unreadable or belongs to another list.");
  }
}

/** Reads `limit` from the query: an integer from 1 to [max], else [fallback]. */
export function readLimit(url: URL, fallback: number, max: number): number {
  const raw = url.searchParams.get("limit");
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || value < 1 || value > max) {
    throw new ApiError("invalid_request", `limit must be an integer from 1 to ${max}.`, { field: "limit" });
  }
  return value;
}
