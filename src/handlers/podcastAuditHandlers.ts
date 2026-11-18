import type { AppSettings } from "../types/recordings";

// Pure logic shared by popularPodcastsV1, the temporary audit triggers and the backfill script.
// It must not import firebase-admin at runtime: the backfill script loads it from lib/
// before it has initialized its own app for the project it was given.

export const PODCAST_AUDIT_COLLECTION = "podcast_audit";
export const CONVERTED_PODCAST_AUDIT_COLLECTION = "converted_podcast_audit";

/** The per-user documents the app syncs, and the top-level field that says when each last changed. */
export const AUDIT_SOURCES = {
  podcast_subscriptions: "updatedAt",
  converted_podcasts: "updatedAt",
  episode_progress: "updateTimestamp",
} as const;

export type AuditSource = keyof typeof AUDIT_SOURCES;

/** How far back the daily job's first run looks; the backfill script covers anything older. */
export const FIRST_RUN_LOOKBACK_DAYS = 2;

export const DEFAULT_POPULAR_PODCASTS_SETTINGS: PopularPodcastsSettings = {
  windowDays: 60,
  retentionDays: 65,
  listLength: 50,
};

export const DEFAULT_POPULAR_EPISODES_SETTINGS: PopularEpisodesSettings = {
  windowDays: 30,
  minListeners: 10,
  perPodcast: 2,
  listLength: 100,
};

/** Seconds into an episode from which its listener counts toward the episode chart. */
export const EPISODE_LISTEN_SECONDS = 300;

/** The app treats an episode as finished this close to its end, so a short episode can count too. */
const EPISODE_END_TOLERANCE_SECONDS = 2;

/**
 * Episodes of one user stamped in the same second, from this many up, were marked as heard
 * together rather than listened to.
 *
 * The app's selection mode marks a whole podcast as heard, writing each episode at its end one
 * after another; its database keeps whole seconds, so they share one. Playback writes one
 * episode at a time. Measured on 2026-11-18: 99% of such groups were from a single podcast and
 * 91% of their episodes sat exactly at their end.
 */
export const BULK_MARK_GROUP_SIZE = 5;

/** Most episodes one listen record keeps, the latest listened first, so a record stays small. */
export const MAX_EPISODES_PER_RECORD = 100;

const DAY_MS = 24 * 60 * 60 * 1000;

export type PodcastAuditAction = "follow" | "listen";

export interface PodcastAuditData {
  podcast_id: string;
  user_guid: string;
  action: PodcastAuditAction;
  timestamp: Date;
  /**
   * On a listen record: the episodes of this podcast the user counts as a listener of, each
   * with when they last listened, in epoch milliseconds. Absent when there are none.
   *
   * Plain numbers rather than dates, so the backfill file and the daily job write one shape.
   */
  episodes?: Record<string, number>;
}

export interface ConvertedPodcastAuditData {
  podcast_id: string;
  book_guid: string;
  user_guid: string;
  action: "convert";
  timestamp: Date;
}

/** One audit document to write with set(): the latest engagement of one user with one podcast. */
export type AuditEvent =
  | { collection: typeof PODCAST_AUDIT_COLLECTION; id: string; data: PodcastAuditData }
  | { collection: typeof CONVERTED_PODCAST_AUDIT_COLLECTION; id: string; data: ConvertedPodcastAuditData };

/** Events to write, plus the number of items left out because their data could not be read. */
export interface AuditEventsResult {
  events: AuditEvent[];
  skipped: number;
}

export interface PopularPodcastsSettings {
  windowDays: number;
  retentionDays: number;
  listLength: number;
}

export interface PopularEpisodesSettings {
  /** Days of listening the episode chart counts; never more than the podcast rankings' window. */
  windowDays: number;
  /** Distinct listeners an episode needs to be ranked. */
  minListeners: number;
  /** Most episodes of one podcast in the chart. */
  perPodcast: number;
  listLength: number;
}

/** One entry of a ranking document. */
export interface RankedPodcast {
  podcast_id: string;
  users: number;
}

/** One ranked episode, before its title and audio link are added. */
export interface RankedEpisode {
  episode_id: string;
  podcast_id: string;
  users: number;
}

/** The fields the rankings need from an audit document. */
export interface AuditRecord {
  podcast_id?: unknown;
  user_guid?: unknown;
  action?: unknown;
  episodes?: unknown;
}

