import { AuthError, verifyFirebaseIdToken } from "../../get-urls/src/auth/firebaseIdToken";
import { lookupAccount } from "../../get-urls/src/google/identityToolkit";
import { Env } from "./env";
import { ApiError } from "./http";
import { logError } from "./log";
import { readAdminRoles } from "./upstream/firestoreReads";

export interface Caller {
  uid: string;
  anonymous: boolean;
  /** Seconds since the epoch, compared with the account's `validSince`. */
  issuedAt: number;
  /** The token's `exp`, seconds since the epoch. Enforced only on admin routes. */
  expiresAt: number;
  /** The Authorization header as sent, forwarded to the podcast API. */
  authorization: string;
}

/** Verifies the bearer token; anonymous users are returned, not refused. */
export async function verifyCaller(request: Request, env: Env): Promise<Caller> {
  const authorization = request.headers.get("authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) throw new ApiError("unauthenticated", "Missing bearer token.");
  try {
    const verified = await verifyFirebaseIdToken(token, env);
    return {
      uid: verified.uid,
      anonymous: verified.signInProvider === "anonymous",
      issuedAt: verified.issuedAt,
      expiresAt: expiryOf(token),
      authorization,
    };
  } catch (error) {
    if (error instanceof AuthError) throw new ApiError("unauthenticated", "Token refused.");
    logError("auth.keys_failed", { error: error instanceof Error ? error.name : "unknown" });
    throw new ApiError("upstream_unavailable", "Could not read Google's signing keys.");
  }
}

/** The `exp` claim of a token whose signature was already verified. */
function expiryOf(token: string): number {
  const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  const exp = (JSON.parse(atob(payload)) as { exp?: unknown }).exp;
  return typeof exp === "number" ? exp : 0;
}

/** Slack for a portal clock that runs a little behind Google's. */
const ADMIN_EXPIRY_GRACE_SECONDS = 60;

/** A signed-in, non-anonymous caller; guests get guest_not_allowed. */
export async function requireUser(request: Request, env: Env): Promise<Caller> {
  const caller = await verifyCaller(request, env);
  if (caller.anonymous) throw new ApiError("guest_not_allowed", "Guests cannot use this route.");
  return caller;
}

/** Refuses an account that is deleted, disabled, or whose sessions were revoked. */
export async function checkAccountInForce(caller: Caller, env: Env): Promise<void> {
  let account;
  try {
    account = await lookupAccount(caller.uid, env);
  } catch (error) {
    logError("auth.lookup_failed", { error: error instanceof Error ? error.name : "unknown" });
    throw new ApiError("upstream_unavailable", "Identity Toolkit lookup failed.");
  }
  if (!account) throw new ApiError("unauthenticated", "Account does not exist.");
  if (account.disabled) throw new ApiError("unauthenticated", "Account is disabled.");
  if (account.validSince !== null && caller.issuedAt < account.validSince) {
    throw new ApiError("unauthenticated", "Token was revoked.");
  }
}

/**
 * A non-anonymous caller with an unexpired token, an account in force, and an active
 * `users_adminv2` document holding one of [allowedRoles].
 *
 * App routes accept expired tokens because old app builds refresh late; the portal always sends a
 * fresh one, so an expired admin token is refused here.
 */
export async function requireAdmin(request: Request, env: Env, allowedRoles: string[], nowMs: number): Promise<Caller> {
  const caller = await verifyCaller(request, env);
  if (caller.anonymous) throw new ApiError("forbidden", "Admin routes need a signed-in portal user.");
  if (caller.expiresAt + ADMIN_EXPIRY_GRACE_SECONDS < nowMs / 1000) {
    throw new ApiError("unauthenticated", "Token has expired.");
  }
  const [, roles] = await Promise.all([checkAccountInForce(caller, env), readAdminRoles(env, caller.uid)]);
  if (!roles.some((role) => allowedRoles.includes(role))) {
    throw new ApiError("forbidden", "This account has no role allowed on the reviews area.");
  }
  return caller;
}

/** Compares the X-Service-Key header with SERVICE_KEY in constant time. */
export async function requireServiceKey(request: Request, env: Env): Promise<void> {
  const sent = request.headers.get("x-service-key");
  if (!sent) throw new ApiError("unauthenticated", "Missing X-Service-Key.");
  const expected = env.SERVICE_KEY ?? "";
  const [a, b] = await Promise.all(
    [sent, expected].map(async (value) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))))
  );
  let difference = expected === "" ? 1 : 0;
  for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index];
  if (difference !== 0) throw new ApiError("forbidden", "Wrong service key.");
}
