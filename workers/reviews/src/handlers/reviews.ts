import { isAttestedRequest } from "../../../get-urls/src/auth/appCheck";
import { checkAccountInForce, requireUser } from "../auth";
import { Config, utcDay } from "../config";
import { Ctx, Reply } from "../context";
import { checkDailyLimit, countDaily } from "../db/limits";
import { hasPublishedComment, itemDayCounts, prepare, reviewByKey } from "../db/queries";
import { ensureReviewer, itemById, reviewerByUid, upsertItem } from "../db/reviewers";
import { ReviewJoinRow, ReviewStatus } from "../db/rows";
import { HoldMode } from "../db/settings";
import { recomputeStats, selectStats, StatsRow, statsView } from "../db/stats";
import { readWords } from "../db/words";
import { requireItemGate, requireTotalGate, reviewsOff } from "../gate";
import { ApiError, readJsonObject } from "../http";
import { checkItem, decodeSegment, isValidItemId, ItemType, readItemType, readParentId } from "../ids";
import { levelFor } from "../level";
import { logEvent, userTag } from "../log";
import { codePoints, hasContact, hasLink, hitsWordList } from "../text";
import { readUserFacts } from "../upstream/firestoreReads";
import { lookupEpisode, lookupPodcast } from "../upstream/podcastApi";
import { ownReviewView } from "../views";

/**
 * In the review upsert: the stored text is unchanged, so the moderation fields stay as stored
 * (never as read earlier in the request). `moderated` is never written by the writer.
 */
const KEPT = "(reviews.comment IS excluded.comment AND reviews.status <> 'deleted')";
/** New text on a review an admin or flags moderated, or on a tombstone, unless the word list holds it. */
const REEDIT = `(excluded.comment IS NOT NULL AND excluded.hold_reason IS NOT 'word_list'
  AND (reviews.moderated = 1 OR reviews.status IN ('hidden', 'removed', 'deleted')))`;

/** A comment where the stored review had none: dated from this write, so it is not shown as edited. */
const FIRST_COMMENT = "(reviews.comment IS NULL AND excluded.comment IS NOT NULL)";

export type HoldReason = "word_list" | "reedit" | "hold_all" | "first_comment" | "app_check" | "burst";

export interface StatusDecision {
  status: ReviewStatus;
  holdReason: string | null;
  removedReason: string | null;
}

/**
 * The status of a written review (API.md, PUT /v1/reviews step 11). A star-only rating is always
 * published; an unchanged comment keeps its status; otherwise the first hold reason wins. The
 * review upsert applies the same `reedit` and keep-status rules again in SQL against the row as it
 * is at write time, so a moderation that lands mid-request is never undone.
 */
export function decideStatus(input: {
  comment: string | null;
  commentChanged: boolean;
  existing: { status: ReviewStatus; hold_reason: string | null; removed_reason: string | null; moderated: number } | null;
  wordHit: boolean;
  holdMode: HoldMode;
  known: boolean;
  attested: boolean;
  burstPaused: boolean;
}): StatusDecision {
  if (input.comment === null) return { status: "published", holdReason: null, removedReason: null };
  if (!input.commentChanged && input.existing && input.existing.status !== "deleted") {
    return {
      status: input.existing.status,
      holdReason: input.existing.hold_reason,
      removedReason: input.existing.removed_reason,
    };
  }
  const reasons: [boolean, HoldReason][] = [
    [input.wordHit, "word_list"],
    [input.existing !== null && wasModerated(input.existing), "reedit"],
    [input.holdMode === "all", "hold_all"],
    [input.holdMode === "first" && !input.known, "first_comment"],
    [!input.attested, "app_check"],
    [input.burstPaused, "burst"],
  ];
  const reason = reasons.find(([applies]) => applies)?.[1];
  return reason
    ? { status: "held", holdReason: reason, removedReason: null }
    : { status: "published", holdReason: null, removedReason: null };
}

/** Whether new text on this review must wait for an admin: moderated now or before, or a tombstone. */
function wasModerated(existing: { status: ReviewStatus; moderated: number }): boolean {
  return existing.moderated === 1 || ["hidden", "removed", "deleted"].includes(existing.status);
}

/**
 * Whether today's new ratings on an item, counting this one, are a burst: at least
 * BURST_MIN_RATINGS and at least BURST_FACTOR times the item's average per day before today.
 */
export function isBurst(todayRatings: number, earlierRatings: number, config: Config): boolean {
  const average = earlierRatings / Math.max(1, config.burstBaselineDays);
  return todayRatings >= config.burstMinRatings && todayRatings >= config.burstFactor * average;
}