/** A source document as read from Firestore. */
export interface SourceDoc {
  source: AuditSource;
  uid: string;
  data: unknown;
}

/**
 * Builds the fixed id that keeps one document per user, podcast and action.
 *
 * `/` is the only character Firestore forbids in an id; podcast ids never contain one, so it
 * is replaced only as a guard.
 */
export function auditDocId(action: string, uid: string, podcastId: string): string {
  return `${action}_${uid}_${podcastId.replace(/\//g, "_")}`;
}

/**
 * Reads a date stored by any app version: a Firestore Timestamp, a Date, epoch seconds or
 * milliseconds, or an ISO string. Returns null when the value is not a usable date.
 */
export function parseDate(value: unknown): Date | null {
  if (value === null || value === undefined) {
    return null;
  }
  let date: Date | null = null;
  if (value instanceof Date) {
    date = new Date(value.getTime());
  } else if (typeof value === "number") {
    // Ten-digit values are seconds; anything from 2001 on in milliseconds has 12 or more.
    date = new Date(value < 1e11 ? value * 1000 : value);
  } else if (typeof value === "string") {
    if (value.trim() === "") {
      return null;
    }
    date = /^\d+$/.test(value.trim()) ? parseDate(Number(value.trim())) : new Date(value);
  } else if (typeof value === "object") {
    const candidate = value as { toDate?: unknown; seconds?: unknown; _seconds?: unknown; nanoseconds?: unknown; _nanoseconds?: unknown };
    if (typeof candidate.toDate === "function") {
      date = (candidate.toDate as () => Date).call(value);
    } else {
      const seconds = candidate.seconds ?? candidate._seconds;
      const nanos = candidate.nanoseconds ?? candidate._nanoseconds ?? 0;
      if (typeof seconds === "number" && typeof nanos === "number") {
        date = new Date(seconds * 1000 + Math.floor(nanos / 1e6));
      }
    }
  }
  return date && !Number.isNaN(date.getTime()) ? date : null;
}

/** Prefix the app puts before a Podcast Index feed id to form its podcast ids (`p-920666`). */
export const PODCAST_ID_PREFIX = "p-";

/**
 * The Podcast Index feed id inside an app podcast id: `p-920666` or a bare `920666`.
 *
 * Returns null for anything else, such as a podcast that did not come from Podcast Index.
 */
export function podcastIndexIdOf(podcastId: unknown): number | null {
  const id = asId(podcastId);
  if (id === null) {
    return null;
  }
  const digits = id.startsWith(PODCAST_ID_PREFIX) ? id.slice(PODCAST_ID_PREFIX.length) : id;
  if (!/^\d+$/.test(digits)) {
    return null;
  }
  const number = Number(digits);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * The app's form of a podcast id, so a bare feed id from older data and `p-` ids count as one.
 */
export function canonicalPodcastId(value: unknown): string | null {
  const indexId = podcastIndexIdOf(value);
  return indexId !== null ? `${PODCAST_ID_PREFIX}${indexId}` : asId(value);
}

/** Prefix the app puts before a Podcast Index episode id to form its episode ids (`e-63063500232`). */
export const EPISODE_ID_PREFIX = "e-";

/** The Podcast Index episode id inside an app episode id, or null for any other shape. */
export function episodeIndexIdOf(episodeId: unknown): number | null {
  const id = asId(episodeId);
  if (id === null || !id.startsWith(EPISODE_ID_PREFIX)) {
    return null;
  }
  const digits = id.slice(EPISODE_ID_PREFIX.length);
  if (!/^\d+$/.test(digits)) {
    return null;
  }
  const number = Number(digits);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function asId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    return value.trim();
  }
  return null;
}

function asList(data: unknown, field: string): Record<string, unknown>[] {
  const list = (data as Record<string, unknown> | undefined)?.[field];
  return Array.isArray(list) ? list.filter((item) => item !== null && typeof item === "object") : [];
}

function asNumber(value: unknown): number {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : 0;
}

/** Items that are present and not deleted, keyed by podcast id to the first such item. */
function activeById(items: Record<string, unknown>[]): Map<string, Record<string, unknown>> {
  const active = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const id = canonicalPodcastId(item.podcastId);
    if (id !== null && item.deleted !== true && !active.has(id)) {
      active.set(id, item);
    }
  }
  return active;
}

