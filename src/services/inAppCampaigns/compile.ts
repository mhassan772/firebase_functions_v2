import { createHash } from "node:crypto";
import {
  Campaign,
  CAMPAIGN_FORMAT_VERSION,
  CampaignPayload,
  MAX_CAMPAIGNS,
  MAX_PAYLOAD_CHARACTERS,
  PayloadCampaign,
  PublishedCampaign,
  TEST_COPY_LIFETIME_MS,
  TEST_ID_SUFFIX,
} from "./types";

/** The parts of a published copy the Remote Config value depends on. */
export type CompilableCampaign = Pick<PublishedCampaign, "status" | "isTest" | "campaign" | "testers">;

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

/** A `test` entry: the value is public, so it names a tester only by a short hash of the account id. */
export function testerHash(uid: string): string {
  return createHash("sha256").update(uid, "utf8").digest("hex").slice(0, 16);
}

/** The campaigns phones should have at `nowMs`: live, not past their end, highest priority first, then by id. */
export function compilePayload(copies: Iterable<CompilableCampaign>, nowMs: number): CampaignPayload {
  const campaigns = [...copies]
    .filter((copy) => copy.status === "live" && Date.parse(copy.campaign.end) > nowMs)
    .map(toPayloadCampaign)
    .sort((a, b) => b.priority - a.priority || (a.id < b.id ? -1 : 1));
  return { v: CAMPAIGN_FORMAT_VERSION, campaigns };
}

/** The Remote Config value for `copies`. Throws `PayloadTooLargeError` over either limit. */
export function compileValue(copies: Iterable<CompilableCampaign>, nowMs: number): string {
  const payload = compilePayload(copies, nowMs);
  if (payload.campaigns.length > MAX_CAMPAIGNS) {
    throw new PayloadTooLargeError(`${payload.campaigns.length} campaigns would be live; the limit is ${MAX_CAMPAIGNS}.`);
  }
  const value = JSON.stringify(payload);
  if (value.length > MAX_PAYLOAD_CHARACTERS) {
    throw new PayloadTooLargeError(`The live campaigns take ${value.length} characters; the limit is ${MAX_PAYLOAD_CHARACTERS}.`);
  }
  return value;
}

/**
 * The test copy of a campaign: its own id, an end within a day, and no `start`, since a campaign
 * scheduled for later could otherwise never be seen in its test.
 */
export function toTestCampaign(campaign: Campaign, nowMs: number): Campaign {
  const { start: _start, ...rest } = campaign;
  const latestEndMs = nowMs + TEST_COPY_LIFETIME_MS;
  const end =
    Date.parse(campaign.end) <= latestEndMs ? campaign.end : `${new Date(latestEndMs).toISOString().slice(0, 19)}Z`;
  return { ...rest, id: `${campaign.id}${TEST_ID_SUFFIX}`, end };
}

function toPayloadCampaign(copy: CompilableCampaign): PayloadCampaign {
  const campaign = withSortedCountries(copy.campaign);
  if (!copy.isTest) return campaign;
  // An empty list would still hide the copy from everyone; a missing one would show it to everyone.
  return { ...campaign, test: (copy.testers ?? []).map(testerHash) };
}

/** Country codes in ascending order, whatever order the draft held. */
function withSortedCountries(campaign: Campaign): Campaign {
  const { countries } = campaign.audience;
  if (!countries) return campaign;
  return { ...campaign, audience: { ...campaign.audience, countries: { ...countries, codes: [...countries.codes].sort() } } };
}
