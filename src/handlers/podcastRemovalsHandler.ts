import * as functions from "firebase-functions";
import { PORTAL_ADMIN_ROLE, requirePortalRole } from "../utils/adminRole";
import { getSecretSSM } from "../utils/secrets";

/** The podcast API on AWS; the app reads the same address from remote config (`podcast_api_url`). */
export const PODCAST_API_URL = "https://podcasts.mantooq.com";
/**
 * The podcast API's `ADMIN_TOKEN`, read from the SSM parameter the server itself loads it from,
 * so there is one copy to rotate. It never reaches the browser.
 */
export const PODCAST_API_ADMIN_TOKEN_PARAMETER = "/mantooq/podcast-api/admin_token";
export const PODCAST_API_SSM_REGION = "eu-central-1";
export const PODCAST_API_TIMEOUT_MS = 50_000;
/**
 * The undo restores feed by feed with two small queries per episode, so a
 * large one takes longer than a read; Caddy and Node in front of the API
 * allow five minutes.
 */
export const PODCAST_API_RESTORE_TIMEOUT_MS = 240_000;

/** Content managers may look; only an admin may undo every removal. */
export const VIEW_ROLE = "content-manager";

export type PodcastRemovalsAction = "list" | "feed" | "restore";

export interface PodcastRemovalsRequest {
  action: PodcastRemovalsAction;
  /** Required for `feed`. */
  feedId?: number;
}

export interface PodcastRemovalsDeps {
  requireRole: (uid: string, role: string) => Promise<void>;
  adminToken: () => Promise<string>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
}

export function parsePodcastRemovalsRequest(data: unknown): PodcastRemovalsRequest {
  const body = (data ?? {}) as Record<string, unknown>;
  const action = body.action;
  if (action !== "list" && action !== "feed" && action !== "restore") {
    throw new functions.https.HttpsError("invalid-argument", "action must be list, feed or restore.");
  }
  if (action !== "feed") return { action };
  const feedId = body.feedId;
  if (typeof feedId !== "number" || !Number.isSafeInteger(feedId) || feedId <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "feedId must be a positive integer.");
  }
  return { action, feedId };
}

/**
 * The portal's way to the podcast API's removed-episode admin routes.
 *
 * Those routes take a shared admin token, which cannot ship in the portal's
 * bundle, so this callable checks the caller's portal role and forwards the
 * request with the token from the server's own SSM parameter. `list` answers the summary and
 * the counts from `/v1/admin/stats`; `feed` one show's episodes; `restore` is
 * the emergency undo, which also switches removals off.
 */
export function createPodcastRemovalsHandler(deps: PodcastRemovalsDeps) {
  return async (data: unknown, context: functions.https.CallableContext): Promise<unknown> => {
    const uid = context.auth?.uid;
    if (!uid) {
      throw new functions.https.HttpsError("unauthenticated", "Firebase Authentication is required.");
    }
    const request = parsePodcastRemovalsRequest(data);
    const role = request.action === "restore" ? PORTAL_ADMIN_ROLE : VIEW_ROLE;
    try {
      await deps.requireRole(uid, role);
    } catch {
      throw new functions.https.HttpsError("permission-denied", "This account does not have the portal role this action needs.");
    }

    const token = await deps.adminToken();
    const call = async (path: string, method: "GET" | "POST", timeoutMs = PODCAST_API_TIMEOUT_MS): Promise<Record<string, unknown>> => {
      let response: Response;
      try {
        response = await deps.fetch(`${PODCAST_API_URL}${path}`, {
          method,
          headers: { "x-admin-token": token },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new functions.https.HttpsError("unavailable", `The podcast API did not answer: ${message}`);
      }
      if (!response.ok) {
        throw new functions.https.HttpsError("internal", `The podcast API answered ${response.status} for ${path}.`);
      }
      return (await response.json()) as Record<string, unknown>;
    };

    if (request.action === "list") {
      const [removed, stats] = await Promise.all([call("/v1/admin/removed", "GET"), call("/v1/admin/stats", "GET")]);
      return { feeds: removed.feeds ?? [], hosts: removed.hosts ?? [], stats: stats.removals ?? null };
    }
    if (request.action === "feed") {
      const feed = await call(`/v1/admin/removed?feed=${request.feedId}`, "GET");
      return { feedId: feed.feedId, episodes: feed.episodes ?? [] };
    }
    functions.logger.info("admin_podcast_removals_restore_start", { uid });
    const result = await call("/v1/admin/removed/restore", "POST", PODCAST_API_RESTORE_TIMEOUT_MS);
    functions.logger.info("admin_podcast_removals_restore_done", { uid, feeds: result.feeds, restored: result.restored });
    return { mode: result.mode, feeds: result.feeds, restored: result.restored };
  };
}

let cachedToken: Promise<string> | null = null;

export const handleAdminPodcastRemovals = createPodcastRemovalsHandler({
  requireRole: async (uid, role) => {
    await requirePortalRole(uid, role);
  },
  adminToken: () => {
    cachedToken ??= getSecretSSM(PODCAST_API_ADMIN_TOKEN_PARAMETER, { region: PODCAST_API_SSM_REGION, decrypt: true }).catch((error) => {
      cachedToken = null;
      throw error;
    });
    return cachedToken;
  },
  fetch: (url, init) => fetch(url, init),
});
