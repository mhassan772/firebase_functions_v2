import * as functions from "firebase-functions";
import { Firestore, Timestamp } from "firebase-admin/firestore";
import { admin } from "../config/admin";
import {
  CAMPAIGN_ID_PATTERN,
  CampaignActor,
  CampaignDelivery,
  CampaignProblem,
  CampaignStateError,
  CampaignStatus,
  deliverCampaigns,
  EmulatorRemoteConfigGateway,
  LiveRemoteConfigGateway,
  MAX_TESTERS,
  PayloadTooLargeError,
  PublishedCampaign,
  readDraft,
  readPublishedCampaign,
  RemoteConfigGateway,
  TEST_ID_SUFFIX,
  toTestCampaign,
  usesEmulatorRemoteConfig,
  validateDraft,
  writeRevision,
  writeStatus,
} from "../services/inAppCampaigns";
import { asCallableError, isCallerRefusal, safeErrorCode } from "../services/subscriptions/errors";
import { PORTAL_ADMIN_ROLE, requirePortalRole } from "../utils/adminRole";
import { errorCodeOf, requireCaller } from "../utils/callableAuth";

const ACTIONS = ["publish", "test", "pause", "resume", "end", "sync"] as const;
type CampaignsAction = (typeof ACTIONS)[number];

const STATUS_AFTER: Record<"pause" | "resume" | "end", CampaignStatus> = { pause: "paused", resume: "live", end: "ended" };

export interface InAppCampaignsRequest {
  action: CampaignsAction;
  /** Empty for a `sync` that names no campaign. */
  id: string;
  /** Emails, for `test` only. */
  testers: string[];
  /** For `end` only. */
  revokeGrants: boolean;
  /** For `publish` and `test`: the draft's `updatedAt`, in milliseconds, as the admin confirmed it. */
  expectedDraftUpdatedAt?: number;
}

export interface DeliveryReply extends Omit<CampaignDelivery, "at"> {
  /** Milliseconds. */
  at: number | null;
}

export interface CampaignReply {
  id: string;
  status: CampaignStatus;
  rev: number;
  isTest: boolean;
  delivery: DeliveryReply;
}

export interface InAppCampaignsReply {
  ok: true;
  /** Null only for a `sync` whose id names no published copy. */
  campaign: CampaignReply | null;
  /** The outcome of this delivery; for `sync`, which is not about one campaign. */
  delivery: DeliveryReply;
}

export interface InAppCampaignsDeps {
  db: () => Firestore;
  remoteConfig: () => RemoteConfigGateway;
  requireAdmin: (uid: string) => Promise<void>;
  /** The account id behind an email, or null when there is none. */
  findUidByEmail: (email: string) => Promise<string | null>;
  now: () => number;
}

export function parseInAppCampaignsRequest(data: unknown): InAppCampaignsRequest {
  const body = (data ?? {}) as Record<string, unknown>;
  const action = body.action as CampaignsAction;
  if (!ACTIONS.includes(action)) {
    throw refuse("invalid-argument", "invalid_request", `action must be one of: ${ACTIONS.join(", ")}.`);
  }
  const hasId = typeof body.id === "string" && CAMPAIGN_ID_PATTERN.test(body.id);
  if (!hasId && action !== "sync") {
    throw refuse("invalid-argument", "invalid_request", "id must be 4 to 48 characters of a-z, 0-9 and _.");
  }
  if (body.revokeGrants !== undefined && typeof body.revokeGrants !== "boolean") {
    throw refuse("invalid-argument", "invalid_request", "revokeGrants must be true or false.");
  }
  // The callable SDK sends an `undefined` value as `null`, so both mean it was not given.
  const expected = action === "publish" || action === "test" ? body.expectedDraftUpdatedAt ?? undefined : undefined;
  if (expected !== undefined && !Number.isSafeInteger(expected)) {
    throw refuse("invalid-argument", "invalid_request", "expectedDraftUpdatedAt must be milliseconds.");
  }
  return {
    action,
    id: hasId ? (body.id as string) : "",
    testers: action === "test" ? parseTesters(body.testers) : [],
    revokeGrants: action === "end" && body.revokeGrants === true,
    ...(expected === undefined ? {} : { expectedDraftUpdatedAt: expected as number }),
  };
}

