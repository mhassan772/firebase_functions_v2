import * as functions from "firebase-functions";
import { REGION, STRIPE_WEB_SECRETS, WEB_CHECKOUT_MEMORY } from "../../config/constants";
import { handleStartWebPurchase } from "../../handlers/webPurchaseHandlers";
import { answeringWakeUp } from "../../handlers/webCallableCommon";
import { webCallableDeps } from "./deps";

/** Buys a web plan with a Payment Element confirmation token. See docs/web_subscriptions.md. */
export const startWebPurchase = functions
  .region(REGION)
  .runWith({ secrets: [STRIPE_WEB_SECRETS.secretKey], timeoutSeconds: 120, memory: WEB_CHECKOUT_MEMORY })
  .https.onCall(answeringWakeUp((data, context) => handleStartWebPurchase(data, context, webCallableDeps())));
