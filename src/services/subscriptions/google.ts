import * as functions from "firebase-functions";
import type { androidpublisher_v3 } from "googleapis";
import {
  GOOGLE_PACKAGE_NAME,
  GOOGLE_SUBSCRIPTION_BASE_PLANS,
  GOOGLE_SUBSCRIPTION_PRODUCTS,
} from "../../config/constants";
import {
  GoogleOwnershipIdentity,
  GooglePurchaseMetadata,
  VerifiedSubscription,
} from "../../types/subscriptions";
import {
  sha256Reference,
  timingSafeEqualText,
} from "./crypto";
import { toAlpha2 } from "../../utils/countryCodes";
import { SubscriptionError } from "./errors";
import { normalizeGoogleSubscription } from "./normalization";

const ANDROID_PUBLISHER_SCOPE =
  "https://www.googleapis.com/auth/androidpublisher";
const MAX_PURCHASE_TOKEN_LENGTH = 4096;
const MAX_LINKED_TOKEN_DEPTH = 20;

interface GoogleTokenStatus {
  token: string;
  data: androidpublisher_v3.Schema$SubscriptionPurchaseV2;
}

export interface VoidedPurchasesQuery {
  startTimeMillis?: number;
  endTimeMillis?: number;
  pageToken?: string;
}

/**
 * The three Play Developer API calls this backend makes. One seam, so the
 * integration tests can stand in for Play while everything else runs for real.
 */
export interface PlayApi {
  getSubscription(
    token: string
  ): Promise<androidpublisher_v3.Schema$SubscriptionPurchaseV2>;
  acknowledgeSubscription(productId: string, token: string): Promise<void>;
  listVoidedPurchases(
    query: VoidedPurchasesQuery
  ): Promise<androidpublisher_v3.Schema$VoidedPurchasesListResponse>;
}

let playApi: PlayApi | undefined;

export function getPlayApi(): PlayApi {
  if (!playApi) {
    playApi = googleapisPlayApi();
  }
  return playApi;
}

/** Replaces the Play client. Only the tests call this. */
export function setPlayApi(api: PlayApi | undefined): void {
  playApi = api;
}

function googleapisPlayApi(): PlayApi {
  // Loaded on first use, not with the module: the library is the slowest thing an instance loads
  // at start, and every function's instance imports this file while few ever call Play.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { google } = require("googleapis") as typeof import("googleapis");
  const auth = new google.auth.GoogleAuth({
    scopes: [ANDROID_PUBLISHER_SCOPE],
  });
  const client = google.androidpublisher({ version: "v3", auth });
  return {
    async getSubscription(token) {
      const response = await client.purchases.subscriptionsv2.get({
        packageName: GOOGLE_PACKAGE_NAME,
        token,
      });
      return response.data;
    },
    async acknowledgeSubscription(productId, token) {
      await client.purchases.subscriptions.acknowledge({
        packageName: GOOGLE_PACKAGE_NAME,
        subscriptionId: productId,
        token,
        requestBody: {},
      });
    },
    async listVoidedPurchases(query) {
      try {
        return await listVoidedPurchasesPage(client, query);
      } catch (error) {
        // The mapped error carries no detail, and the pass only sees that.
        functions.logger.warn("google_voided_purchases_api_error", {
          httpStatus: googleHttpStatus(error),
          errorMessage:
            error instanceof Error ? error.message.slice(0, 300) : undefined,
        });
        throw error;
      }
    },
  };
}

async function listVoidedPurchasesPage(
  client: androidpublisher_v3.Androidpublisher,
  query: VoidedPurchasesQuery
): Promise<androidpublisher_v3.Schema$VoidedPurchasesListResponse> {
  const response = await client.purchases.voidedpurchases.list({
        packageName: GOOGLE_PACKAGE_NAME,
        // Subscriptions too; renewals share a token, so entries are told apart by orderId.
        type: 1,
        ...(query.startTimeMillis !== undefined
          ? { startTime: String(query.startTimeMillis) }
          : {}),
        ...(query.endTimeMillis !== undefined
          ? { endTime: String(query.endTimeMillis) }
          : {}),
    ...(query.pageToken ? { token: query.pageToken } : {}),
  });
  return response.data;
}