function readRating(value: unknown, field: string, required: boolean): number | null {
  if (value === undefined || value === null) {
    if (required) throw new ApiError("invalid_request", `${field} is required.`, { field });
    return null;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 5) {
    throw new ApiError("invalid_request", `${field} must be an integer from 1 to 5.`, { field });
  }
  return value;
}

function readComment(value: unknown, maxChars: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ApiError("invalid_request", "comment must be a string.", { field: "comment" });
  const trimmed = value.trim();
  if (trimmed === "") return null;
  if (codePoints(trimmed) > maxChars) {
    throw new ApiError("too_long", "Comment is too long.", { field: "comment", limit: maxChars });
  }
  return trimmed;
}

/** Title, image and category of an item on its first review; the book comes from the Firestore read. */
async function lookupItem(
  ctx: Ctx,
  type: ItemType,
  itemId: string,
  parentId: string | null,
  authorization: string,
  book: { title: string | null; image: string | null; categoryId: string | null } | null | undefined
): Promise<{ title: string | null; image: string | null; categoryId: string | null }> {
  if (type === "book") {
    if (!book) throw new ApiError("item_not_found", "No such book.");
    return book;
  }
  if (type === "podcast") {
    const podcast = await lookupPodcast(ctx.config.podcastApiUrl, itemId, authorization);
    return { title: podcast.title, image: podcast.image, categoryId: null };
  }
  const episode = await lookupEpisode(ctx.config.podcastApiUrl, itemId, authorization);
  if (episode.parentId !== parentId) throw new ApiError("parent_mismatch", "The episode belongs to another podcast.");
  return { title: episode.title, image: episode.image, categoryId: null };
}

