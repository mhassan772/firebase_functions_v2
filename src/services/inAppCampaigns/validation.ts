import { ALPHA2_CODES } from "../../utils/countryCodes";
import {
  BUILDS,
  Campaign,
  CAMPAIGN_FORMAT_VERSION,
  CAMPAIGN_ID_PATTERN,
  CampaignAction,
  CampaignAudience,
  CampaignButton,
  CampaignCountries,
  CampaignLook,
  CampaignProblem,
  CampaignText,
  CampaignWebOffer,
  COUNTRY_MODES,
  DEFAULT_PRIORITY,
  MAX_COUNTRY_CODES,
  OFFER_PLANS,
  OfferPlan,
  OPEN_ROUTE_ALLOW_LIST,
  OTHERWISE,
  PLACES,
  PLATFORMS,
  SUB_AUDIENCES,
  TEST_ID_SUFFIX,
  UNKNOWN_COUNTRY,
} from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;
const OFFER_DEADLINE_AFTER_END_MS = 30 * DAY_MS;
const UTC_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const LANGUAGE_PATTERN = /^[a-z]{2}$/;

/**
 * Hosts of the accounts site, which only a `web_offer` button may lead to, so that every purchase
 * passes its place check. The last two are the same site on Firebase Hosting's own names.
 */
const ACCOUNTS_HOSTS = ["accounts.mantooq.com", "mantooq-accounts.web.app", "mantooq-accounts.firebaseapp.com"];

export interface ValidatedOffer {
  percentOff: number;
  plans: OfferPlan[];
  deadlineMs: number;
}

export interface ValidatedDraft {
  name: string;
  campaign: Campaign;
  offer: ValidatedOffer | null;
}

export type DraftValidation =
  | { problems: []; value: ValidatedDraft }
  | { problems: CampaignProblem[]; value: null };

type Fields = Record<string, unknown>;

/** Milliseconds of an ISO 8601 UTC date such as `2027-01-10T23:59:59Z`, or null. */
export function parseUtcDate(value: unknown): number | null {
  if (typeof value !== "string" || !UTC_DATE_PATTERN.test(value)) return null;
  const ms = Date.parse(value);
  // Date.parse rolls 30 February over to March; the round trip refuses it.
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19) ? ms : null;
}

/**
 * Checks a portal draft against every rule of the payload and of publishing, and returns the
 * campaign in payload form.
 *
 * All problems are collected rather than the first. Keys the format does not define are left out
 * of the result, except inside `audience`, `web_offer` and `offer`, where an unknown limit must
 * not be dropped silently and is a problem.
 */
export function validateDraft(id: string, draft: unknown, nowMs: number): DraftValidation {
  const check = new Checker();
  if (!CAMPAIGN_ID_PATTERN.test(id)) {
    check.fail("id", "Must be 4 to 48 characters of a-z, 0-9 and _.");
  } else if (id.endsWith(TEST_ID_SUFFIX)) {
    check.fail("id", `Must not end with ${TEST_ID_SUFFIX}, which is kept for test copies.`);
  }

  const root = check.object(draft, "") ?? {};
  const name = check.text(root.name, "name", 80);
  const source = check.object(root.campaign, "campaign");
  if (!source) return { problems: check.problems, value: null };

  const priority = source.priority === undefined ? DEFAULT_PRIORITY : check.int(source.priority, "campaign.priority", 0, 100);
  const startMs = isAbsent(source.start) ? null : check.date(source.start, "campaign.start");
  const endMs = check.date(source.end, "campaign.end");
  if (endMs !== null && endMs <= nowMs) check.fail("campaign.end", "Must be in the future.");
  if (startMs !== null && endMs !== null && startMs >= endMs) check.fail("campaign.start", "Must be before the end.");

  const audience = readAudience(check, source.audience);
  const looks = readLooks(check, source.looks);
  const text = readText(check, source.text, looks.some((look) => look.type === "banner"));
  if (!isAbsent(source.image)) check.httpsUrl(source.image, "campaign.image");
  const buttons = readButtons(check, source.buttons);
  const sellsOffer = buttons.some((button) => button.action.type === "web_offer");
  const webOffer = readWebOffer(check, source.web_offer, sellsOffer);
  const countsDown = looks.some((look) => look.type === "banner" && look.countdown_days !== undefined);
  const offer = readOffer(check, root.offer, sellsOffer, nowMs, endMs, countsDown);

  if (check.problems.length > 0) return { problems: check.problems, value: null };
  const campaign: Campaign = {
    id,
    v: CAMPAIGN_FORMAT_VERSION,
    priority,
    ...(startMs === null ? {} : { start: source.start as string }),
    end: source.end as string,
    audience,
    text,
    ...(isAbsent(source.image) ? {} : { image: source.image as string }),
    looks,
    buttons,
    ...(webOffer ? { web_offer: webOffer } : {}),
  };
  return { problems: [], value: { name, campaign, offer } };
}

