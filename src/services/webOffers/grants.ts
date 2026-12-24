import { DocumentData, DocumentReference, Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import * as functions from "firebase-functions";
import {
  addCampaignStats,
  CampaignOffer,
  OFFER_PLANS,
  OfferPlan,
  publishedCampaignRef,
  PublishedCampaign,
  WEB_OFFER_GRANTS_COLLECTION,
} from "../inAppCampaigns";
import type { LedgerOffer, WebPlan, WebPurchaseEntry } from "../webSubscriptions/ledger";
import { offerDiscount } from "../webSubscriptions/pricing";

/**
 * `web_offer_grants/{campaignId}_{uid}`: the discount one campaign gave one account.
 *
 * Written once, at the account's first tap, with the percentage, plans and deadline as they were
 * then; editing the campaign afterwards changes nothing here. Only the sync that first sees a
 * purchase's payment ever updates it, with `usedAt` and `purchaseId`; sending a test again deletes the test
 * copy's grants. Server-only.
 */
export interface WebOfferGrant {
  grantId: string;
  uid: string;
  campaignId: string;
  isTest: boolean;
  percentOff: number;
  plans: OfferPlan[];
  expiresAt: Date;
  usedAt: Date | null;
  purchaseId: string | null;
}

/** A grant with what its campaign says about it now. */
export interface HeldGrant extends WebOfferGrant {
  /** The campaign was ended with its discounts taken back. */
  revoked: boolean;
}

/** The discount a grant gives on one plan at one price. Integer cents. */
export interface PlanOffer extends LedgerOffer {
  expiresAt: Date;
}

export function grantIdFor(campaignId: string, uid: string): string {
  return `${campaignId}_${uid}`;
}

export function grantRef(db: Firestore, grantId: string): DocumentReference {
  return db.collection(WEB_OFFER_GRANTS_COLLECTION).doc(grantId);
}

export function newGrantData(campaignId: string, uid: string, isTest: boolean, offer: CampaignOffer, now: Date): DocumentData {
  return {
    uid,
    campaignId,
    isTest,
    percentOff: offer.percentOff,
    plans: offer.plans,
    expiresAt: offer.deadline,
    createdAt: Timestamp.fromDate(now),
    usedAt: null,
    purchaseId: null,
  };
}

/** Reads a grant back; undefined when it is not one this backend wrote, so it never discounts anything. */
export function grantFromData(grantId: string, data: DocumentData | undefined): WebOfferGrant | undefined {
  if (!data || typeof data.uid !== "string" || typeof data.campaignId !== "string") return undefined;
  if (!Number.isInteger(data.percentOff) || data.percentOff < 1 || data.percentOff > 100) return undefined;
  if (!Array.isArray(data.plans) || !(data.expiresAt instanceof Timestamp)) return undefined;
  return {
    grantId,
    uid: data.uid,
    campaignId: data.campaignId,
    isTest: data.isTest === true,
    percentOff: data.percentOff,
    plans: OFFER_PLANS.filter((plan) => data.plans.includes(plan)),
    expiresAt: data.expiresAt.toDate(),
    usedAt: data.usedAt instanceof Timestamp ? data.usedAt.toDate() : null,
    purchaseId: typeof data.purchaseId === "string" ? data.purchaseId : null,
  };
}

/** Whether a grant still gives its discount: not used, not past its deadline, not taken back. */
export function grantOpen(grant: HeldGrant, now: Date): boolean {
  return grant.usedAt === null && !grant.revoked && grant.expiresAt.getTime() > now.getTime();
}

/**
 * The grants that may price a purchase, open or not.
 *
 * `grantId` is the one a checkout pass is tied to (null when its campaign has no discount): then
 * that grant alone is returned, so the buyer sees the offer they tapped and no other. Undefined
 * is a normal session: every grant of the account.
 */
export async function readHeldGrants(db: Firestore, uid: string, grantId?: string | null): Promise<HeldGrant[]> {
  if (grantId === null) return [];
  const snapshots = grantId === undefined
    ? (await db.collection(WEB_OFFER_GRANTS_COLLECTION).where("uid", "==", uid).get()).docs
    : [await grantRef(db, grantId).get()];
  const grants = snapshots
    .map((snapshot) => grantFromData(snapshot.id, snapshot.data()))
    .filter((grant): grant is WebOfferGrant => grant !== undefined && grant.uid === uid);
  if (grants.length === 0) return [];
  const campaigns = await db.getAll(...grants.map((grant) => publishedCampaignRef(db, grant.campaignId)));
  return grants.map((grant, index) => ({ ...grant, revoked: campaigns[index].get("grantsRevoked") === true }));
}

const offerPlanOf = (plan: WebPlan): OfferPlan => plan.slice("web_".length) as OfferPlan;

function offerFrom(grant: HeldGrant, plan: WebPlan, amount: number): PlanOffer | undefined {
  if (!grant.plans.includes(offerPlanOf(plan))) return undefined;
  const amountOff = offerDiscount(amount, grant.percentOff);
  if (amountOff === 0) return undefined;
  const { grantId, campaignId, percentOff, expiresAt } = grant;
  return { grantId, campaignId, percentOff, amountOff, expiresAt };
}

/** The offer that applies to a plan at `amount` cents: the largest discount, then the earlier deadline, then the id. */
export function bestOffer(grants: readonly HeldGrant[], plan: WebPlan, amount: number, now: Date): PlanOffer | undefined {
  return grants
    .filter((grant) => grantOpen(grant, now))
    .map((grant) => offerFrom(grant, plan, amount))
    .filter((offer): offer is PlanOffer => offer !== undefined)
    .sort(
      (left, right) =>
        right.amountOff - left.amountOff ||
        left.expiresAt.getTime() - right.expiresAt.getTime() ||
        (left.grantId < right.grantId ? -1 : 1)
    )[0];
}

/** The discounts, in cents, that grants no longer open would have given: what a page loaded earlier may still show. */
export function lapsedDiscounts(grants: readonly HeldGrant[], plan: WebPlan, amount: number, now: Date): number[] {
  const amounts = grants.filter((grant) => !grantOpen(grant, now)).map((grant) => offerFrom(grant, plan, amount)?.amountOff);
  return [...new Set(amounts.filter((value): value is number => value !== undefined))];
}

/** Whether a grant is still open, read inside the transaction that is about to freeze its discount. */
export async function grantOpenNow(transaction: Transaction, db: Firestore, offer: LedgerOffer, now: Date): Promise<boolean> {
  const [snapshot, campaign] = await transaction.getAll(grantRef(db, offer.grantId), publishedCampaignRef(db, offer.campaignId));
  const grant = grantFromData(offer.grantId, snapshot.data());
  return grant !== undefined && grantOpen({ ...grant, revoked: campaign.get("grantsRevoked") === true }, now);
}

// ---------------------------------------------------------------------------
// A purchase whose payment went through
// ---------------------------------------------------------------------------

/**
 * The campaigns whose counters the purchases may move: published and not test copies.
 *
 * Read before the sync's transaction, not in it: `isTest` never changes for an id, and holding the
 * campaign's document would make every tap on a busy campaign wait for every purchase.
 */
export async function readCountedCampaigns(db: Firestore, entries: readonly WebPurchaseEntry[]): Promise<ReadonlySet<string>> {
  const ids = [...new Set(entries.filter((entry) => entry.status !== "paid" && entry.campaignId).map((entry) => entry.campaignId!))];
  if (ids.length === 0) return new Set();
  const snapshots = await db.getAll(...ids.map((id) => publishedCampaignRef(db, id)));
  return new Set(snapshots.filter((row) => row.exists && (row.data() as PublishedCampaign).isTest === false).map((row) => row.id));
}

/**
 * Reads the grants of the purchases one sync found charged, and returns the writes that settle
 * them: each grant used by its purchase, and the campaign's purchase and revenue counted for those
 * that are `paid`.
 *
 * Split in two because a transaction reads before it writes. Called only with entries leaving
 * their unpaid statuses, carrying the new one, so a repeated sync or a later refund or dispute
 * settles nothing again. One first seen refunded or disputed was charged too: its discount is
 * spent, but it counts for nothing, even if the dispute is won later.
 */
export async function prepareOfferSettlement(
  transaction: Transaction,
  db: Firestore,
  settled: readonly WebPurchaseEntry[],
  counted: ReadonlySet<string>,
  now: Date
): Promise<() => Promise<void>> {
  const offered = settled.filter((entry) => entry.offer);
  const grants = offered.length > 0 ? await transaction.getAll(...offered.map((entry) => grantRef(db, entry.offer!.grantId))) : [];
  return async () => {
    for (const [index, entry] of offered.entries()) {
      const grant = grantFromData(entry.offer!.grantId, grants[index].data());
      if (!grant) continue;
      if (grant.usedAt) {
        // The purchase lock should make this impossible: one discount paid for two purchases.
        functions.logger.error("web_offer_grant_used_twice", { grantId: grant.grantId, purchaseId: entry.purchaseId, usedBy: grant.purchaseId });
        continue;
      }
      transaction.update(grants[index].ref, { usedAt: Timestamp.fromDate(now), purchaseId: entry.purchaseId });
    }
    for (const entry of settled) {
      if (entry.status !== "paid" || !entry.campaignId || !counted.has(entry.campaignId)) continue;
      await addCampaignStats(db, entry.campaignId, { purchases: 1, revenueCents: entry.total }, transaction);
    }
  };
}
