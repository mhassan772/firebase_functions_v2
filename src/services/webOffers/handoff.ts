import * as crypto from "crypto";
import { DocumentData, DocumentReference, Firestore, Timestamp } from "firebase-admin/firestore";
import * as functions from "firebase-functions";
import { DELETED_ACCOUNTS_COLLECTION } from "../accountDeletion/tombstone";
import { addCampaignStats, PublishedCampaign } from "../inAppCampaigns";
import { safeErrorCode } from "../subscriptions/errors";
import {
  counterDocument,
  CounterLimit,
  nextCount,
  readCounter,
  throttleIpDocId,
  throttleUidDocId,
  WEB_PURCHASE_THROTTLE_COLLECTION,
} from "../webSubscriptions/purchaseThrottle";
import { grantIdFor, grantRef, newGrantData } from "./grants";

/**
 * The handoff from the app to the checkout page.
 *
 * The app is given a one-time code in a link; the page exchanges it for a checkout pass, which
 * four callables accept in place of a sign-in. A pass buys and does nothing else: it is not a
 * Firebase credential, so neither the rules nor Firebase Auth know it. Both are random and only
 * their hashes are stored, so the documents alone let nobody in. A TTL policy on `expiresAt`
 * clears both collections; deleting a pass document revokes it at once.
 */
export const WEB_HANDOFF_CODES_COLLECTION = "web_handoff_codes";
export const WEB_CHECKOUT_PASSES_COLLECTION = "web_checkout_passes";

export const HANDOFF_CODE_LIFETIME_MS = 2 * 60 * 1000;
export const CHECKOUT_PASS_LIFETIME_MS = 30 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
/** Codes per account. */
export const HANDOFF_CODES_LIMIT: CounterLimit = { count: 30, windowMs: DAY_MS };
/**
 * Failed exchanges per IP. A code cannot be guessed, so this only slows a stranger who tries; it
 * never refuses a valid code, since one mobile carrier address can stand for thousands of buyers.
 */
export const HANDOFF_EXCHANGE_LIMIT: CounterLimit = { count: 300, windowMs: 60 * 60 * 1000 };

/** 32 random bytes in base64url. */
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** What a code or a pass stands for. */
export interface HandoffTarget {
  uid: string;
  campaignId: string;
  /** Null when the campaign has no discount. */
  grantId: string | null;
}

export interface CheckoutPass extends HandoffTarget {
  expiresAt: Date;
}

export const handoffUidDocId = (uid: string): string => `handoff_${throttleUidDocId(uid)}`;
const exchangeIpDocId = (ip: string): string => `handoff_${throttleIpDocId(ip)}`;

function secretRef(db: Firestore, collection: string, secret: string): DocumentReference | undefined {
  if (!SECRET_PATTERN.test(secret)) return undefined;
  return db.collection(collection).doc(crypto.createHash("sha256").update(secret, "utf8").digest("hex"));
}

function newSecret(db: Firestore, collection: string): { secret: string; ref: DocumentReference } {
  const secret = crypto.randomBytes(32).toString("base64url");
  return { secret, ref: secretRef(db, collection, secret)! };
}

function targetFrom(data: DocumentData | undefined, now: Date): CheckoutPass | undefined {
  if (!data || typeof data.uid !== "string" || !data.uid || typeof data.campaignId !== "string") return undefined;
  if (!(data.expiresAt instanceof Timestamp) || data.expiresAt.toMillis() <= now.getTime()) return undefined;
  return {
    uid: data.uid,
    campaignId: data.campaignId,
    grantId: typeof data.grantId === "string" ? data.grantId : null,
    expiresAt: data.expiresAt.toDate(),
  };
}

export type IssueOutcome =
  | { kind: "issued"; code: string; grantId: string | null; grantCreated: boolean }
  | { kind: "account_deleted" }
  | { kind: "too_many" };

/**
 * Stores a code for the account and campaign, with the account's grant, in one transaction.
 *
 * The grant is created when the campaign has an offer and the account has none from it; an
 * existing one is reused whatever its state, so a second tap never renews a discount. Taps and
 * grants are counted after it, except for a test copy: in the transaction, every tap on a busy
 * campaign would wait for every other to write the campaign's document.
 */
