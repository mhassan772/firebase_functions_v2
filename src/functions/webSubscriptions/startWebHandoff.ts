import * as functions from "firebase-functions";
import { REGION, STRIPE_WEB_SECRETS } from "../../config/constants";
import { handleStartWebHandoff } from "../../handlers/webHandoffHandlers";
import { webHandoffDeps } from "./deps";

/** The app's link into /subscribe for one campaign's web offer. See docs/web_subscriptions.md. */
export const startWebHandoff = functions
  .region(REGION)
  .runWith({ secrets: [STRIPE_WEB_SECRETS.secretKey], timeoutSeconds: 30 })
  .https.onCall((data, context) => handleStartWebHandoff(data, context, webHandoffDeps()));
