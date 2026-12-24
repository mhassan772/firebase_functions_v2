/// The web purchase callables, typed as the backend answers them (docs/web_subscriptions.md).

import type { FirebaseApp } from "firebase/app";
import { connectFunctionsEmulator, getFunctions, httpsCallable, type Functions } from "firebase/functions";

import { emulatorSettings, hostAndPort } from "../firebaseConfig";
import type { Lang } from "../i18n";
import { withPass, type CheckoutPass } from "./pass";
import type { FinishResult, LifetimeResult, ManageResult, Plan, PlansResponse, StartResult, SubscriptionResponse, SwitchResult } from "./logic";

const FUNCTIONS_REGION = "europe-west2";
/// A little over the purchase callable's own 120 s, so the server always answers first.
const PURCHASE_TIMEOUT_MS = 130 * 1000;

let functions: Functions | null = null;

function functionsFor(app: FirebaseApp): Functions {
  if (!functions) {
    functions = getFunctions(app, FUNCTIONS_REGION);
    if (import.meta.env.DEV) {
      const emulator = emulatorSettings()?.functions;
      if (emulator) {
        const { host, port } = hostAndPort(emulator);
        connectFunctionsEmulator(functions, host, port);
      }
    }
  }
  return functions;
}

/// Who a purchase call is for. A pass decides the account on its own, whoever is signed in; without
/// one the call carries the Firebase sign-in.
export interface Caller {
  app: FirebaseApp;
  pass: string | null;
}

async function call<Request, Response>(app: FirebaseApp, name: string, data: Request, timeout?: number): Promise<Response> {
  const callable = httpsCallable<Request, Response>(functionsFor(app), name, timeout ? { timeout } : undefined);
  return (await callable(data)).data;
}

/// Turns the app's one-time code into a checkout pass. No sign-in is needed.
export function exchangeWebHandoff(app: FirebaseApp, code: string): Promise<CheckoutPass> {
  return call(app, "exchangeWebHandoff", { code });
}

export function getWebPlans(caller: Caller, lang: Lang): Promise<PlansResponse> {
  return call(caller.app, "getWebPlans", withPass({ lang }, caller.pass));
}

export function startWebPurchase(
  caller: Caller,
  request: { plan: Plan; confirmationToken: string; acceptedTotal: number; acceptedListAmount: number; billingState?: string; lang: Lang; acknowledgeExisting?: true },
): Promise<StartResult> {
  return call(caller.app, "startWebPurchase", withPass(request, caller.pass), PURCHASE_TIMEOUT_MS);
}

export function finishWebPurchase(caller: Caller, purchaseId: string): Promise<FinishResult> {
  return call(caller.app, "finishWebPurchase", withPass({ purchaseId }, caller.pass), PURCHASE_TIMEOUT_MS);
}

export function getWebSubscription(caller: Caller): Promise<SubscriptionResponse> {
  return call(caller.app, "getWebSubscription", withPass({}, caller.pass));
}

/// Never takes a pass: changing a subscription needs the sign-in.
export function manageWebSubscription(app: FirebaseApp, request: { action: "cancel" | "resume" }): Promise<{ status: "succeeded" }>;
export function manageWebSubscription(app: FirebaseApp, request: { action: "authenticate" }): Promise<{ clientSecret: string; purchaseId?: string }>;
export function manageWebSubscription(
  app: FirebaseApp,
  request: { action: "replace_card"; confirmationToken: string; acceptedRenewalAmount?: number } | { action: "finish_replace_card"; setupIntentId: string },
): Promise<ManageResult>;
export function manageWebSubscription(
  app: FirebaseApp,
  request:
    | { action: "quote_switch_yearly" }
    | { action: "switch_yearly"; acceptedTotal: number; attemptId: string; lang: Lang }
    | { action: "finish_switch_yearly"; purchaseId: string },
): Promise<SwitchResult>;
export function manageWebSubscription(
  app: FirebaseApp,
  request:
    | { action: "quote_lifetime"; billingState?: string }
    | { action: "buy_lifetime"; acceptedTotal: number; attemptId: string; lang: Lang; billingState?: string }
    | { action: "finish_lifetime"; purchaseId: string },
): Promise<LifetimeResult>;
export function manageWebSubscription(app: FirebaseApp, request: { action: string }): Promise<unknown> {
  return call(app, "manageWebSubscription", request, PURCHASE_TIMEOUT_MS);
}
