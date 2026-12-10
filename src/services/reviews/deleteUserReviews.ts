import * as functions from "firebase-functions";

/** The Worker recomputes every touched item's stats before it answers, so allow it some time. */
export const DELETE_USER_REVIEWS_TIMEOUT_MS = 20_000;

export interface DeleteUserReviewsDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** The Worker's origin, with no trailing slash. */
  baseUrl: string;
  /** The service route's key; undefined when the secret is not mounted. */
  serviceKey: string | undefined;
  timeoutMs?: number;
}

/** Thrown for anything but a 2xx, so the purge step fails and the weekly sweep tries again. */
export class ReviewsDeleteError extends Error {
  constructor(readonly code: string) {
    super(`Deleting the account's reviews failed: ${code}.`);
    this.name = "ReviewsDeleteError";
  }
}

/**
 * Deletes an account's reviews, votes, flags, blocks and reviewer row in the reviews Worker.
 *
 * The Worker's route is idempotent, so a repeat after a partial failure finishes the job. Any 2xx
 * is success; the counts are only reported. Returns how many rows the Worker deleted.
 */
export async function deleteUserReviews(uid: string, deps: DeleteUserReviewsDeps): Promise<number> {
  if (!deps.serviceKey) {
    functions.logger.error("reviews_user_delete_key_missing", { uid });
    throw new ReviewsDeleteError("service-key-missing");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? DELETE_USER_REVIEWS_TIMEOUT_MS);
  try {
    let response: Response;
    let text: string;
    try {
      response = await deps.fetch(`${deps.baseUrl}/service/users/${encodeURIComponent(uid)}`, {
        method: "DELETE",
        headers: { "X-Service-Key": deps.serviceKey },
        redirect: "manual",
        signal: controller.signal,
      });
      text = await response.text();
    } catch {
      throw new ReviewsDeleteError(controller.signal.aborted ? "timeout" : "network");
    }
    if (response.status < 200 || response.status > 299) {
      throw new ReviewsDeleteError(`http-${response.status}`);
    }
    const deleted = countsOf(text);
    functions.logger.info("reviews_user_deleted", { uid, deleted });
    return Object.values(deleted).reduce((sum, count) => sum + count, 0);
  } finally {
    clearTimeout(timer);
  }
}

/** The numeric counts under `deleted`, or none when the body is not the documented shape. */
function countsOf(text: string): Record<string, number> {
  try {
    const deleted = (JSON.parse(text) as { deleted?: unknown }).deleted;
    if (!deleted || typeof deleted !== "object") return {};
    return Object.fromEntries(
      Object.entries(deleted).filter((entry): entry is [string, number] => Number.isSafeInteger(entry[1]) && entry[1] >= 0)
    );
  } catch {
    return {};
  }
}
