import { Firestore, Timestamp } from "firebase-admin/firestore";
import { compileValue } from "./compile";
import { RemoteConfigGateway } from "./remoteConfigGateway";
import { readPublishedCampaigns, recordDelivery } from "./store";
import { CampaignDelivery, PublishedCampaign } from "./types";

const MAX_ERROR_CHARACTERS = 500;

/**
 * Sends the published state to phones: rebuilds the whole Remote Config value from every
 * published copy, publishes it, and records the outcome.
 *
 * Never rejects for a failed publish; the outcome says so. A success also settles every other
 * copy that was still pending or failed, since the value carried them all.
 */
export async function deliverCampaigns(
  db: Firestore,
  gateway: RemoteConfigGateway,
  description: string,
  now: () => number
): Promise<CampaignDelivery> {
  let sent = new Map<string, PublishedCampaign>();
  let outcome: CampaignDelivery;
  try {
    const { version } = await gateway.publish({
      description,
      buildValue: async () => {
        sent = await readPublishedCampaigns(db);
        return compileValue(sent.values(), now());
      },
    });
    outcome = { state: "delivered", rcVersion: version, at: Timestamp.fromMillis(now()), error: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    outcome = { state: "failed", rcVersion: null, at: Timestamp.fromMillis(now()), error: message.slice(0, MAX_ERROR_CHARACTERS) };
    // The publish may have failed before the value was built.
    sent = await readPublishedCampaigns(db);
  }
  for (const [id, copy] of sent) {
    if (copy.delivery.state !== "delivered") await recordDelivery(db, id, copy, outcome);
  }
  return outcome;
}