function followEvent(uid: string, podcastId: string, timestamp: Date): AuditEvent {
  return {
    collection: PODCAST_AUDIT_COLLECTION,
    id: auditDocId("follow", uid, podcastId),
    data: { podcast_id: podcastId, user_guid: uid, action: "follow", timestamp },
  };
}

function convertEvent(uid: string, podcastId: string, bookGuid: string, timestamp: Date): AuditEvent {
  return {
    collection: CONVERTED_PODCAST_AUDIT_COLLECTION,
    id: auditDocId("convert", uid, podcastId),
    data: { podcast_id: podcastId, book_guid: bookGuid, user_guid: uid, action: "convert", timestamp },
  };
}

/** Follow events for every active subscription in a stored document, each dated by its `subscribedAt`. */
export function followEventsFromDoc(uid: string, data: unknown): AuditEventsResult {
  const events: AuditEvent[] = [];
  let skipped = 0;
  for (const [podcastId, item] of activeById(asList(data, "subscriptions"))) {
    const date = parseDate(item.subscribedAt);
    if (date === null) {
      skipped++;
      continue;
    }
    events.push(followEvent(uid, podcastId, date));
  }
  return { events, skipped };
}

/** Convert events for every active conversion in a stored document, each dated by its `convertedAt`. */
export function convertEventsFromDoc(uid: string, data: unknown): AuditEventsResult {
  const events: AuditEvent[] = [];
  let skipped = 0;
  for (const [podcastId, item] of activeById(asList(data, "convertedPodcasts"))) {
    const date = parseDate(item.convertedAt);
    const bookGuid = asId(item.bookGuid);
    if (date === null || bookGuid === null) {
      skipped++;
      continue;
    }
    events.push(convertEvent(uid, podcastId, bookGuid, date));
  }
  return { events, skipped };
}

/** Whether an episode counts as listened: any playback at all, on an episode not deleted. */
export function isListened(positionInSeconds: number, deleted: boolean): boolean {
  return !deleted && positionInSeconds > 0;
}

/**
 * Whether a user counts as a listener of an episode for the episode chart: five minutes in,
 * or at its end, on an episode not deleted.
 *
 * Stricter than `isListened`, which ranks podcasts: opening an episode is enough to show
 * interest in a podcast, but not to call that episode listened to.
 */
export function isEpisodeListener(positionInSeconds: number, duration: number, deleted: boolean): boolean {
  if (deleted || positionInSeconds <= 0) {
    return false;
  }
  return (
    positionInSeconds >= EPISODE_LISTEN_SECONDS ||
    (duration > 0 && positionInSeconds >= duration - EPISODE_END_TOLERANCE_SECONDS)
  );
}

/** The `updatedAt` times, in milliseconds, that `BULK_MARK_GROUP_SIZE` or more of a user's episodes share. */
function bulkMarkTimes(items: Record<string, unknown>[]): Set<number> {
  const counts = new Map<number, number>();
  for (const item of items) {
    const time = parseDate(item.updatedAt)?.getTime();
    if (time !== undefined) {
      counts.set(time, (counts.get(time) ?? 0) + 1);
    }
  }
  const bulk = new Set<number>();
  for (const [time, count] of counts) {
    if (count >= BULK_MARK_GROUP_SIZE) {
      bulk.add(time);
    }
  }
  return bulk;
}

/** The latest `MAX_EPISODES_PER_RECORD` episodes of a record, as the map a listen record stores. */
function latestEpisodes(episodes: Map<string, number>): Record<string, number> {
  const latest = [...episodes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_EPISODES_PER_RECORD);
  return Object.fromEntries(latest);
}

/**
 * One listen event per podcast in a stored `episode_progress/{uid}` document, dated by the
 * latest `updatedAt` among its listened episodes, so a recent listen re-dates an old one.
 *
 * Each event also lists the podcast's episodes the user is a listener of (see
 * `isEpisodeListener`), which the episode chart counts from the same records. Episodes marked
 * as heard in bulk (see `BULK_MARK_GROUP_SIZE`) still date the podcast, as they always have,
 * but are not listed: nobody listened to them.
 *
 * Episodes without a podcast id are left out silently; they cannot be ranked.
 */