function readAudience(check: Checker, value: unknown): CampaignAudience {
  const path = "campaign.audience";
  const source = check.object(value, path);
  if (!source) return { sub: "any" };
  check.knownKeys(source, path, ["sub", "min_hours", "min_days", "platforms", "builds", "min_build", "max_build", "countries"]);
  const audience: CampaignAudience = { sub: check.oneOf(source.sub, `${path}.sub`, SUB_AUDIENCES) };
  if (source.min_hours !== undefined) audience.min_hours = check.int(source.min_hours, `${path}.min_hours`, 0);
  if (source.min_days !== undefined) audience.min_days = check.int(source.min_days, `${path}.min_days`, 0);
  if (source.platforms !== undefined) audience.platforms = check.subset(source.platforms, `${path}.platforms`, PLATFORMS);
  if (source.builds !== undefined) audience.builds = check.subset(source.builds, `${path}.builds`, BUILDS);
  if (source.min_build !== undefined) audience.min_build = check.int(source.min_build, `${path}.min_build`, 0);
  if (source.max_build !== undefined) audience.max_build = check.int(source.max_build, `${path}.max_build`, 0);
  if (audience.min_build !== undefined && audience.max_build !== undefined && audience.min_build > audience.max_build) {
    check.fail(`${path}.max_build`, "Must not be below min_build.");
  }
  if (source.countries !== undefined) {
    const countries = readCountries(check, source.countries, `${path}.countries`);
    if (countries) audience.countries = countries;
  }
  return audience;
}

function readCountries(check: Checker, value: unknown, path: string): CampaignCountries | null {
  const source = check.object(value, path);
  if (!source) return null;
  check.knownKeys(source, path, ["mode", "codes", "unknown"]);
  return {
    mode: check.oneOf(source.mode, `${path}.mode`, COUNTRY_MODES),
    codes: check.countryCodes(source.codes, `${path}.codes`),
    unknown: check.oneOf(source.unknown, `${path}.unknown`, UNKNOWN_COUNTRY),
  };
}

function readText(check: Checker, value: unknown, hasBanner: boolean): Record<string, CampaignText> {
  const path = "campaign.text";
  const text: Record<string, CampaignText> = {};
  for (const [language, entry] of check.languages(value, path)) {
    const at = `${path}.${language}`;
    const source = check.object(entry, at);
    if (!source) continue;
    text[language] = { title: check.text(source.title, `${at}.title`, 80), body: check.text(source.body, `${at}.body`, 400) };
    if (source.banner !== undefined) {
      text[language].banner = check.text(source.banner, `${at}.banner`, 60);
    } else if (hasBanner) {
      check.fail(`${at}.banner`, "Required when the campaign has a banner.");
    }
  }
  return text;
}