/** PUT /v1/reviews/{itemId}: creates or replaces the caller's review, in the order API.md gives. */
export async function putReview(ctx: Ctx): Promise<Reply> {
  if (!ctx.settings.postingEnabled) throw new ApiError("posting_off", "Posting is switched off.");
  const caller = await requireUser(ctx.request, ctx.env);
  const itemId = decodeSegment(ctx.params[0]);
  const body = await readJsonObject(ctx.request);
  const type = readItemType(body.itemType, "itemType");
  const parentId = readParentId(body);
  checkItem(type, itemId, parentId);
  const rating = readRating(body.rating, "rating", true)!;
  const narrationRating = readRating(body.narrationRating, "narrationRating", false);
  if (narrationRating !== null && type !== "book") {
    throw new ApiError("invalid_request", "Only a book has a narration rating.", { field: "narrationRating" });
  }
  const comment = readComment(body.comment, ctx.config.maxCommentChars);

  const [item, parent, reviewer, existing] = await Promise.all([
    itemById(ctx.db, itemId),
    parentId ? itemById(ctx.db, parentId) : Promise.resolve(null),
    reviewerByUid(ctx.db, caller.uid),
    prepare(ctx.db, reviewByKey(itemId, caller.uid)).first<ReviewJoinRow>(),
  ]);
  const needsLookup = !item || item.title === null;
  // A tombstone is no review to the writer: their next rating is new, and any comment is new text.
  const live = existing && existing.status !== "deleted" ? existing : null;
  const commentChanged = comment !== null && comment !== (live?.comment ?? null);

  const [, facts, attested] = await Promise.all([
    checkAccountInForce(caller, ctx.env),
    readUserFacts(ctx.env, caller.uid, ctx.now, { type, itemId, parentId, withBook: needsLookup && type === "book" }),
    commentChanged ? isAttestedRequest(ctx.request, ctx.env) : Promise.resolve(true),
  ]);

  if (reviewer?.banned === 1) throw new ApiError("banned", "This reviewer is banned.");
  if (comment !== null && !reviewer?.terms_accepted_at) throw new ApiError("terms_required", "Review terms not accepted.");
  const categoryId = needsLookup ? (facts.book?.categoryId ?? item?.category_id ?? null) : (item?.category_id ?? null);
  if (reviewsOff(item, parent, ctx.settings, categoryId)) {
    throw new ApiError("reviews_off_for_item", "Reviews are off for this item.");
  }
  if (item && (item.item_type !== type || item.parent_id !== parentId)) {
    throw new ApiError("type_mismatch", "itemType or parentId differs from the stored item.");
  }
  requireTotalGate(facts, ctx.config);
  requireItemGate(facts, ctx.config);
  if (commentChanged) await checkDailyLimit(ctx.db, caller.uid, "comment", ctx.config.dailyComments, ctx.now);

  const looked = needsLookup ? await lookupItem(ctx, type, itemId, parentId, caller.authorization, facts.book) : null;

  let wordHit = false;
  if (commentChanged) {
    if (hasLink(comment!)) throw new ApiError("text_refused_link", "Comment holds a link.", { field: "comment" });
    if (hasContact(comment!)) throw new ApiError("text_refused_contact", "Comment holds contact details.", { field: "comment" });
    wordHit = hitsWordList(comment!, await readWords(ctx.db, ctx.now));
  }

  // The burst pause: a new rating on an item already paused, or the one that starts a pause.
  const isNewRating = !live;
  let burstPaused = item?.burst_paused_at != null;
  let burstStarts = false;
  if (isNewRating && !burstPaused) {
    const today = utcDay(ctx.now);
    const { results } = await prepare(ctx.db, itemDayCounts(itemId, today - ctx.config.burstBaselineDays)).all<{
      day: number;
      ratings: number;
    }>();
    const todayRatings = (results.find((row) => row.day === today)?.ratings ?? 0) + 1;
    const earlier = results.filter((row) => row.day < today).reduce((sum, row) => sum + row.ratings, 0);
    burstStarts = isBurst(todayRatings, earlier, ctx.config);
    burstPaused = burstStarts;
  }

  const known =
    commentChanged && ctx.settings.holdMode === "first"
      ? (await prepare(ctx.db, hasPublishedComment(caller.uid)).first()) !== null
      : true;
  const decision = decideStatus({
    comment,
    commentChanged,
    existing,
    wordHit,
    holdMode: ctx.settings.holdMode,
    known,
    attested,
    burstPaused,
  });

  const changed =
    !live || live.rating !== rating || live.narration_rating !== narrationRating || (live.comment ?? null) !== comment;
  const updatedAt = changed ? ctx.now : live!.updated_at;
  // A comment added to a star-only rating is a new comment: it is dated and ordered from now, not from the stars.
  const firstComment = !!live && live.comment === null && comment !== null;
  const earlier = firstComment ? null : (live?.published_at ?? null);
  const publishedAt = decision.status === "published" ? (earlier ?? ctx.now) : earlier;
  const counted = live ? live.counted : burstPaused ? 0 : 1;
  const itemKey = { itemId, itemType: type, parentId };

  const statements: D1PreparedStatement[] = [
    ensureReviewer(ctx.db, caller.uid, ctx.now),
    ctx.db
      .prepare("UPDATE reviewers SET level = ?2, level_updated_at = ?3 WHERE uid = ?1")
      .bind(caller.uid, levelFor(facts.totalSeconds), ctx.now),
  ];
  if (looked) statements.push(upsertItem(ctx.db, { ...itemKey, ...looked }, ctx.now));
  if (burstStarts) {
    statements.push(
      ctx.db
        .prepare("UPDATE items SET burst_paused_at = ?2, updated_at = ?2 WHERE item_id = ?1 AND burst_paused_at IS NULL")
        .bind(itemId, ctx.now)
    );
  }
  statements.push(
    // New text makes the flags on the old text moot: they are dropped, leaving flaggers' counts.
    ctx.db
      .prepare(
        `DELETE FROM flags WHERE item_id = ?1 AND review_uid = ?2 AND EXISTS (SELECT 1 FROM reviews
           WHERE item_id = ?1 AND uid = ?2 AND (comment IS NOT ?3 OR status = 'deleted'))`
      )
      .bind(itemId, caller.uid, comment),
    ctx.db
      .prepare(
        `INSERT INTO reviews (item_id, uid, item_type, parent_id, rating, narration_rating, comment, status,
           hold_reason, removed_reason, listened_seconds, finished, counted, created_at, updated_at, published_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT (item_id, uid) DO UPDATE SET rating = excluded.rating,
           narration_rating = excluded.narration_rating, comment = excluded.comment,
           status = CASE WHEN ${KEPT} THEN reviews.status WHEN ${REEDIT} THEN 'held' ELSE excluded.status END,
           hold_reason = CASE WHEN ${KEPT} THEN reviews.hold_reason WHEN ${REEDIT} THEN 'reedit'
             ELSE excluded.hold_reason END,
           removed_reason = CASE WHEN ${KEPT} THEN reviews.removed_reason ELSE excluded.removed_reason END,
           published_at = CASE WHEN ${KEPT} THEN reviews.published_at
             WHEN ${FIRST_COMMENT} THEN CASE WHEN ${REEDIT} THEN NULL ELSE excluded.published_at END
             WHEN ${REEDIT} THEN reviews.published_at ELSE excluded.published_at END,
           restored_by_admin = CASE WHEN ${KEPT} THEN reviews.restored_by_admin ELSE 0 END,
           flag_count = CASE WHEN ${KEPT} THEN reviews.flag_count ELSE 0 END,
           counted = CASE WHEN reviews.status = 'deleted' THEN excluded.counted ELSE reviews.counted END,
           created_at = CASE WHEN reviews.status = 'deleted' OR ${FIRST_COMMENT} THEN excluded.created_at
             ELSE reviews.created_at END,
           listened_seconds = excluded.listened_seconds, finished = excluded.finished,
           updated_at = excluded.updated_at`
      )
      .bind(
        itemId,
        caller.uid,
        type,
        parentId,
        rating,
        narrationRating,
        comment,
        decision.status,
        decision.holdReason,
        decision.removedReason,
        Math.floor(facts.itemSeconds),
        facts.finished ? 1 : 0,
        counted,
        ctx.now,
        updatedAt,
        publishedAt
      )
  );
  if (isNewRating) {
    statements.push(
      ctx.db
        .prepare(
          `INSERT INTO item_day_counts (item_id, day, ratings) VALUES (?1, ?2, 1)
           ON CONFLICT (item_id, day) DO UPDATE SET ratings = ratings + 1`
        )
        .bind(itemId, utcDay(ctx.now))
    );
  }
  if (commentChanged) statements.push(countDaily(ctx.db, caller.uid, "comment", ctx.now));
  statements.push(recomputeStats(ctx.db, itemKey, ctx.now), prepare(ctx.db, reviewByKey(itemId, caller.uid)), selectStats(ctx.db, itemId));

  // One atomic batch: the review, the reviewer's level and the item's stats.
  const results = await ctx.db.batch(statements);
  const row = (results[results.length - 2].results as ReviewJoinRow[])[0];
  const stats = (results[results.length - 1].results as StatsRow[])[0];
  logEvent("review.written", {
    user: await userTag(caller.uid),
    itemType: type,
    created: isNewRating,
    commentChanged,
    status: row.status,
    holdReason: row.hold_reason,
    burstStarted: burstStarts,
  });
  return { body: { review: ownReviewView(row), stats: statsView(stats, type, ctx.config.minRatingsForAverage) } };
}

