import * as functions from "firebase-functions";
import { REGION } from "../../config/constants";
import { handleAdminPodcastRemovals } from "../../handlers/podcastRemovalsHandler";

// The undo can run for minutes on a large set of removals (see PODCAST_API_RESTORE_TIMEOUT_MS).
export const adminPodcastRemovals = functions
  .region(REGION)
  .runWith({ timeoutSeconds: 300 })
  .https.onCall(handleAdminPodcastRemovals);
