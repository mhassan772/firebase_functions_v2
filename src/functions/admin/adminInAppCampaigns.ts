import * as functions from "firebase-functions";
import { REGION } from "../../config/constants";
import { handleAdminInAppCampaigns } from "../../handlers/inAppCampaignsHandler";

// A delivery may retry a Remote Config conflict three times, each a read, a validation and a publish.
export const adminInAppCampaigns = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 120 })
  .https.onCall(handleAdminInAppCampaigns);
