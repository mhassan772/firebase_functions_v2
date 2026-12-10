import { ApiError } from "../http";
import { logError } from "../log";
import { indexIdOf } from "../ids";

const TIMEOUT_MS = 5000;

export interface PodcastItemFacts {
  title: string | null;
  image: string | null;
  /** For an episode: its podcast, as `p-<feedId>`. */
  parentId?: string;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

async function get(baseUrl: string, path: string, authorization: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      headers: { authorization, accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    logError("podcast_api.failed", { path, error: error instanceof Error ? error.name : "unknown" });
    throw new ApiError("upstream_unavailable", "The podcast service did not answer. Try again.");
  }
  if (response.status === 404) {
    throw new ApiError("item_not_found", "The podcast API does not know this item.");
  }
  if (!response.ok) {
    logError("podcast_api.failed", { path, status: response.status });
    throw new ApiError("upstream_unavailable", "The podcast service did not answer. Try again.");
  }
  try {
    const body = (await response.json()) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Falls through to the error below.
  }
  throw new ApiError("upstream_unavailable", "Podcast API answered with an unreadable body.");
}

/** Title and image of a podcast, `p-<feedId>`, from the podcast API. */
export async function lookupPodcast(baseUrl: string, podcastId: string, authorization: string): Promise<PodcastItemFacts> {
  const body = await get(baseUrl, `/v1/podcasts/${indexIdOf(podcastId)}`, authorization);
  const feed = body.feed as Record<string, unknown> | undefined;
  if (!feed || typeof feed !== "object") {
    throw new ApiError("upstream_unavailable", "Podcast API answered without a feed.");
  }
  return { title: nonEmpty(feed.title), image: nonEmpty(feed.artwork) ?? nonEmpty(feed.image) };
}

/** Title, image and podcast of an episode, `e-<episodeId>`, from the podcast API. */
export async function lookupEpisode(baseUrl: string, episodeId: string, authorization: string): Promise<PodcastItemFacts> {
  const body = await get(baseUrl, `/v1/episodes/${indexIdOf(episodeId)}`, authorization);
  const episode = body.episode as Record<string, unknown> | undefined;
  if (!episode || typeof episode !== "object") {
    throw new ApiError("item_not_found", "The podcast API returned no episode.");
  }
  const feedId = Number(episode.feedId);
  return {
    title: nonEmpty(episode.title),
    image: nonEmpty(episode.image) ?? nonEmpty(episode.feedImage),
    parentId: Number.isSafeInteger(feedId) && feedId > 0 ? `p-${feedId}` : undefined,
  };
}