export function listenEventsFromDoc(uid: string, data: unknown): AuditEventsResult {
  const latestByPodcast = new Map<string, Date>();
  const episodesByPodcast = new Map<string, Map<string, number>>();
  const items = asList(data, "episodes");
  const bulkTimes = bulkMarkTimes(items);
  let skipped = 0;
  for (const item of items) {
    const podcastId = canonicalPodcastId(item.podcastId);
    const episodeId = asId(item.episodeId);
    if (podcastId === null || episodeId === null) {
      continue;
    }
    const position = asNumber(item.positionInSeconds);
    const deleted = item.deleted === true;
    if (!isListened(position, deleted)) {
      continue;
    }
    const date = parseDate(item.updatedAt);
    if (date === null) {
      skipped++;
      continue;
    }
    const latest = latestByPodcast.get(podcastId);
    if (!latest || date > latest) {
      latestByPodcast.set(podcastId, date);
    }
    if (
      episodeIndexIdOf(episodeId) !== null &&
      !bulkTimes.has(date.getTime()) &&
      isEpisodeListener(position, asNumber(item.duration), deleted)
    ) {
      let episodes = episodesByPodcast.get(podcastId);
      if (!episodes) {
        episodes = new Map();
        episodesByPodcast.set(podcastId, episodes);
      }
      episodes.set(episodeId, Math.max(episodes.get(episodeId) ?? 0, date.getTime()));
    }
  }
  const events: AuditEvent[] = [...latestByPodcast].map(([podcastId, timestamp]) => {
    const episodes = episodesByPodcast.get(podcastId);
    return {
      collection: PODCAST_AUDIT_COLLECTION,
      id: auditDocId("listen", uid, podcastId),
      data: {
        podcast_id: podcastId,
        user_guid: uid,
        action: "listen",
        timestamp,
        ...(episodes ? { episodes: latestEpisodes(episodes) } : {}),
      },
    };
  });
  return { events, skipped };
}

/** Events for one source document, whatever its age. */
export function eventsFromSourceDoc(doc: SourceDoc): AuditEventsResult {
  switch (doc.source) {
    case "podcast_subscriptions":
      return followEventsFromDoc(doc.uid, doc.data);
    case "converted_podcasts":
      return convertEventsFromDoc(doc.uid, doc.data);
    case "episode_progress":
      return listenEventsFromDoc(doc.uid, doc.data);
  }
}

/** Whether a source document's top-level change field is later than `since`. */
export function changedSince(doc: SourceDoc, since: Date): boolean {
  const changedAt = parseDate((doc.data as Record<string, unknown> | undefined)?.[AUDIT_SOURCES[doc.source]]);
  return changedAt !== null && changedAt > since;
}

/**
 * Keeps events dated within retention and pulls future dates back to `now`.
 *
 * A device clock running ahead would otherwise date an event that never ages out. The
 * episodes a listen event lists are held to the same two limits.
 */
export function withinRetention(events: AuditEvent[], now: Date, retentionDays: number): AuditEvent[] {
  const start = now.getTime() - retentionDays * DAY_MS;
  const kept: AuditEvent[] = [];
  for (const event of events) {
    const time = event.data.timestamp.getTime();
    if (time < start) {
      continue;
    }
    let data: Record<string, unknown> = event.data as unknown as Record<string, unknown>;
    if (time > now.getTime()) {
      data = { ...data, timestamp: new Date(now) };
    }
    if (data.episodes !== undefined) {
      const { episodes: listed, ...rest } = data;
      const episodes = episodesWithin(listed, start, now.getTime());
      data = episodes ? { ...rest, episodes } : rest;
    }
    kept.push(data === (event.data as unknown) ? event : ({ ...event, data } as unknown as AuditEvent));
  }
  return kept;
}

/** The listed episodes dated from `start` on, none later than `now`; undefined when none are left. */
function episodesWithin(listed: unknown, start: number, now: number): Record<string, number> | undefined {
  if (listed === null || typeof listed !== "object" || Array.isArray(listed)) {
    return undefined;
  }
  const kept: Record<string, number> = {};
  let any = false;
  for (const [episodeId, value] of Object.entries(listed as Record<string, unknown>)) {
    const time = parseDate(value)?.getTime();
    if (time === undefined || time < start) {
      continue;
    }
    kept[episodeId] = Math.min(time, now);
    any = true;
  }
  return any ? kept : undefined;
}

/**
 * Events from the source documents that changed after `since`, kept within retention.
 *
 * The daily job's query already filters on the change field; checking again here keeps the
 * selection testable and guards against a query returning more than asked.
 */