function parseTesters(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((email) => typeof email !== "string" || !email.trim())) {
    throw refuse("invalid-argument", "invalid_request", "testers must be a list of emails.");
  }
  const emails = [...new Set(value.map((email: string) => email.trim().toLowerCase()))];
  if (emails.length > MAX_TESTERS) {
    throw refuse("invalid-argument", "too_many_testers", `A test takes at most ${MAX_TESTERS} testers.`);
  }
  return emails;
}

/**
 * Publishes, tests, pauses, resumes and ends the app's campaigns for the admin portal.
 *
 * Every action writes the published copy first and then delivers it to phones through Remote
 * Config. The server acts on the published copy, so a stop holds at once even when its delivery
 * fails; a failed delivery is part of a normal reply, and `sync` or any later action repairs it.
 */
export function createInAppCampaignsHandler(deps: InAppCampaignsDeps) {
  /** The status change or new revision an action asks for, saved; null for `sync`, which saves nothing. */
  const save = async (request: InAppCampaignsRequest, by: CampaignActor): Promise<string | null> => {
    const { action, id } = request;
    if (action === "sync") return null;
    if (action === "publish" || action === "test") return saveRevision(request, action === "test", by);
    await writeStatus(deps.db(), id, STATUS_AFTER[action], request.revokeGrants, deps.now());
    return id;
  };

  const saveRevision = async (request: InAppCampaignsRequest, isTest: boolean, by: CampaignActor): Promise<string> => {
    const { id, testers, expectedDraftUpdatedAt: expected } = request;
    const db = deps.db();
    const draft = await readDraft(db, id);
    if (draft === undefined) throw refuse("not-found", "not_found", "This campaign has no draft.");
    // This same read is what gets published, so nothing saved after the check can slip in.
    if (expected !== undefined && draftUpdatedAt(draft) !== expected) {
      throw refuse("failed-precondition", "draft_changed", "The draft changed after it was confirmed. Review it and try again.");
    }
    const nowMs = deps.now();
    const { problems, value } = validateDraft(id, draft, nowMs);
    if (!value) throw invalidCampaign(problems);
    const campaign = isTest ? toTestCampaign(value.campaign, nowMs) : value.campaign;
    if (!CAMPAIGN_ID_PATTERN.test(campaign.id)) {
      throw invalidCampaign([{ path: "id", message: `Too long to test: the test copy adds ${TEST_ID_SUFFIX}.` }]);
    }
    const { name, offer } = value;
    await writeRevision(
      db,
      {
        name,
        campaign,
        offer: offer && { percentOff: offer.percentOff, plans: offer.plans, deadline: Timestamp.fromMillis(offer.deadlineMs) },
        sourceId: id,
        testers: isTest ? await resolveTesters(testers) : null,
        by,
      },
      nowMs
    );
    return campaign.id;
  };

  const resolveTesters = async (emails: string[]): Promise<string[]> => {
    const uids = await Promise.all(emails.map((email) => deps.findUidByEmail(email)));
    const missing = uids.indexOf(null);
    if (missing >= 0) {
      const email = emails[missing];
      throw refuse("not-found", "tester_not_found", `No account uses ${email}.`, { email });
    }
    return [...new Set(uids as string[])];
  };

  return async (data: unknown, context: functions.https.CallableContext): Promise<InAppCampaignsReply> => {
    const uid = requireCaller(context, { allowAnonymous: false });
    const by: CampaignActor = { uid, email: context.auth?.token?.email ?? null };
    let logged: Record<string, unknown> = { uid };
    try {
      await deps.requireAdmin(uid);
      const request = parseInAppCampaignsRequest(data);
      const { action } = request;
      logged = { uid, action, id: request.id };
      functions.logger.info("in_app_campaigns_start", logged);

      const savedId = await save(request, by);
      const id = savedId ?? request.id;
      const description = `In-app campaigns: ${action}${savedId ? ` ${savedId}` : ""} by ${by.email ?? uid}`;
      const outcome = await deliverCampaigns(deps.db(), deps.remoteConfig(), description, deps.now);
      const copy = id ? await readPublishedCampaign(deps.db(), id) : null;

      const result = { ...logged, delivery: outcome.state, rcVersion: outcome.rcVersion, rev: copy?.rev ?? null };
      if (outcome.state === "failed") {
        functions.logger.error("in_app_campaigns_delivery_failed", { ...result, error: outcome.error });
      } else {
        functions.logger.info("in_app_campaigns_done", result);
      }
      return { ok: true, campaign: copy && campaignReply(id, copy, outcome), delivery: deliveryReply(outcome) };
    } catch (error) {
      const refused = asRefusal(error);
      if (isCallerRefusal(refused) || refused.code === "not-found" || refused.code === "permission-denied") {
        functions.logger.warn("in_app_campaigns_refused", { ...logged, code: safeErrorCode(refused) });
      } else {
        functions.logger.error("in_app_campaigns_failed", { ...logged, code: errorCodeOf(error) ?? null, error: String(error) });
      }
      throw refused;
    }
  };
}

