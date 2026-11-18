import { RankedEpisode, episodeIndexIdOf, PODCAST_ID_PREFIX } from "./podcastAuditHandlers";
import { PodcastIndexKeys, PodcastMetadata, podcastIndexHeaders } from "./popularPodcastMetadata";

// Pure logic that turns an episode ranking into entries the app can draw and play without
// calling the podcast API. No firebase-admin import, so the tests load it without an app.

const PODCAST_INDEX_EPISODE_URL = "https://api.podcastindex.org/api/1.0/episodes/byid";
const LOOKUP_TIMEOUT_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Days a stored episode is reused before it is looked up again, so a moved audio link is noticed. */
export const EPISODE_METADATA_MAX_AGE_DAYS = 7;

/** A description longer than this is left out; the app then loads it when the episode is opened. */
export const MAX_DESCRIPTION_CHARS = 20000;

/** Most bytes the chart's entries may take as JSON, well inside Firestore's 1 MiB per document. */
export const MAX_CHART_BYTES = 700 * 1024;

/**
 * An episode in the shape Podcast Index sends and the app's PodcastEpisodeModel reads.
 *
 * The app keeps no single episode in its own database, so the chart has to carry everything a
 * card, the episode's page and the player need. That includes the description: the player
 * reads an episode's sections from the timestamps in it.
 */
export interface EpisodeMetadata {
  id: number;
  feedId: number;
  title: string;
  enclosureUrl: string;
  enclosureType?: string;
  enclosureLength?: number;
  duration?: number;
  datePublished?: number;
  image?: string;
  feedTitle?: string;
  feedImage?: string;
  link?: string;
  chaptersUrl?: string;
  description?: string;
}

/** One entry of the episode chart document. */
export interface RankedEpisodeEntry extends RankedEpisode {
  episode: EpisodeMetadata;
  /** When `episode` was last read from Podcast Index, in epoch milliseconds. */
  checked_at: number;
}

/** Fetches one episode by its Podcast Index id; null when it cannot. */
export type EpisodeLookup = (episodeIndexId: number) => Promise<EpisodeMetadata | null>;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : undefined;
}

/**
 * Reads an episode object, from Podcast Index or a previous chart, keeping only the fields the
 * app reads and leaving out absent ones (Firestore rejects undefined).
 *
 * Returns null without an id, a feed id, a title and an audio link: the app could not open or
 * play such an entry.
 */
export function episodeMetadataFrom(raw: unknown): EpisodeMetadata | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const item = raw as Record<string, unknown>;
  const id = positiveInt(item.id);
  const feedId = positiveInt(item.feedId);
  const title = nonEmptyString(item.title);
  const enclosureUrl = nonEmptyString(item.enclosureUrl);
  if (!id || !feedId || !title || !enclosureUrl) {
    return null;
  }
  const result: EpisodeMetadata = { id, feedId, title, enclosureUrl };
  const optional: Partial<EpisodeMetadata> = {
    enclosureType: nonEmptyString(item.enclosureType),
    enclosureLength: positiveInt(item.enclosureLength),
    duration: positiveInt(item.duration),
    datePublished: positiveInt(item.datePublished),
    image: nonEmptyString(item.image),
    feedTitle: nonEmptyString(item.feedTitle),
    feedImage: nonEmptyString(item.feedImage),
    link: nonEmptyString(item.link),
    chaptersUrl: nonEmptyString(item.chaptersUrl),
    description: descriptionFrom(item.description),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) {
      (result as unknown as Record<string, unknown>)[key] = value;
    }
  }
  return result;
}

function descriptionFrom(value: unknown): string | undefined {
  const description = nonEmptyString(value);
  return description !== undefined && description.length <= MAX_DESCRIPTION_CHARS ? description : undefined;
}

/**
 * The entries with descriptions removed, longest first, until they fit in `maxBytes` as JSON.
 *
 * A chart too large to store would fail the whole write. An episode without its description
 * still shows and plays; the app loads the description when the episode is opened.
 */
export function fitChartSize(entries: RankedEpisodeEntry[], maxBytes: number = MAX_CHART_BYTES): RankedEpisodeEntry[] {
  const size = (list: RankedEpisodeEntry[]): number => Buffer.byteLength(JSON.stringify(list), "utf8");
  let total = size(entries);
  if (total <= maxBytes) {
    return entries;
  }
  const fitted = [...entries];
  const longestFirst = fitted
    .map((entry, index) => ({ index, length: entry.episode.description?.length ?? 0 }))
    .filter((item) => item.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const { index } of longestFirst) {
    if (total <= maxBytes) {
      break;
    }
    const { description, ...episode } = fitted[index].episode;
    total -= Buffer.byteLength(JSON.stringify(description), "utf8") + '"description":,'.length;
    fitted[index] = { ...fitted[index], episode };
  }
  return fitted;
}

/** A stored episode and when it was read, as kept from a previous chart. */
export interface StoredEpisode {
  episode: EpisodeMetadata;
  checkedAt: number;
}

/** Indexes a previous chart's entries by episode id; an entry that cannot be read is left out. */
export function storedEpisodesById(entries: unknown[]): Map<number, StoredEpisode> {
  const byId = new Map<number, StoredEpisode>();
  for (const raw of entries) {
    if (raw === null || typeof raw !== "object") {
      continue;
    }
    const entry = raw as Record<string, unknown>;
    const episode = episodeMetadataFrom(entry.episode);
    if (episode && !byId.has(episode.id)) {
      byId.set(episode.id, { episode, checkedAt: positiveInt(entry.checked_at) ?? 0 });
    }
  }
  return byId;
}