export async function verifyGoogleSubscription(
  purchaseToken: string,
  expectedAccountBinding?: string,
  eventAt?: Date
): Promise<VerifiedSubscription> {
  validatePurchaseToken(purchaseToken);

  try {
    const statuses: GoogleTokenStatus[] = [];
    const seen = new Set<string>();
    let token: string | undefined = purchaseToken;
    let unqueriedLinkedToken: string | undefined;

    while (token) {
      if (seen.has(token) || statuses.length >= MAX_LINKED_TOKEN_DEPTH) {
        throw invalidStoreData("google-linked-token-chain-invalid");
      }
      seen.add(token);

      try {
        const data = await getPlayApi().getSubscription(token);
        validateGooglePurchase(data, expectedAccountBinding);
        statuses.push({ token, data });
        token = data.linkedPurchaseToken ?? undefined;
      } catch (error) {
        if (statuses.length > 0 && isGoneResponse(error)) {
          unqueriedLinkedToken = token;
          break;
        }
        throw error;
      }
    }

    const current = statuses[0];
    if (!current) {
      throw invalidStoreData("google-subscription-not-found");
    }
    const environment = current.data.testPurchase
      ? "test" as const
      : "production" as const;
    if (
      statuses.some(
        (status) => Boolean(status.data.testPurchase) !==
          Boolean(current.data.testPurchase)
      )
    ) {
      throw invalidStoreData("google-linked-token-environment-mismatch");
    }
    const lineItems = current.data.lineItems ?? [];
    const productId = lineItems[0]?.productId!;
    const expiryTime = latestExpiry(lineItems);
    const autoRenewing = lineItems.every(
      (item) => item.autoRenewingPlan?.autoRenewEnabled === true
    );
    const normalized = normalizeGoogleSubscription({
      productId,
      environment,
      purchaseReference: sha256Reference(current.token),
      expiryTime,
      subscriptionState: current.data.subscriptionState,
      autoRenewing,
      eventAt,
    });
    if (normalized.status === "unknown") {
      throw invalidStoreData("google-subscription-state-unknown");
    }
    // Pricing evidence only: an absent or unknown region never fails a verification.
    const storeCountry = toAlpha2(current.data.regionCode ?? "");
    if (storeCountry) {
      normalized.storeCountry = storeCountry;
    }

    const ownership: GoogleOwnershipIdentity[] = statuses.map(
      (status): GoogleOwnershipIdentity => ({
        platform: "google",
        environment,
        purchaseToken: status.token,
        linkedPurchaseToken:
          status.data.linkedPurchaseToken ?? undefined,
        currentPurchaseToken: current.token,
      })
    );
    if (unqueriedLinkedToken) {
      ownership.push({
        platform: "google",
        environment,
        purchaseToken: unqueriedLinkedToken,
        currentPurchaseToken: current.token,
      });
    }

    return {
      subscription: normalized,
      ownership,
      google: purchaseMetadata(current.data),
    };
  } catch (error) {
    throw mapGoogleError(error);
  }
}

function purchaseMetadata(
  purchase: androidpublisher_v3.Schema$SubscriptionPurchaseV2
): GooglePurchaseMetadata {
  const startTime = purchase.startTime ? new Date(purchase.startTime) : undefined;
  const context = purchase.outOfAppPurchaseContext;
  const metadata: GooglePurchaseMetadata = {
    acknowledgementState: purchase.acknowledgementState ?? undefined,
    subscriptionState: purchase.subscriptionState ?? undefined,
    startTime:
      startTime && Number.isFinite(startTime.getTime()) ? startTime : undefined,
  };
  if (context?.expiredPurchaseToken) {
    metadata.expiredPurchaseToken = context.expiredPurchaseToken;
  }
  const expiredBinding =
    context?.expiredExternalAccountIdentifiers?.obfuscatedExternalAccountId;
  if (expiredBinding) {
    metadata.expiredAccountBinding = expiredBinding;
  }
  return metadata;
}

