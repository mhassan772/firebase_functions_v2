/**
 * One JSON log line. Callers pass no tokens, names, comment text or uids; `userTag` gives a
 * short hash when lines of one user need to be tied together.
 */
export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function logError(event: string, fields: Record<string, unknown> = {}): void {
  console.error(JSON.stringify({ event, ...fields }));
}

/** The first 8 hex characters of SHA-256 of [uid]: enough to correlate, not to recover. */
export async function userTag(uid: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(uid));
  return [...new Uint8Array(digest).slice(0, 4)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
