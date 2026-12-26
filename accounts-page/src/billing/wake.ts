/// Wake-up calls: the purchase functions are told to start before the page needs them.
///
/// An idle function takes seconds to start, and the page asks its questions one after another (the
/// code's exchange, then the account and the plans, later the payment), so each start would add to
/// the wait. A wake-up is a request the function answers at once (docs/web_subscriptions.md,
/// "Wake-up"); sent early, it has the function running by the time the real call arrives.
///
/// Kept apart from the Firebase SDK, so `main.ts` sends the first ones before the account page's
/// own code has downloaded.

import { emulatorSettings, firebaseOptions, FUNCTIONS_REGION } from "../firebaseConfig";
import { handoffCodeIn } from "./pass";

export type WakeTarget = "exchangeWebHandoff" | "getWebSubscription" | "getWebPlans" | "startWebPurchase" | "finishWebPurchase";

/// A function that answered stays up for some minutes; within this time another wake-up adds
/// nothing.
export const WAKE_AGAIN_AFTER_MS = 5 * 60 * 1000;

/// The script `@stripe/stripe-js` adds for the card form; `wake.test.ts` holds it to the
/// installed package.
export const STRIPE_JS_URL = "https://js.stripe.com/endive/stripe.js";

/// A callable's address, on the deployed project or on the Functions emulator.
export function callableUrl(projectId: string, name: string, emulatorOrigin?: string): string {
  if (emulatorOrigin) return `${emulatorOrigin.replace(/\/+$/, "")}/${projectId}/${FUNCTIONS_REGION}/${name}`;
  return `https://${FUNCTIONS_REGION}-${projectId}.cloudfunctions.net/${name}`;
}

/// The targets not woken within `WAKE_AGAIN_AFTER_MS`, each once.
export function dueTargets(targets: readonly WakeTarget[], sentAt: ReadonlyMap<WakeTarget, number>, now: number): WakeTarget[] {
  return [...new Set(targets)].filter((target) => {
    const last = sentAt.get(target);
    return last === undefined || now - last >= WAKE_AGAIN_AFTER_MS;
  });
}

/// What the account page asks first: the account and the plans always, and the code's exchange
/// when the address carries a code.
export function firstTargets(hash: string): WakeTarget[] {
  return handoffCodeIn(hash) ? ["exchangeWebHandoff", "getWebSubscription", "getWebPlans"] : ["getWebSubscription", "getWebPlans"];
}

const sentAt = new Map<WakeTarget, number>();

/// Where the callables are, or null when this build has none to wake (a dev server with no
/// Functions emulator).
async function callableBase(): Promise<{ projectId: string; emulatorOrigin?: string } | null> {
  if (import.meta.env.DEV) {
    const emulators = emulatorSettings();
    if (emulators) return emulators.functions ? { projectId: emulators.projectId, emulatorOrigin: emulators.functions } : null;
  }
  const { projectId } = await firebaseOptions();
  return projectId ? { projectId } : null;
}

/// Sends a wake-up to each target not woken lately. Never waited for, and a failure is ignored: the
/// real call then waits for the start itself, as it did before.
export function wake(targets: readonly WakeTarget[]): void {
  const now = Date.now();
  const due = dueTargets(targets, sentAt, now);
  if (!due.length) return;
  for (const target of due) sentAt.set(target, now);
  void callableBase()
    .then((base) => {
      if (!base) return;
      for (const target of due) {
        void fetch(callableUrl(base.projectId, target, base.emulatorOrigin), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ data: { wake: true } }),
        }).catch(() => undefined);
      }
    })
    .catch(() => undefined);
}

/// Starts the download of Stripe's script for a buyer who came with a code, so it is in the
/// browser's cache when the card form asks for it. Only the account page's policy allows that
/// host, and no other visitor needs the script this early.
function preloadStripe(): void {
  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "script";
  link.href = STRIPE_JS_URL;
  document.head.append(link);
}

/// Called as the account page starts to load, before its own code is there.
export function wakeForAccountPage(hash: string): void {
  wake(firstTargets(hash));
  if (handoffCodeIn(hash)) preloadStripe();
}