function readLooks(check: Checker, value: unknown): CampaignLook[] {
  const path = "campaign.looks";
  const looks: CampaignLook[] = [];
  const seen = new Set<string>();
  check.list(value, path, 1, 3).forEach((entry, index) => {
    const at = `${path}.${index}`;
    const source = check.object(entry, at);
    if (!source) return;
    const type = source.type;
    if (type !== "popup" && type !== "sheet" && type !== "banner") {
      check.fail(`${at}.type`, "Must be one of: popup, sheet, banner.");
      return;
    }
    if (seen.has(type)) check.fail(`${at}.type`, `Only one ${type} is allowed.`);
    seen.add(type);
    looks.push(
      type === "banner"
        ? {
            type,
            return_days: check.int(source.return_days, `${at}.return_days`, 0, 90),
            ...(isAbsent(source.countdown_days)
              ? {}
              : { countdown_days: check.int(source.countdown_days, `${at}.countdown_days`, 0, 90) }),
          }
        : {
            type,
            max: check.int(source.max, `${at}.max`, 1, 20),
            wait_hours: check.int(source.wait_hours, `${at}.wait_hours`, 0, 720),
          }
    );
  });
  return looks;
}

function readButtons(check: Checker, value: unknown): CampaignButton[] {
  const path = "campaign.buttons";
  const buttons: CampaignButton[] = [];
  check.list(value, path, 1, 2).forEach((entry, index) => {
    const at = `${path}.${index}`;
    const source = check.object(entry, at);
    if (!source) return;
    const label: Record<string, string> = {};
    for (const [language, wording] of check.languages(source.label, `${at}.label`)) {
      label[language] = check.text(wording, `${at}.label.${language}`, 30);
    }
    const action = readAction(check, source.action, `${at}.action`);
    if (action) buttons.push({ label, action });
  });
  return buttons;
}

function readAction(check: Checker, value: unknown, path: string): CampaignAction | null {
  const source = check.object(value, path);
  if (!source) return null;
  switch (source.type) {
    case "web_offer":
    case "close":
      return { type: source.type };
    case "open_route":
      if (typeof source.value !== "string" || !OPEN_ROUTE_ALLOW_LIST.includes(source.value)) {
        check.fail(`${path}.value`, `Must be one of: ${OPEN_ROUTE_ALLOW_LIST.join(", ")}.`);
        return null;
      }
      return { type: "open_route", value: source.value };
    case "open_url": {
      const url = check.httpsUrl(source.value, `${path}.value`);
      if (!url) return null;
      if (ACCOUNTS_HOSTS.includes(url.hostname.replace(/\.+$/, ""))) {
        check.fail(`${path}.value`, "May not point to the accounts site; use a web_offer button instead.");
      }
      return { type: "open_url", value: source.value as string };
    }
    default:
      check.fail(`${path}.type`, "Must be one of: open_url, open_route, web_offer, close.");
      return null;
  }
}

function readWebOffer(check: Checker, value: unknown, sellsOffer: boolean): CampaignWebOffer | null {
  const path = "campaign.web_offer";
  if (isAbsent(value)) {
    if (sellsOffer) check.fail(path, "Required when a button's action is web_offer.");
    return null;
  }
  if (!sellsOffer) check.fail(path, "Must be absent when no button's action is web_offer.");
  const source = check.object(value, path);
  if (!source) return null;
  check.knownKeys(source, path, ["places", "otherwise"]);
  return {
    places: check.subset(source.places, `${path}.places`, PLACES),
    otherwise: check.oneOf(source.otherwise, `${path}.otherwise`, OTHERWISE),
  };
}

function readOffer(
  check: Checker,
  value: unknown,
  sellsOffer: boolean,
  nowMs: number,
  endMs: number | null,
  countsDown: boolean
): ValidatedOffer | null {
  if (isAbsent(value)) return null;
  if (!sellsOffer) check.fail("offer", "Needs a button whose action is web_offer.");
  const source = check.object(value, "offer");
  if (!source) return null;
  check.knownKeys(source, "offer", ["percent_off", "plans", "deadline"]);
  const percentOff = check.int(source.percent_off, "offer.percent_off", 1, 90);
  const plans = check.subset(source.plans, "offer.plans", OFFER_PLANS);
  const deadlineMs = check.date(source.deadline, "offer.deadline");
  if (deadlineMs === null) return null;
  if (deadlineMs <= nowMs) {
    check.fail("offer.deadline", "Must be in the future.");
  } else if (endMs !== null && deadlineMs < endMs) {
    // Phones would go on showing a discount nobody can get any more.
    check.fail("offer.deadline", "Must not be before the campaign ends.");
  } else if (endMs !== null && deadlineMs > endMs + OFFER_DEADLINE_AFTER_END_MS) {
    check.fail("offer.deadline", "Must not be more than 30 days after the campaign ends.");
  } else if (countsDown && endMs !== null && deadlineMs !== endMs) {
    // The banner counts down to the campaign's end, so a discount that lasted longer would make it untrue.
    check.fail("offer.deadline", "Must be the campaign's end while the banner counts down to it.");
  }
  return { percentOff, plans, deadlineMs };
}