/**
 * DELETE /v1/reviews/{itemId}: deletes the caller's review with its votes and flags. A review that
 * was moderated, or is held, hidden or removed, leaves a tombstone (status `deleted`, no text) so
 * that posting again cannot undo moderation; it is never counted or shown.
 */
export async function deleteReview(ctx: Ctx): Promise<Reply> {
  const caller = await requireUser(ctx.request, ctx.env);
  const itemId = decodeSegment(ctx.params[0]);
  const type = readItemType(ctx.url.searchParams.get("type"), "type");
  if (!isValidItemId(type, itemId)) throw new ApiError("invalid_item_id", `Item id does not fit type ${type}.`);
  await checkAccountInForce(caller, ctx.env);
  const existing = await ctx.db
    .prepare("SELECT item_type, parent_id, status FROM reviews WHERE item_id = ?1 AND uid = ?2")
    .bind(itemId, caller.uid)
    .first<{ item_type: ItemType; parent_id: string | null; status: ReviewStatus }>();
  if (!existing || existing.status === "deleted") {
    const stats = await selectStats(ctx.db, itemId).first<StatsRow>();
    return { body: { deleted: false, stats: statsView(stats, type, ctx.config.minRatingsForAverage) } };
  }
  const key = [itemId, caller.uid] as const;
  const results = await ctx.db.batch([
    ctx.db.prepare("DELETE FROM votes WHERE item_id = ?1 AND review_uid = ?2").bind(...key),
    ctx.db.prepare("DELETE FROM flags WHERE item_id = ?1 AND review_uid = ?2").bind(...key),
    // Which of the two applies is decided on the row as it is now, not as read above.
    ctx.db
      .prepare(
        `UPDATE reviews SET status = 'deleted', comment = NULL, narration_rating = NULL, hold_reason = NULL,
           removed_reason = NULL, helpful_count = 0, flag_count = 0, restored_by_admin = 0, published_at = NULL,
           updated_at = ?3
         WHERE item_id = ?1 AND uid = ?2 AND (moderated = 1 OR status IN ('held', 'hidden', 'removed'))`
      )
      .bind(...key, ctx.now),
    ctx.db
      .prepare("DELETE FROM reviews WHERE item_id = ?1 AND uid = ?2 AND moderated = 0 AND status = 'published'")
      .bind(...key),
    recomputeStats(ctx.db, { itemId, itemType: existing.item_type, parentId: existing.parent_id }, ctx.now),
    selectStats(ctx.db, itemId),
  ]);
  const tombstone = (results[2].meta?.changes ?? 0) > 0;
  logEvent("review.deleted", { user: await userTag(caller.uid), itemType: existing.item_type, tombstone });
  const stats = (results[results.length - 1].results as StatsRow[])[0];
  return { body: { deleted: true, stats: statsView(stats, existing.item_type, ctx.config.minRatingsForAverage) } };
}