/** Fills a missing podcast title or artwork from the podcast's own metadata, and a missing episode image from the artwork. */
function withFeedDetails(episode: EpisodeMetadata, podcast: PodcastMetadata | undefined): EpisodeMetadata {
  const feedTitle = episode.feedTitle ?? podcast?.title;
  const feedImage = episode.feedImage ?? podcast?.image;
  const image = episode.image ?? feedImage;
  return {
    ...episode,
    ...(feedTitle !== undefined ? { feedTitle } : {}),
    ...(feedImage !== undefined ? { feedImage } : {}),
    ...(image !== undefined ? { image } : {}),
  };
}

/**
 * Turns an episode ranking into playable entries, in ranking order, until `limit` are found.
 *
 * An episode comes from the previous chart while that copy is fresh, otherwise from `lookup`,
 * which is called at most `maxLookups` times; a stale copy is still used when the lookup fails
 * or the budget is spent. An episode with no usable data is dropped and the ranking is read
 * further down to fill its place.
 *
 * Podcast Index names the feed an episode belongs to, and that wins over the podcast id the
 * app synced. `isDenied` is asked again for that feed, and no podcast gets more than
 * `perPodcast` entries.
 */
export async function enrichEpisodeRanking(
  ranking: RankedEpisode[],
  options: {
    previous: Map<number, StoredEpisode>;
    podcasts: Map<number, PodcastMetadata>;
    lookup?: EpisodeLookup;
    isDenied: (podcastId: string) => boolean;
    limit: number;
    perPodcast: number;
    maxLookups: number;
    now: Date;
    maxAgeDays?: number;
  },
): Promise<{ entries: RankedEpisodeEntry[]; dropped: string[]; lookups: number }> {
  const entries: RankedEpisodeEntry[] = [];
  const dropped: string[] = [];
  const perPodcast = new Map<string, number>();
  const now = options.now.getTime();
  const freshFrom = now - (options.maxAgeDays ?? EPISODE_METADATA_MAX_AGE_DAYS) * DAY_MS;
  let lookups = 0;
  for (const ranked of ranking) {
    if (entries.length >= options.limit) {
      break;
    }
    // Checked before the lookup, so a podcast already at its cap costs no request.
    if ((perPodcast.get(ranked.podcast_id) ?? 0) >= options.perPodcast) {
      continue;
    }
    const indexId = episodeIndexIdOf(ranked.episode_id);
    if (indexId === null) {
      dropped.push(ranked.episode_id);
      continue;
    }
    const stored = options.previous.get(indexId);
    let episode = stored?.episode ?? null;
    let checkedAt = stored?.checkedAt ?? 0;
    if ((!stored || stored.checkedAt < freshFrom) && options.lookup && lookups < options.maxLookups) {
      lookups++;
      const found = await options.lookup(indexId).catch(() => null);
      if (found && found.id === indexId) {
        episode = found;
        checkedAt = now;
      }
    }
    if (!episode) {
      dropped.push(ranked.episode_id);
      continue;
    }
    const podcastId = `${PODCAST_ID_PREFIX}${episode.feedId}`;
    if (options.isDenied(podcastId) || (perPodcast.get(podcastId) ?? 0) >= options.perPodcast) {
      continue;
    }
    perPodcast.set(podcastId, (perPodcast.get(podcastId) ?? 0) + 1);
    entries.push({
      episode_id: ranked.episode_id,
      podcast_id: podcastId,
      users: ranked.users,
      episode: withFeedDetails(episode, options.podcasts.get(episode.feedId)),
      checked_at: checkedAt,
    });
  }
  return { entries, dropped, lookups };
}

/**
 * Looks episodes up on Podcast Index by id.
 *
 * Any failure, including a timeout, gives null so that episode keeps its stored copy or is
 * left out for the day. Errors are reported through `onError` without the request, so the keys
 * never reach a log.
 */
export function podcastIndexEpisodeLookup(
  keys: PodcastIndexKeys,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; onError?: (id: number, reason: string) => void } = {},
): EpisodeLookup {
  const fetchImpl = options.fetchImpl ?? fetch;
  return async (episodeIndexId) => {
    try {
      // `fulltext` asks for the whole description; without it Podcast Index cuts it at 100 words.
      const response = await fetchImpl(`${PODCAST_INDEX_EPISODE_URL}?id=${episodeIndexId}&fulltext=`, {
        headers: podcastIndexHeaders(keys),
        signal: AbortSignal.timeout(options.timeoutMs ?? LOOKUP_TIMEOUT_MS),
      });
      if (!response.ok) {
        options.onError?.(episodeIndexId, `HTTP ${response.status}`);
        return null;
      }
      const body = (await response.json()) as { episode?: unknown };
      const metadata = episodeMetadataFrom(body?.episode);
      if (!metadata) {
        options.onError?.(episodeIndexId, "no title or audio link");
      }
      return metadata;
    } catch (error) {
      options.onError?.(episodeIndexId, error instanceof Error ? error.name : "error");
      return null;
    }
  };
}
