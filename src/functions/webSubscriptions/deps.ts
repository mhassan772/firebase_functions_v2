import { admin } from "../../config/admin";
import { accountsSiteOrigin, STRIPE_WEB_SECRETS } from "../../config/constants";
import { StripeGateway, stripeGatewayFromEnv } from "../../services/webSubscriptions/stripeGateway";
import { WebSyncDeps } from "../../services/webSubscriptions/sync";
import { LISTENER_TOTALS_COLLECTION } from "../../handlers/listenStatsHandlers";
import { WebCallableDeps } from "../../handlers/webCallableCommon";
import { WebHandoffDeps } from "../../handlers/webHandoffHandlers";
import { isPremiumAccount } from "../../services/urlGrantsLedger";
import { firestoreStoreCountry } from "../../services/storeCountry";
import { firestoreWebPurchaseThrottle } from "../../services/webSubscriptions/purchaseThrottle";
import { billingNotifier } from "../../services/webSubscriptions/billingEmails";

/** The live Firestore and Stripe for web subscriptions, or undefined when no Stripe key is set. */
export function webSyncDepsFromEnv(): WebSyncDeps | undefined {
  const gateway = stripeGatewayFromEnv();
  return gateway ? { firestore: admin.firestore(), gateway, notify: webBillingNotifier() } : undefined;
}

let notifier: WebSyncDeps["notify"];

/** Queues the billing emails after every committed sync, for every live caller of the sync. */
export function webBillingNotifier(): NonNullable<WebSyncDeps["notify"]> {
  notifier ??= billingNotifier(admin.firestore());
  return notifier!;
}

/** The live gateway, read when first needed so a function without the secret still loads. */
export function webGatewayFromEnv(): StripeGateway | undefined {
  return stripeGatewayFromEnv();
}

export function webhookSecretFromEnv(): string | undefined {
  return process.env[STRIPE_WEB_SECRETS.webhookSecret]?.trim() || undefined;
}

let callableDeps: Omit<WebCallableDeps, "gateway" | "publishableKey"> | undefined;

/**
 * The live dependencies of the purchase callables. The Firestore-backed parts are made once per
 * instance; the gateway and the publishable key are read on every call, so a function deployed
 * before its secrets existed starts working once they do.
 */
export function webCallableDeps(): WebCallableDeps {
  callableDeps ??= {
    firestore: admin.firestore(),
    auth: admin.auth(),
    storeCountry: firestoreStoreCountry(() => admin.firestore()),
    throttle: firestoreWebPurchaseThrottle(() => admin.firestore()),
    now: () => new Date(),
    notify: webBillingNotifier(),
  };
  return {
    ...callableDeps,
    gateway: stripeGatewayFromEnv(),
    publishableKey: process.env[STRIPE_WEB_SECRETS.publishableKey]?.trim() || undefined,
  };
}

/** The live dependencies of the app-to-page handoff. */
export function webHandoffDeps(): WebHandoffDeps {
  const firestore = admin.firestore();
  return {
    firestore,
    auth: admin.auth(),
    now: () => new Date(),
    gateway: stripeGatewayFromEnv(),
    isPremium: isPremiumAccount,
    async listenedSeconds(uid) {
      const seconds = (await firestore.collection(LISTENER_TOTALS_COLLECTION).doc(uid).get()).get("totalSeconds");
      return typeof seconds === "number" ? seconds : 0;
    },
    accountsOrigin: accountsSiteOrigin(),
  };
}
