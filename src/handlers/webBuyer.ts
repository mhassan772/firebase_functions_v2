import { CheckoutPass, readCheckoutPass } from "../services/webOffers";
import { errorCodeOf, refusal, requireCaller } from "../utils/callableAuth";
import { callerEmail, isPlainObject, requireVerifiedEmail, WebCallableDeps, WebCallerContext } from "./webCallableCommon";

/** Who a purchase callable acts for. */
export interface WebBuyer {
  uid: string;
  /** For the Stripe customer; never logged. */
  email?: string;
  /** Set when a checkout pass, not a sign-in, says who the buyer is. */
  pass?: CheckoutPass;
}

/**
 * The buyer of `getWebPlans`, `startWebPurchase`, `finishWebPurchase` and `getWebSubscription`:
 * the only place a checkout pass is accepted.
 *
 * A request carrying `pass` is decided by it alone, whoever else is signed in: a pass that is
 * unknown, expired or of an account no longer in force is refused `pass_invalid` and never falls
 * back to a session, so a page can never buy for an account other than the one it shows. Without
 * one, the caller is the signed-in account, as before passes existed.
 *
 * What a session reads from its ID token, a pass reads from the Auth user, on every call.
 */
export async function resolveWebBuyer(data: unknown, context: WebCallerContext, deps: WebCallableDeps): Promise<WebBuyer> {
  // The callable SDK sends an `undefined` value as `null`, so both mean no pass was given.
  const value = isPlainObject(data) ? data.pass ?? undefined : undefined;
  if (value === undefined) {
    return { uid: requireCaller(context, { allowAnonymous: false, withReason: true }), email: callerEmail(context) };
  }
  const pass = typeof value === "string" ? await readCheckoutPass(deps.firestore, value, deps.now()) : undefined;
  const user = pass && (await accountInForce(deps, pass.uid));
  if (!pass || !user) throw refusal("failed-precondition", "The checkout link expired. Open the offer in the app again.", "pass_invalid");
  return { uid: pass.uid, email: user.email, pass };
}

/** Refuses a session without a verified email. A pass has one: `startWebHandoff` checked it before the code existed. */
export function requireVerifiedBuyer(buyer: WebBuyer, context: WebCallerContext): void {
  if (!buyer.pass) requireVerifiedEmail(context);
}

/** The Auth user, or undefined when it was deleted or disabled. */
export async function accountInForce(deps: Pick<WebCallableDeps, "auth">, uid: string): Promise<{ email?: string } | undefined> {
  try {
    const user = await deps.auth.getUser(uid);
    return user.disabled ? undefined : { email: user.email };
  } catch (error) {
    if (errorCodeOf(error) === "auth/user-not-found") return undefined;
    throw error;
  }
}