export async function issueHandoffCode(
  db: Firestore,
  uid: string,
  campaignId: string,
  campaign: Pick<PublishedCampaign, "offer" | "isTest">,
  now: Date
): Promise<IssueOutcome> {
  const { secret, ref } = newSecret(db, WEB_HANDOFF_CODES_COLLECTION);
  const counterRef = db.collection(WEB_PURCHASE_THROTTLE_COLLECTION).doc(handoffUidDocId(uid));
  const tombstoneRef = db.collection(DELETED_ACCOUNTS_COLLECTION).doc(uid);
  const heldRef = grantRef(db, grantIdFor(campaignId, uid));
  const issued = await db.runTransaction(async (transaction): Promise<IssueOutcome> => {
    const [tombstone, counter, held] = await transaction.getAll(tombstoneRef, counterRef, heldRef);
    if (tombstone.exists) return { kind: "account_deleted" };
    const count = nextCount(readCounter(counter.data()), now.getTime(), HANDOFF_CODES_LIMIT);
    if (!count) return { kind: "too_many" };

    const grantCreated = campaign.offer !== null && !held.exists;
    if (grantCreated) transaction.create(heldRef, newGrantData(campaignId, uid, campaign.isTest, campaign.offer!, now));
    const grantId = grantCreated || held.exists ? heldRef.id : null;
    transaction.create(ref, {
      uid,
      campaignId,
      grantId,
      createdAt: Timestamp.fromDate(now),
      expiresAt: Timestamp.fromMillis(now.getTime() + HANDOFF_CODE_LIFETIME_MS),
      usedAt: null,
    });
    transaction.set(counterRef, counterDocument("uid", count, HANDOFF_CODES_LIMIT.windowMs));
    return { kind: "issued", code: secret, grantId, grantCreated };
  });
  if (issued.kind === "issued" && !campaign.isTest) {
    try {
      await addCampaignStats(db, campaignId, { taps: 1, ...(issued.grantCreated ? { grants: 1 } : {}) });
    } catch (error) {
      functions.logger.error("web_handoff_count_failure", { campaignId, code: safeErrorCode(error) });
    }
  }
  return issued;
}

/** Counts one failed exchange by the caller's IP; false when the address has had its share. No address counts nothing. */
export async function countFailedExchange(db: Firestore, ip: string | undefined, now: Date): Promise<boolean> {
  if (!ip) return true;
  const ref = db.collection(WEB_PURCHASE_THROTTLE_COLLECTION).doc(exchangeIpDocId(ip));
  return db.runTransaction(async (transaction) => {
    const count = nextCount(readCounter((await transaction.get(ref)).data()), now.getTime(), HANDOFF_EXCHANGE_LIMIT);
    if (count) transaction.set(ref, counterDocument("ip", count, HANDOFF_EXCHANGE_LIMIT.windowMs));
    return count !== undefined;
  });
}

/** The account a code stands for while it can still be exchanged, without using it up. */
export async function readHandoffCode(db: Firestore, code: string, now: Date): Promise<HandoffTarget | undefined> {
  const data = (await secretRef(db, WEB_HANDOFF_CODES_COLLECTION, code)?.get())?.data();
  return data?.usedAt === null ? targetFrom(data, now) : undefined;
}

/**
 * Uses a code up and stores the pass it buys, in one transaction, so two exchanges of one code
 * give one pass. Undefined when the code is unknown, used or expired, or its account was deleted.
 */
export async function exchangeHandoffCode(
  db: Firestore,
  code: string,
  now: Date
): Promise<{ pass: string; expiresAt: Date; campaignId: string } | undefined> {
  const codeRef = secretRef(db, WEB_HANDOFF_CODES_COLLECTION, code);
  if (!codeRef) return undefined;
  const { secret, ref } = newSecret(db, WEB_CHECKOUT_PASSES_COLLECTION);
  return db.runTransaction(async (transaction) => {
    const data = (await transaction.get(codeRef)).data();
    const target = data?.usedAt === null ? targetFrom(data, now) : undefined;
    if (!target) return undefined;
    if ((await transaction.get(db.collection(DELETED_ACCOUNTS_COLLECTION).doc(target.uid))).exists) return undefined;
    const { uid, campaignId, grantId } = target;
    const expiresAt = new Date(now.getTime() + CHECKOUT_PASS_LIFETIME_MS);
    transaction.update(codeRef, { usedAt: Timestamp.fromDate(now) });
    transaction.create(ref, { uid, campaignId, grantId, createdAt: Timestamp.fromDate(now), expiresAt: Timestamp.fromDate(expiresAt) });
    return { pass: secret, expiresAt, campaignId };
  });
}

/** What a pass stands for; undefined when it is unknown, revoked or expired. */
export async function readCheckoutPass(db: Firestore, pass: string, now: Date): Promise<CheckoutPass | undefined> {
  return targetFrom((await secretRef(db, WEB_CHECKOUT_PASSES_COLLECTION, pass)?.get())?.data(), now);
}
