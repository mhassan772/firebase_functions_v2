import {
  CollectionReference,
  DocumentReference,
  FieldValue,
  Firestore,
  Timestamp,
  Transaction,
} from "firebase-admin/firestore";
import { compileValue } from "./compile";
import {
  Campaign,
  CampaignActor,
  CampaignDelivery,
  CampaignOffer,
  CampaignStats,
  CampaignStatus,
  PublishedCampaign,
} from "./types";

export const CAMPAIGN_DRAFTS_COLLECTION = "inapp_campaign_drafts";
export const PUBLISHED_CAMPAIGNS_COLLECTION = "inapp_campaigns";
/** The discounts campaigns gave to accounts; see `services/webOffers/grants.ts`, which writes them. */
export const WEB_OFFER_GRANTS_COLLECTION = "web_offer_grants";

const NO_STATS: CampaignStats = { taps: 0, grants: 0, purchases: 0, revenueCents: 0 };

/** An action the current state of a published copy does not allow. */
export class CampaignStateError extends Error {
  constructor(
    public readonly code: "not_found" | "invalid_status" | "grants_revoked",
    message: string
  ) {
    super(message);
    this.name = "CampaignStateError";
  }
}

export function publishedCampaignRef(db: Firestore, id: string): DocumentReference<PublishedCampaign> {
  return publishedCampaigns(db).doc(id);
}

/** The published copy the server acts on, or null. Pass a transaction to read it inside one. */
export async function readPublishedCampaign(
  db: Firestore,
  id: string,
  transaction?: Transaction
): Promise<PublishedCampaign | null> {
  const ref = publishedCampaignRef(db, id);
  const snapshot = await (transaction ? transaction.get(ref) : ref.get());
  return snapshot.data() ?? null;
}

/** Every published copy by id, as of one moment. The collection holds one document per campaign ever published. */
export async function readPublishedCampaigns(db: Firestore, transaction?: Transaction): Promise<Map<string, PublishedCampaign>> {
  const collection = publishedCampaigns(db);
  const { docs } = await (transaction ? transaction.get(collection) : collection.get());
  return new Map(docs.map((doc) => [doc.id, doc.data()]));
}

/** The draft as stored: unvalidated, see `validateDraft`. Undefined when there is none. */
export async function readDraft(db: Firestore, id: string): Promise<unknown> {
  return (await db.collection(CAMPAIGN_DRAFTS_COLLECTION).doc(id).get()).data();
}

/**
 * Adds to a published campaign's counters atomically; a transaction or batch may carry the write.
 * Callers leave test copies out. Fails when the campaign does not exist.
 */
export async function addCampaignStats(
  db: Firestore,
  id: string,
  delta: Partial<CampaignStats>,
  writer?: Pick<Transaction, "update">
): Promise<void> {
  const changes = Object.fromEntries(
    Object.entries(delta).map(([counter, amount]) => [`stats.${counter}`, FieldValue.increment(amount)])
  );
  const ref = db.collection(PUBLISHED_CAMPAIGNS_COLLECTION).doc(id);
  if (writer) {
    writer.update(ref, changes);
  } else {
    await ref.update(changes);
  }
}

export interface NewRevision {
  name: string;
  campaign: Campaign;
  offer: CampaignOffer | null;
  sourceId: string;
  /** Account ids for a test copy; null for a live one. */
  testers: string[] | null;
  by: CampaignActor;
}

/**
 * Writes the next revision of a published copy as live, with its delivery pending.
 *
 * The Remote Config value is compiled first, inside the same transaction, so a revision that
 * would push it over a limit throws `PayloadTooLargeError` with nothing written, even when two
 * admins publish at once.
 *
 * A test copy also loses every grant its earlier versions gave, used or not, so a tester always
 * gets the discount of the version just sent. A purchase made with one keeps its own record of it.
 */