const isAbsent = (value: unknown): value is null | undefined => value === null || value === undefined;

/** Collects problems; each reader returns a stand-in value after a failure, which is never published. */
class Checker {
  readonly problems: CampaignProblem[] = [];

  fail(path: string, message: string): void {
    this.problems.push({ path, message });
  }

  object(value: unknown, path: string): Fields | null {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Fields;
    this.fail(path, "Must be an object.");
    return null;
  }

  knownKeys(source: Fields, path: string, known: string[]): void {
    for (const key of Object.keys(source)) {
      if (!known.includes(key)) this.fail(`${path}.${key}`, "Unknown field.");
    }
  }

  /** Lengths count UTF-16 units, as Dart does in the app. */
  text(value: unknown, path: string, max: number): string {
    if (typeof value === "string" && value.trim().length > 0 && value.length <= max) return value;
    this.fail(path, `Must be 1 to ${max} characters.`);
    return "";
  }

  int(value: unknown, path: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max) return value;
    this.fail(path, max === Number.MAX_SAFE_INTEGER ? `Must be a whole number, ${min} or more.` : `Must be a whole number from ${min} to ${max}.`);
    return min;
  }

  date(value: unknown, path: string): number | null {
    const ms = parseUtcDate(value);
    if (ms === null) this.fail(path, "Must be a UTC date such as 2027-01-10T23:59:59Z.");
    return ms;
  }

  oneOf<T extends string>(value: unknown, path: string, allowed: readonly T[]): T {
    if (allowed.includes(value as T)) return value as T;
    this.fail(path, `Must be one of: ${allowed.join(", ")}.`);
    return allowed[0];
  }

  subset<T extends string>(value: unknown, path: string, allowed: readonly T[]): T[] {
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      new Set(value).size === value.length &&
      value.every((entry) => allowed.includes(entry))
    ) {
      return value as T[];
    }
    this.fail(path, `Must be a list of one or more, without repeats, of: ${allowed.join(", ")}.`);
    return [];
  }

  countryCodes(value: unknown, path: string): string[] {
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.length <= MAX_COUNTRY_CODES &&
      new Set(value).size === value.length &&
      value.every((entry) => ALPHA2_CODES.has(entry))
    ) {
      return value as string[];
    }
    this.fail(path, `Must be a list of 1 to ${MAX_COUNTRY_CODES} assigned two-letter country codes in upper case, without repeats.`);
    return [];
  }

  list(value: unknown, path: string, min: number, max: number): unknown[] {
    const entries = Array.isArray(value) ? value : [];
    if (entries.length < min || entries.length > max) this.fail(path, `Must be a list of ${min} to ${max}.`);
    return entries;
  }

  /** The entries of a wording keyed by language; Arabic is what every language falls back to. */
  languages(value: unknown, path: string): [string, unknown][] {
    const source = this.object(value, path);
    if (!source) return [];
    if (source.ar === undefined) this.fail(`${path}.ar`, "Required.");
    return Object.entries(source).filter(([language]) => {
      if (LANGUAGE_PATTERN.test(language)) return true;
      this.fail(`${path}.${language}`, "Must be a two-letter language code.");
      return false;
    });
  }

  httpsUrl(value: unknown, path: string): URL | null {
    if (typeof value === "string" && /^https:\/\/[^\s\\]+$/.test(value)) {
      try {
        return new URL(value);
      } catch {
        // Reported below.
      }
    }
    this.fail(path, "Must be an https address.");
    return null;
  }
}