export function collectChangedEvents(
  docs: SourceDoc[],
  since: Date,
  now: Date,
  settings: PopularPodcastsSettings,
): AuditEventsResult & { documents: number } {
  const events: AuditEvent[] = [];
  let skipped = 0;
  let documents = 0;
  for (const doc of docs) {
    if (!changedSince(doc, since)) {
      continue;
    }
    documents++;
    const result = eventsFromSourceDoc(doc);
    events.push(...withinRetention(result.events, now, settings.retentionDays));
    skipped += result.skipped;
  }
  return { events, skipped, documents };
}

/**
 * Where the daily collection starts: a day before the last run, since the change fields
 * written by the app use the device clock, or two days back on the first run.
 */
export function collectionStart(lastRunAt: unknown, now: Date): Date {
  const last = parseDate(lastRunAt);
  return last ? new Date(last.getTime() - DAY_MS) : new Date(now.getTime() - FIRST_RUN_LOOKBACK_DAYS * DAY_MS);
}

/**
 * Events for items active in `after` but not in `before`, dated by their own dates and kept
 * within retention.
 *
 * An old app can push days after the user acted, so any date inside retention counts. Old
 * history restored by a sync cannot pass as recent, because each event keeps its real date.
 * Only items newly unreadable in this change are counted, so one bad item is not reported on
 * every sync.
 */
function newlyActive(
  after: AuditEventsResult,
  before: AuditEventsResult,
  now: Date,
  retentionDays: number,
): AuditEventsResult {
  const existing = new Set(before.events.map((event) => event.id));
  const events = after.events.filter((event) => !existing.has(event.id));
  return {
    events: withinRetention(events, now, retentionDays),
    skipped: Math.max(0, after.skipped - before.skipped),
  };
}

/** Follow events for a write to `podcast_subscriptions/{uid}`: follows added by this write. */
export function followEventsForChange(
  uid: string,
  before: unknown,
  after: unknown,
  now: Date,
  retentionDays: number,
): AuditEventsResult {
  return newlyActive(followEventsFromDoc(uid, after), followEventsFromDoc(uid, before), now, retentionDays);
}

/** Convert events for a write to `converted_podcasts/{uid}`: conversions added by this write. */
export function convertEventsForChange(
  uid: string,
  before: unknown,
  after: unknown,
  now: Date,
  retentionDays: number,
): AuditEventsResult {
  return newlyActive(convertEventsFromDoc(uid, after), convertEventsFromDoc(uid, before), now, retentionDays);
}

/**
 * Ranks podcasts by how many distinct users have a record for them.
 *
 * Counting users rather than records means one user following and listening adds one.
 * Ties are ordered by podcast id so the list does not reshuffle daily.
 *
 * A record for a replaced podcast counts toward its replacement, and the deny list is checked
 * after that: the portal denies every replaced podcast, and a denied replacement stays out.
 */
export function rankPodcastsByDistinctUsers(
  records: Iterable<AuditRecord>,
  deniedPodcastIds: ReadonlySet<string>,
  limit: number,
  actions?: ReadonlySet<string>,
  replacements?: ReadonlyMap<string, string>,
): RankedPodcast[] {
  const usersByPodcast = new Map<string, Set<string>>();
  for (const record of records) {
    if (actions && !actions.has(String(record.action))) {
      continue;
    }
    const recordedId = canonicalPodcastId(record.podcast_id);
    // One lookup is enough: the portal never lets a replacement be replaced itself.
    const podcastId = recordedId !== null ? replacements?.get(recordedId) ?? recordedId : null;
    const uid = asId(record.user_guid);
    if (podcastId === null || uid === null || isDenied(podcastId, deniedPodcastIds)) {
      continue;
    }
    let users = usersByPodcast.get(podcastId);
    if (!users) {
      users = new Set();
      usersByPodcast.set(podcastId, users);
    }
    users.add(uid);
  }
  return [...usersByPodcast]
    .map(([podcastId, users]) => ({ podcast_id: podcastId, users: users.size }))
    .sort((a, b) => b.users - a.users || comparePodcastIds(a.podcast_id, b.podcast_id))
    .slice(0, Math.max(0, Math.trunc(limit)));
}

