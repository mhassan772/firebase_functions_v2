import * as functions from "firebase-functions";
import { REGION, STRIPE_WEB_SECRETS, WEB_CHECKOUT_MEMORY } from "../../config/constants";
import { handleStartWebHandoff } from "../../handlers/webHandoffHandlers";
import { answeringWakeUp } from "../../handlers/webCallableCommon";
import { webHandoffDeps } from "./deps";

/** The app's link into /subscribe for one campaign's web offer. See docs/web_subscriptions.md. */
export const startWebHandoff = functions
  .region(REGION)
  .runWith({ secrets: [STRIPE_WEB_SECRETS.secretKey], timeoutSeconds: 30, memory: WEB_CHECKOUT_MEMORY })
  .https.onCall(answeringWakeUp((data, context) => handleStartWebHandoff(data, context, webHandoffDeps())));
