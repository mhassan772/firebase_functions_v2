/// The checkout pass: what lets a buyer who came from the app pay with no Firebase sign-in. Kept
/// apart from the DOM and Firebase so it can be tested.
///
/// The app opens this page with a one-time code in the address's fragment; `exchangeWebHandoff`
/// turns it into a pass that only the purchase callables accept. The server decides whether a pass
/// is good; the expiry here only stops the page offering one that no longer is.

import type { Refusal } from "./logic";

export interface CheckoutPass {
  pass: string;
  /// Milliseconds, by this device's clock.
  expiresAt: number;
  email: string;
  campaignId: string;
}

/// How long the server gives a pass.
export const PASS_LIFETIME_MS = 30 * 60 * 1000;

const PASS_KEY = "mantooq.checkoutPass";

type PassStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;
/// Read on each use, since a browser that blocks storage throws on reaching it.
type StoreSource = () => PassStore;

/// The code in a `#h=<code>` fragment; null when the fragment carries none, and an empty string
/// when it carries one that is not a code, which is answered like an expired one.
export function handoffCodeIn(hash: string): string | null {
  const value = new URLSearchParams(hash.replace(/^#/, "")).get("h");
  if (value === null) return null;
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : "";
}

/// Where the page starts: a code in hand comes before a pass kept from earlier, which comes before
/// the tab's own sign-in.
export function gateStart(code: string | null, stored: CheckoutPass | null): "exchange" | "codeInvalid" | "pass" | "session" {
  if (code !== null) return code ? "exchange" : "codeInvalid";
  return stored ? "pass" : "session";
}

/// Whether the tab's own sign-in is someone other than the pass's buyer, so the page asks which
/// account to continue with. A sign-in with no email cannot be told to be the same.
export function asksWhichAccount(pass: Pick<CheckoutPass, "email">, signedIn: { email: string | null } | null): boolean {
  return signedIn !== null && signedIn.email?.trim().toLowerCase() !== pass.email.trim().toLowerCase();
}

/// What a failed exchange does: no answer keeps the code for another try, anything else shows the
/// sign-in under a message.
export function exchangeFailure(refusal: Refusal): "retry" | "codeInvalid" | "openFailed" {
  if (refusal.kind === "noAnswer") return "retry";
  return refusal.kind === "codeInvalid" ? "codeInvalid" : "openFailed";
}

/// The pass from the exchange's answer, or null when the answer is not one. A device whose clock is
/// far off would drop a new pass at once or keep it for hours, so an expiry outside the lifetime a
/// pass has is counted from now instead.
export function passFromAnswer(answer: unknown, now: number): CheckoutPass | null {
  const pass = readShape(answer);
  if (!pass) return null;
  const left = pass.expiresAt - now;
  return left > 0 && left <= PASS_LIFETIME_MS ? pass : { ...pass, expiresAt: now + PASS_LIFETIME_MS };
}

function readShape(value: unknown): CheckoutPass | null {
  const record = (value && typeof value === "object" ? value : {}) as Partial<CheckoutPass>;
  if (typeof record.pass !== "string" || !record.pass) return null;
  if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)) return null;
  if (typeof record.email !== "string" || typeof record.campaignId !== "string") return null;
  return { pass: record.pass, expiresAt: record.expiresAt, email: record.email, campaignId: record.campaignId };
}

export function passExpired(pass: CheckoutPass, now: number): boolean {
  return now >= pass.expiresAt;
}

/// The tab's pass; one that expired or cannot be read is removed.
export function readPass(store: StoreSource, now: number): CheckoutPass | null {
  try {
    const raw = store().getItem(PASS_KEY);
    if (raw === null) return null;
    const pass = parse(raw);
    if (pass && !passExpired(pass, now)) return pass;
    store().removeItem(PASS_KEY);
  } catch {
    // Without storage there is no pass from before.
  }
  return null;
}

function parse(raw: string): CheckoutPass | null {
  try {
    return readShape(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function keepPass(store: StoreSource, pass: CheckoutPass): void {
  try {
    store().setItem(PASS_KEY, JSON.stringify(pass));
  } catch {
    // Without storage the pass lasts as long as the page.
  }
}

export function dropPass(store: StoreSource): void {
  try {
    store().removeItem(PASS_KEY);
  } catch {
    // Nothing stored.
  }
}

/// A purchase call's request with the pass when one is held, and no `pass` key otherwise.
export function withPass<Request extends object>(request: Request, pass: string | null): Request & { pass?: string } {
  return pass ? { ...request, pass } : request;
}

/// Where a tab remembers a purchase it made: by account id when signed in, and by email with a
/// pass, which carries no account id. A sign-in reads both, so a purchase still being confirmed
/// when the pass ran out is not offered again after signing in to the same account.
export function pendingPurchaseKeys(holder: { uid?: string; email?: string | null }): string[] {
  const keys: string[] = [];
  if (holder.uid) keys.push(`mantooq.pendingPurchase.${holder.uid}`);
  if (holder.email) keys.push(`mantooq.pendingPurchase.email.${holder.email.toLowerCase()}`);
  return keys;
}
