import * as functions from "firebase-functions";
import { REGION, WEB_CHECKOUT_MEMORY } from "../../config/constants";
import { handleExchangeWebHandoff } from "../../handlers/webHandoffHandlers";
import { answeringWakeUp } from "../../handlers/webCallableCommon";
import { webHandoffDeps } from "./deps";

/** /subscribe's exchange of the link's one-time code for a checkout pass. No sign-in. See docs/web_subscriptions.md. */
export const exchangeWebHandoff = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 30, memory: WEB_CHECKOUT_MEMORY })
  .https.onCall(answeringWakeUp((data, context) => handleExchangeWebHandoff(data, context, webHandoffDeps())));