/**
 * Ranks episodes by how many distinct users listened to them after `windowStart`, from the
 * episodes the listen records list.
 *
 * Only episodes with at least `minListeners` are ranked. Ties go to the newer episode, by its
 * id, so the list does not reshuffle daily. The cap per podcast is applied later, where a
 * dropped episode can still hand its place to the podcast's next one.
 *
 * A record under a denied podcast is not counted. Replaced podcasts need no mapping here: the
 * portal denies each one, and their episodes belong to the old feed.
 */
export function rankEpisodesByDistinctUsers(
  records: Iterable<AuditRecord>,
  deniedPodcastIds: ReadonlySet<string>,
  windowStart: Date,
  minListeners: number,
): RankedEpisode[] {
  const start = windowStart.getTime();
  // An episode can sit under two podcast ids in old data, so users are kept per podcast.
  const usersByEpisode = new Map<string, Map<string, Set<string>>>();
  for (const record of records) {
    if (record.action !== "listen") {
      continue;
    }
    const podcastId = canonicalPodcastId(record.podcast_id);
    const uid = asId(record.user_guid);
    const listed = record.episodes;
    if (podcastId === null || uid === null || isDenied(podcastId, deniedPodcastIds)) {
      continue;
    }
    if (listed === null || typeof listed !== "object" || Array.isArray(listed)) {
      continue;
    }
    for (const [episodeId, value] of Object.entries(listed as Record<string, unknown>)) {
      const time = parseDate(value)?.getTime();
      if (episodeIndexIdOf(episodeId) === null || time === undefined || time <= start) {
        continue;
      }
      let byPodcast = usersByEpisode.get(episodeId);
      if (!byPodcast) {
        byPodcast = new Map();
        usersByEpisode.set(episodeId, byPodcast);
      }
      let users = byPodcast.get(podcastId);
      if (!users) {
        users = new Set();
        byPodcast.set(podcastId, users);
      }
      users.add(uid);
    }
  }
  const ranked: RankedEpisode[] = [];
  for (const [episodeId, byPodcast] of usersByEpisode) {
    const everyone = new Set<string>();
    let podcastId = "";
    let most = 0;
    for (const [id, users] of byPodcast) {
      users.forEach((uid) => everyone.add(uid));
      if (users.size > most || (users.size === most && comparePodcastIds(id, podcastId) < 0)) {
        podcastId = id;
        most = users.size;
      }
    }
    if (everyone.size >= minListeners) {
      ranked.push({ episode_id: episodeId, podcast_id: podcastId, users: everyone.size });
    }
  }
  return ranked.sort(
    (a, b) => b.users - a.users || (episodeIndexIdOf(b.episode_id) ?? 0) - (episodeIndexIdOf(a.episode_id) ?? 0),
  );
}

/** The deny list holds bare feed ids; other podcasts can only match their exact id. */
export function isDenied(podcastId: string, deniedPodcastIds: ReadonlySet<string>): boolean {
  const indexId = podcastIndexIdOf(podcastId);
  return deniedPodcastIds.has(indexId !== null ? String(indexId) : podcastId);
}

