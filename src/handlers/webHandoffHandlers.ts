import * as crypto from "crypto";
import { Firestore } from "firebase-admin/firestore";
import * as functions from "firebase-functions";
import { CAMPAIGN_ID_PATTERN, PublishedCampaign, readPublishedCampaign } from "../services/inAppCampaigns";
import {
  countFailedExchange,
  exchangeHandoffCode,
  HANDOFF_CODE_LIFETIME_MS,
  issueHandoffCode,
  readHandoffCode,
} from "../services/webOffers";
import { hasAppCheck, reasonOf, refusal, requireCaller } from "../utils/callableAuth";
import { accountInForce } from "./webBuyer";
import {
  assertNotDeleted,
  callerIp,
  invalidRequest,
  logWebInfo,
  openWebGate,
  readRequestObject,
  requiredString,
  requireVerifiedEmail,
  throttled,
  toWebCallableError,
  WebCallableDeps,
  WebCallerContext,
} from "./webCallableCommon";

export interface WebHandoffDeps extends Pick<WebCallableDeps, "auth" | "now" | "gateway"> {
  firestore: Firestore;
  isPremium: (uid: string, nowMs: number) => Promise<boolean>;
  /** Lifetime listening, or 0. */
  listenedSeconds: (uid: string) => Promise<number>;
  /** Origin of the accounts page, without a trailing slash. */
  accountsOrigin: string;
}

export interface StartWebHandoffResult {
  url: string;
  expiresInSeconds: number;
}

const campaignUnavailable = () => refusal("failed-precondition", "This offer has ended.", "campaign_unavailable");
const notEligible = () => refusal("permission-denied", "This offer is not available for this account.", "not_eligible");
const accountUnavailable = () => refusal("failed-precondition", "This offer is not available for this account.", "account_unavailable");
const codeInvalid = () => refusal("failed-precondition", "The link expired. Open the offer in the app again.", "code_invalid");

/**
 * Turns a tap on a campaign's web offer into a link the browser can check out with, as this
 * account. The app has already applied the campaign's audience and dates; everything the server
 * knows is checked again, since the campaign on the phone can be hours old.
 */
export async function handleStartWebHandoff(data: unknown, context: WebCallerContext, deps: WebHandoffDeps): Promise<StartWebHandoffResult> {
  const event = "web_handoff_start";
  const operationId = crypto.randomUUID();
  const state = { stage: "validate" };
  try {
    const uid = requireCaller(context, { allowAnonymous: false, withReason: true });
    const request = readRequestObject(data, ["campaignId"]);
    const campaignId = requiredString(request.campaignId, CAMPAIGN_ID_PATTERN);
    state.stage = "account";
    await requireAccount(context, uid, deps);

    state.stage = "campaign";
    const now = deps.now();
    const campaign = await readPublishedCampaign(deps.firestore, campaignId);
    if (!campaign || !hasLiveWebOffer(campaign, now)) throw campaignUnavailable();
    await requireSales(uid, deps);
    state.stage = "audience";
    if (!(await isEligible(campaign, uid, now, deps))) throw notEligible();

    state.stage = "issue";
    const issued = await issueHandoffCode(deps.firestore, uid, campaignId, campaign, now);
    if (issued.kind === "account_deleted") throw accountUnavailable();
    if (issued.kind === "too_many") throw refusal("resource-exhausted", "Too many attempts. Try again tomorrow.", "too_many_requests");
    logWebInfo(`${event}_success`, operationId, {
      uid,
      campaignId,
      isTest: campaign.isTest,
      grantId: issued.grantId,
      grantCreated: issued.grantCreated,
      appCheck: hasAppCheck(context),
    });
    // In the fragment, which browsers never send to a server, so the code reaches no access log.
    return { url: `${deps.accountsOrigin}/subscribe#h=${issued.code}`, expiresInSeconds: HANDOFF_CODE_LIFETIME_MS / 1000 };
  } catch (error) {
    throw toWebCallableError(event, operationId, state.stage, error);
  }
}

/** The purchase callables' own account checks, answered with the one reason the app knows. */
async function requireAccount(context: WebCallerContext, uid: string, deps: WebHandoffDeps): Promise<void> {
  try {
    requireVerifiedEmail(context);
    await assertNotDeleted(deps.firestore, uid);
  } catch (error) {
    if (error instanceof functions.https.HttpsError && reasonOf(error)) throw accountUnavailable();
    throw error;
  }
}

/** The purchase callables' own sales gate: a link the page could only answer with "not available" is not given out. */
async function requireSales(uid: string, deps: WebHandoffDeps): Promise<void> {
  try {
    await openWebGate(uid, deps, { sales: true });
  } catch (error) {
    if (error instanceof functions.https.HttpsError && reasonOf(error) === "sales_disabled") throw campaignUnavailable();
    throw error;
  }
}

function hasLiveWebOffer({ status, campaign }: PublishedCampaign, now: Date): boolean {
  const { start, end, web_offer: webOffer } = campaign;
  const nowMs = now.getTime();
  return status === "live" && webOffer !== undefined && Date.parse(end) > nowMs && (start === undefined || Date.parse(start) <= nowMs);
}

/** The parts of the audience the server can judge; the rest (platform, build, days, countries) only the app knows. */
async function isEligible({ isTest, testers, campaign }: PublishedCampaign, uid: string, now: Date, deps: WebHandoffDeps): Promise<boolean> {
  if (isTest && !testers?.includes(uid)) return false;
  const { sub, min_hours: minHours } = campaign.audience;
  if (sub !== "any" && (await deps.isPremium(uid, now.getTime())) !== (sub === "premium")) return false;
  return !minHours || (await deps.listenedSeconds(uid)) >= minHours * 3600;
}

export interface ExchangeWebHandoffResult {
  pass: string;
  /** Milliseconds. */
  expiresAt: number;
  /** The account the page is buying for, to show the buyer. */
  email: string;
  campaignId: string;
}

/**
 * Exchanges a link's one-time code for a checkout pass. Open to anyone: the code is the credential.
 * Only a code that fails counts against the caller's address, so a valid one always works.
 */
export async function handleExchangeWebHandoff(
  data: unknown,
  context: WebCallerContext,
  deps: Pick<WebHandoffDeps, "firestore" | "auth" | "now">
): Promise<ExchangeWebHandoffResult> {
  const event = "web_handoff_exchange";
  const operationId = crypto.randomUUID();
  const state = { stage: "validate" };
  try {
    const { code } = readRequestObject(data, ["code"]);
    if (typeof code !== "string") throw invalidRequest();
    const now = deps.now();
    const failed = async () => ((await countFailedExchange(deps.firestore, callerIp(context), now)) ? codeInvalid() : throttled("ip_hour"));
    state.stage = "account";
    const target = await readHandoffCode(deps.firestore, code, now);
    // Before the code is used up, so a failure to read the account leaves the link working.
    const user = target && (await accountInForce(deps, target.uid));
    if (!user) throw await failed();
    state.stage = "exchange";
    const exchanged = await exchangeHandoffCode(deps.firestore, code, now);
    if (!exchanged) throw await failed();
    logWebInfo(`${event}_success`, operationId, { uid: target!.uid, campaignId: exchanged.campaignId });
    return {
      pass: exchanged.pass,
      expiresAt: exchanged.expiresAt.getTime(),
      email: user.email ?? "",
      campaignId: exchanged.campaignId,
    };
  } catch (error) {
    throw toWebCallableError(event, operationId, state.stage, error);
  }
}
