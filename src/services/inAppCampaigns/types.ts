import type { Timestamp } from "firebase-admin/firestore";

/** The Remote Config parameter the app reads its campaigns from. */
export const CAMPAIGNS_PARAMETER = "in_app_campaigns";
/** Format version of the payload and of every campaign this server writes. */
export const CAMPAIGN_FORMAT_VERSION = 1;
export const CAMPAIGN_ID_PATTERN = /^[a-z0-9_]{4,48}$/;
/** A test copy lives beside the live one, under the draft id plus this suffix. */
export const TEST_ID_SUFFIX = "_test";
export const DEFAULT_PRIORITY = 50;
export const MAX_CAMPAIGNS = 20;
export const MAX_PAYLOAD_CHARACTERS = 100_000;
export const MAX_TESTERS = 10;
export const TEST_COPY_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * Screens an `open_route` button may open. The app skips a whole campaign whose route its build
 * does not know, so the app, the portal and this list change together.
 */
export const OPEN_ROUTE_ALLOW_LIST: readonly string[] = [
  "DonationPage",
  "PurchasePage",
  "/experience",
  "interests",
  "latestReviews",
  "authorsList",
  "narratorsList",
  "listeningStatsRanking",
  "listeningStatsFinished",
];

export const SUB_AUDIENCES = ["free", "premium", "any"] as const;
export const PLATFORMS = ["android", "ios"] as const;
export const BUILDS = ["store", "direct"] as const;
export const COUNTRY_MODES = ["only", "except"] as const;
export const UNKNOWN_COUNTRY = ["show", "hide"] as const;
export const MAX_COUNTRY_CODES = 100;
export const PLACES = ["direct", "us_app_store", "us_google_play", "elsewhere"] as const;
export const OTHERWISE = ["no_button", "hide"] as const;
export const OFFER_PLANS = ["monthly", "yearly", "lifetime"] as const;

export type OfferPlan = (typeof OFFER_PLANS)[number];

/** A limit on the store account's country (the SIM's on direct builds), never the person's location. */
export interface CampaignCountries {
  mode: (typeof COUNTRY_MODES)[number];
  /** Two-letter, upper case. In the draft's order here; the compile step sorts them. */
  codes: string[];
  /** What a phone does while it has no country. */
  unknown: (typeof UNKNOWN_COUNTRY)[number];
}

export interface CampaignAudience {
  sub: (typeof SUB_AUDIENCES)[number];
  min_hours?: number;
  min_days?: number;
  platforms?: (typeof PLATFORMS)[number][];
  builds?: (typeof BUILDS)[number][];
  min_build?: number;
  max_build?: number;
  countries?: CampaignCountries;
}

export interface CampaignText {
  title: string;
  body: string;
  banner?: string;
}

export type CampaignLook =
  | { type: "popup" | "sheet"; max: number; wait_hours: number }
  | {
      type: "banner";
      return_days: number;
      /** The last days in which the banner says how long is left; 0 is every day, and absent is never. */
      countdown_days?: number;
    };

export type CampaignAction =
  | { type: "open_url" | "open_route"; value: string }
  | { type: "web_offer" | "close" };

export interface CampaignButton {
  label: Record<string, string>;
  action: CampaignAction;
}

export interface CampaignWebOffer {
  places: (typeof PLACES)[number][];
  otherwise: (typeof OTHERWISE)[number];
}

/** One campaign as the app reads it, without `test`, which only the compile step adds. */
export interface Campaign {
  id: string;
  v: number;
  priority: number;
  start?: string;
  end: string;
  audience: CampaignAudience;
  text: Record<string, CampaignText>;
  image?: string;
  looks: CampaignLook[];
  buttons: CampaignButton[];
  web_offer?: CampaignWebOffer;
}

export type PayloadCampaign = Campaign & { test?: string[] };

export interface CampaignPayload {
  v: number;
  campaigns: PayloadCampaign[];
}

/** `inapp_campaign_drafts/{id}`, written by the portal and never trusted unvalidated. */
export interface CampaignDraft {
  name: string;
  campaign: Omit<Campaign, "id" | "v" | "start" | "image" | "web_offer"> & {
    start: string | null;
    image: string | null;
    web_offer: CampaignWebOffer | null;
  };
  offer: null | { percent_off: number; plans: OfferPlan[]; deadline: string };
}

export type CampaignStatus = "live" | "paused" | "ended";

export interface CampaignOffer {
  percentOff: number;
  plans: OfferPlan[];
  deadline: Timestamp;
}

export interface CampaignActor {
  uid: string;
  email: string | null;
}

export interface CampaignDelivery {
  state: "pending" | "delivered" | "failed";
  /** The last template version known to carry this copy; kept while a newer delivery is pending or failed. */
  rcVersion: string | null;
  at: Timestamp | null;
  error: string | null;
}

export interface CampaignStats {
  taps: number;
  grants: number;
  purchases: number;
  revenueCents: number;
}

/** `inapp_campaigns/{id}`: what the server acts on. */
export interface PublishedCampaign {
  name: string;
  status: CampaignStatus;
  isTest: boolean;
  /** The draft this copy was made from. */
  sourceId: string;
  rev: number;
  campaign: Campaign;
  offer: CampaignOffer | null;
  /** Account ids; present on test copies only. */
  testers?: string[];
  grantsRevoked: boolean;
  publishedAt: Timestamp;
  publishedBy: CampaignActor;
  delivery: CampaignDelivery;
  stats: CampaignStats;
}

export interface CampaignProblem {
  /** Dotted path into the draft, with list positions as numbers: `campaign.looks.0.max`. */
  path: string;
  message: string;
}