/** Feed ids compare as numbers, anything else as plain strings after them. */
function comparePodcastIds(a: string, b: string): number {
  const indexA = podcastIndexIdOf(a);
  const indexB = podcastIndexIdOf(b);
  if (indexA !== null && indexB !== null) {
    return indexA - indexB;
  }
  if (indexA !== null || indexB !== null) {
    return indexA !== null ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Feed ids from the admin deny documents (`settings_app/admin_deny{n}`), as the app reads them.
 */
export function deniedPodcastIdsFrom(denyDocs: unknown[]): Set<string> {
  const denied = new Set<string>();
  for (const doc of denyDocs) {
    for (const entry of asList(doc, "denied_podcasts")) {
      const indexId = podcastIndexIdOf(entry.podcastIndexId);
      const id = indexId !== null ? String(indexId) : asId(entry.podcastIndexId);
      if (id !== null) {
        denied.add(id);
      }
    }
  }
  return denied;
}

/** How many `admin_deny{n}` documents `settings_app/settings_metadata` says exist. */
export function denyDocCountFrom(settingsMetadata: unknown): number {
  const filtering = (settingsMetadata as Record<string, unknown> | undefined)?.podcasts_filtering;
  const count = asNumber((filtering as Record<string, unknown> | undefined)?.number_of_admin_deny);
  return Math.max(0, Math.trunc(count));
}

/** One replaced podcast link from `settings_app/replaced_podcasts_{n}`, as feed ids. */
interface Replacement {
  from: number;
  to: number;
  entry: Record<string, unknown>;
}

/** The usable links in the replacement documents; a link without two distinct feed ids is skipped. */
function replacementLinks(docs: unknown[]): Replacement[] {
  const links: Replacement[] = [];
  for (const doc of docs) {
    for (const entry of asList(doc, "replaced_podcasts")) {
      const from = podcastIndexIdOf(entry.fromPodcastIndexId);
      const to = podcastIndexIdOf(entry.toPodcastIndexId);
      if (from !== null && to !== null && from !== to) {
        links.push({ from, to, entry });
      }
    }
  }
  return links;
}

/**
 * Maps each replaced podcast to its replacement, both in the `p-` form the audit records use.
 *
 * The portal lists each replaced podcast once; should one repeat, the first link wins.
 */
export function replacementsFrom(docs: unknown[]): Map<string, string> {
  const replacements = new Map<string, string>();
  for (const { from, to } of replacementLinks(docs)) {
    const fromId = `${PODCAST_ID_PREFIX}${from}`;
    if (!replacements.has(fromId)) {
      replacements.set(fromId, `${PODCAST_ID_PREFIX}${to}`);
    }
  }
  return replacements;
}

/**
 * The replacements' titles and images as stored items, so a replacement never ranked before
 * can be drawn without a Podcast Index lookup. Empty values are rejected where they are read.
 */
export function replacementMetadataFrom(docs: unknown[]): { podcastIndexId: number; title: unknown; image: unknown }[] {
  return replacementLinks(docs).map(({ to, entry }) => ({ podcastIndexId: to, title: entry.toTitle, image: entry.toImage }));
}

/** How many `replaced_podcasts_{n}` documents `settings_app/settings_metadata` says exist. */
export function replacementDocCountFrom(settingsMetadata: unknown): number {
  const replaced = (settingsMetadata as Record<string, unknown> | undefined)?.replaced_podcasts;
  const count = asNumber((replaced as Record<string, unknown> | undefined)?.number_of_documents);
  return Math.max(0, Math.trunc(count));
}

/**
 * The numbers, from 1, of the replacement documents that were read but do not exist.
 *
 * The portal never deletes one, so a gap means the links are incomplete; ranking without them
 * would hand a replaced podcast's users to nobody.
 */
export function missingDocNumbers(docs: { exists: boolean }[]): number[] {
  return docs.flatMap((doc, i) => (doc.exists ? [] : [i + 1]));
}

/**
 * Settings for the podcast rankings, with code defaults for absent or invalid fields.
 *
 * Retention stays at least a day past the window, or pruning would delete records still counted.
 */
export function resolvePopularPodcastsSettings(settings: Partial<AppSettings> | undefined): PopularPodcastsSettings {
  const defaults = DEFAULT_POPULAR_PODCASTS_SETTINGS;
  const windowDays = positive(settings?.popularPodcastsDays, defaults.windowDays);
  return {
    windowDays,
    retentionDays: Math.max(windowDays + 1, positive(settings?.popularPodcastsAuditRetentionDays, defaults.retentionDays)),
    listLength: Math.trunc(positive(settings?.numberOfPopularPodcastsToReturn, defaults.listLength)),
  };
}

function positive(value: unknown, fallback: number): number {
  const number = asNumber(value);
  return number > 0 ? number : fallback;
}

/**
 * Settings for the episode chart, with code defaults for absent or invalid fields.
 *
 * The window is held to the podcast rankings' window: the episode chart is counted from the
 * listen records that window reads, so a longer one would silently count less than it says.
 */
export function resolvePopularEpisodesSettings(
  settings: Partial<AppSettings> | undefined,
  podcasts: PopularPodcastsSettings,
): PopularEpisodesSettings {
  const defaults = DEFAULT_POPULAR_EPISODES_SETTINGS;
  return {
    windowDays: Math.min(positive(settings?.popularEpisodesDays, defaults.windowDays), podcasts.windowDays),
    minListeners: Math.trunc(positive(settings?.popularEpisodesMinListeners, defaults.minListeners)),
    perPodcast: Math.trunc(positive(settings?.popularEpisodesPerPodcast, defaults.perPodcast)),
    listLength: Math.trunc(positive(settings?.numberOfPopularEpisodesToReturn, defaults.listLength)),
  };
}
