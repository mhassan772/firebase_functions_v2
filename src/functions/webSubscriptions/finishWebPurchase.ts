import * as functions from "firebase-functions";
import { REGION, STRIPE_WEB_SECRETS, WEB_CHECKOUT_MEMORY } from "../../config/constants";
import { handleFinishWebPurchase } from "../../handlers/webPurchaseHandlers";
import { answeringWakeUp } from "../../handlers/webCallableCommon";
import { webCallableDeps } from "./deps";

/** Settles a web purchase after the page handled a card authentication. See docs/web_subscriptions.md. */
export const finishWebPurchase = functions
  .region(REGION)
  .runWith({ secrets: [STRIPE_WEB_SECRETS.secretKey], timeoutSeconds: 60, memory: WEB_CHECKOUT_MEMORY })
  .https.onCall(answeringWakeUp((data, context) => handleFinishWebPurchase(data, context, webCallableDeps())));