export async function writeRevision(db: Firestore, revision: NewRevision, nowMs: number): Promise<PublishedCampaign> {
  const id = revision.campaign.id;
  const isTest = revision.testers !== null;
  return db.runTransaction(async (transaction) => {
    const copies = await readPublishedCampaigns(db, transaction);
    const previous = copies.get(id);
    const grantsRevoked = !isTest && previous?.grantsRevoked === true;
    if (grantsRevoked && revision.offer) {
      // Clearing the flag would bring the revoked discounts back; keeping it would void the new ones.
      throw new CampaignStateError("grants_revoked", "The offers of this campaign were revoked. Publish the offer as a new campaign.");
    }
    const next: PublishedCampaign = {
      name: revision.name,
      status: "live",
      isTest,
      sourceId: revision.sourceId,
      rev: (previous?.rev ?? 0) + 1,
      campaign: revision.campaign,
      offer: revision.offer,
      ...(revision.testers ? { testers: revision.testers } : {}),
      grantsRevoked,
      publishedAt: Timestamp.fromMillis(nowMs),
      publishedBy: revision.by,
      delivery: pendingDelivery(previous, nowMs),
      stats: previous?.stats ?? NO_STATS,
    };
    compileValue(copies.set(id, next).values(), nowMs);
    if (isTest) {
      const grants = await transaction.get(db.collection(WEB_OFFER_GRANTS_COLLECTION).where("campaignId", "==", id));
      grants.forEach((grant) => void transaction.delete(grant.ref));
    }
    transaction.set(publishedCampaignRef(db, id), next);
    return next;
  });
}

/**
 * Pauses, resumes or ends a published copy without reading its draft, and marks its delivery
 * pending. Repeating an action is allowed and delivers again; an ended campaign only starts again
 * by publishing it.
 */
export async function writeStatus(
  db: Firestore,
  id: string,
  status: CampaignStatus,
  revokeGrants: boolean,
  nowMs: number
): Promise<PublishedCampaign> {
  return db.runTransaction(async (transaction) => {
    // Only resuming adds to the Remote Config value, so only it needs the size check. A stop
    // depends on nothing but its own document.
    const copies = status === "live" ? await readPublishedCampaigns(db, transaction) : null;
    const previous = copies ? copies.get(id) : await readPublishedCampaign(db, id, transaction);
    if (!previous) throw new CampaignStateError("not_found", "This campaign has not been published.");
    if (previous.status === "ended" && status !== "ended") {
      throw new CampaignStateError("invalid_status", "This campaign has ended. Publish it again to restart it.");
    }
    const changes = {
      status,
      grantsRevoked: previous.grantsRevoked || revokeGrants,
      delivery: pendingDelivery(previous, nowMs),
    };
    const next = { ...previous, ...changes };
    if (copies) compileValue(copies.set(id, next).values(), nowMs);
    transaction.update(publishedCampaignRef(db, id), changes);
    return next;
  });
}

/**
 * Records a delivery's outcome on one copy, and returns the copy as it then stands.
 *
 * `sent` is the copy the delivery was about. The outcome is dropped when the copy has changed
 * since, because its own delivery will report; when a newer template version is already recorded;
 * and, for a failure, when another admin's delivery has carried the copy meanwhile.
 */
export async function recordDelivery(
  db: Firestore,
  id: string,
  sent: Pick<PublishedCampaign, "rev" | "status">,
  outcome: CampaignDelivery
): Promise<PublishedCampaign | null> {
  return db.runTransaction(async (transaction) => {
    const current = await readPublishedCampaign(db, id, transaction);
    if (!current || current.rev !== sent.rev || current.status !== sent.status) return current;
    const { state, rcVersion } = current.delivery;
    const superseded =
      outcome.state === "delivered" ? Number(rcVersion ?? 0) > Number(outcome.rcVersion ?? Infinity) : state === "delivered";
    if (superseded) return current;
    const delivery = { ...outcome, rcVersion: outcome.rcVersion ?? rcVersion };
    transaction.update(publishedCampaignRef(db, id), { delivery });
    return { ...current, delivery };
  });
}

function pendingDelivery(previous: PublishedCampaign | undefined, nowMs: number): CampaignDelivery {
  return {
    state: "pending",
    rcVersion: previous?.delivery.rcVersion ?? null,
    at: Timestamp.fromMillis(nowMs),
    error: null,
  };
}

function publishedCampaigns(db: Firestore): CollectionReference<PublishedCampaign> {
  // Only this module writes the collection, so its documents have the published shape.
  return db.collection(PUBLISHED_CAMPAIGNS_COLLECTION) as CollectionReference<PublishedCampaign>;
}