/** The reply carries this delivery's outcome, not the stored one, which a failed `sync` leaves as it was. */
function campaignReply(id: string, copy: PublishedCampaign, outcome: CampaignDelivery): CampaignReply {
  return { id, status: copy.status, rev: copy.rev, isTest: copy.isTest, delivery: deliveryReply(outcome) };
}

function deliveryReply({ state, rcVersion, at, error }: CampaignDelivery): DeliveryReply {
  return { state, rcVersion, at: at?.toMillis() ?? null, error };
}

function draftUpdatedAt(draft: unknown): number | undefined {
  const { updatedAt } = draft as { updatedAt?: unknown };
  return updatedAt instanceof Timestamp ? updatedAt.toMillis() : undefined;
}

function refuse(status: functions.https.FunctionsErrorCode, code: string, message: string, extra: Record<string, unknown> = {}) {
  return new functions.https.HttpsError(status, message, { code, ...extra });
}

function invalidCampaign(problems: CampaignProblem[]) {
  return refuse("invalid-argument", "invalid_campaign", "The campaign cannot be published yet.", { problems });
}

function asRefusal(error: unknown): functions.https.HttpsError {
  if (error instanceof PayloadTooLargeError) return refuse("failed-precondition", "payload_too_large", error.message);
  if (error instanceof CampaignStateError) {
    switch (error.code) {
      case "not_found":
        return refuse("not-found", "not_found", error.message);
      case "invalid_status":
        return refuse("failed-precondition", "invalid_status", error.message);
      case "grants_revoked":
        return invalidCampaign([{ path: "offer", message: error.message }]);
    }
  }
  if (error instanceof functions.https.HttpsError) return error;
  if (error instanceof Error && error.name === "SubscriptionError") return asCallableError(error);
  return new functions.https.HttpsError("internal", "The campaign action failed. Try again.");
}

const db = () => admin.firestore();
const remoteConfig: RemoteConfigGateway = usesEmulatorRemoteConfig()
  ? new EmulatorRemoteConfigGateway(db)
  : new LiveRemoteConfigGateway(() => admin.remoteConfig());

export const handleAdminInAppCampaigns = createInAppCampaignsHandler({
  db,
  remoteConfig: () => remoteConfig,
  requireAdmin: async (uid) => {
    await requirePortalRole(uid, PORTAL_ADMIN_ROLE);
  },
  findUidByEmail: async (email) => {
    try {
      return (await admin.auth().getUserByEmail(email)).uid;
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === "auth/user-not-found" || code === "auth/invalid-email") return null;
      throw error;
    }
  },
  now: Date.now,
});