export function validateGooglePurchase(
  purchase: androidpublisher_v3.Schema$SubscriptionPurchaseV2,
  expectedAccountBinding?: string
): void {
  const lineItems = purchase.lineItems ?? [];
  if (lineItems.length === 0) {
    throw invalidStoreData("google-line-items-missing");
  }
  for (const lineItem of lineItems) {
    const productId = lineItem.productId;
    if (
      !productId ||
      !GOOGLE_SUBSCRIPTION_PRODUCTS.includes(
        productId as (typeof GOOGLE_SUBSCRIPTION_PRODUCTS)[number]
      )
    ) {
      throw invalidStoreData("google-product-not-allowed");
    }
    if (!lineItem.autoRenewingPlan || lineItem.prepaidPlan) {
      throw invalidStoreData("google-product-not-recurring");
    }
    const basePlanId = lineItem.offerDetails?.basePlanId;
    if (
      !basePlanId ||
      !GOOGLE_SUBSCRIPTION_BASE_PLANS.includes(
        basePlanId as (typeof GOOGLE_SUBSCRIPTION_BASE_PLANS)[number]
      )
    ) {
      throw invalidStoreData("google-base-plan-not-allowed");
    }
    if (!lineItem.expiryTime || !Number.isFinite(
      new Date(lineItem.expiryTime).getTime()
    )) {
      throw invalidStoreData("google-expiration-invalid");
    }
  }

  const actualBinding =
    purchase.externalAccountIdentifiers?.obfuscatedExternalAccountId;
  if (
    actualBinding &&
    expectedAccountBinding &&
    !timingSafeEqualText(actualBinding, expectedAccountBinding)
  ) {
    throw new SubscriptionError(
      "account-binding-mismatch",
      "google-account-binding-mismatch",
      "The Google account binding does not match."
    );
  }
}

function latestExpiry(
  lineItems: androidpublisher_v3.Schema$SubscriptionPurchaseLineItem[]
): string {
  return [...lineItems].sort(
    (left, right) =>
      new Date(right.expiryTime!).getTime() -
      new Date(left.expiryTime!).getTime()
  )[0].expiryTime!;
}

function validatePurchaseToken(token: string): void {
  if (
    typeof token !== "string" ||
    token.length < 10 ||
    token.length > MAX_PURCHASE_TOKEN_LENGTH ||
    /\s/.test(token)
  ) {
    throw new SubscriptionError(
      "invalid-input",
      "google-purchase-token-invalid",
      "The Google purchase token is invalid."
    );
  }
}

function invalidStoreData(code: string): SubscriptionError {
  return new SubscriptionError(
    "invalid-store-data",
    code,
    "Google Play store data failed validation."
  );
}

function isGoneResponse(error: unknown): boolean {
  return googleHttpStatus(error) === 410;
}

export function mapGoogleError(error: unknown): SubscriptionError {
  if (error instanceof SubscriptionError) {
    return error;
  }
  const status = googleHttpStatus(error);
  if (status === 429 || (status !== undefined && status >= 500)) {
    return new SubscriptionError(
      "store-unavailable",
      "google-api-unavailable",
      "The Google Play API is temporarily unavailable.",
      true
    );
  }
  if (status === 401 || status === 403) {
    return new SubscriptionError(
      "configuration",
      "google-api-permission-denied",
      "Google Play API access is not configured."
    );
  }
  return invalidStoreData("google-api-rejected");
}

/** The HTTP status behind a googleapis error, if it carries one. */
export function googleHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const value = error as {
    code?: unknown;
    response?: { status?: unknown };
  };
  const status = value.response?.status ?? value.code;
  return typeof status === "number" ? status : undefined;
}
