import { checkAccountInForce, requireUser } from "../auth";
import { Ctx, Reply } from "../context";
import { checkDailyLimit, countDaily } from "../db/limits";
import { ensureReviewer, itemById, reviewerByPublicId, reviewerByUid } from "../db/reviewers";
import { ReviewerRow } from "../db/rows";
import { recomputeFlagCount, recomputeHelpful, recomputeStats } from "../db/stats";
import { requireTotalGate, reviewsOff } from "../gate";
import { ApiError, readJsonObject } from "../http";
import { decodeSegment, ItemType } from "../ids";
import { logEvent, userTag } from "../log";
import { readUserFacts } from "../upstream/firestoreReads";

export const FLAG_REASONS = ["abuse", "spam", "off_topic", "personal_info", "other"] as const;

interface Target {
  reviewer: ReviewerRow;
  itemType: ItemType;
  parentId: string | null;
}

/** reviews_off_for_item when the item, its podcast or its book category is off. */
async function refuseWhenReviewsOff(ctx: Ctx, itemId: string, target: Target): Promise<void> {
  const [item, parent] = await Promise.all([
    itemById(ctx.db, itemId),
    target.parentId ? itemById(ctx.db, target.parentId) : Promise.resolve(null),
  ]);
  if (reviewsOff(item, parent, ctx.settings)) throw new ApiError("reviews_off_for_item", "Reviews are off for this item.");
}

/** The published comment of [reviewerId] on [itemId], or not_found. */
async function findTarget(ctx: Ctx, itemId: string, reviewerId: string): Promise<Target> {
  const reviewer = await reviewerByPublicId(ctx.db, reviewerId);
  const review = reviewer
    ? await ctx.db
        .prepare(
          `SELECT item_type, parent_id FROM reviews
           WHERE item_id = ?1 AND uid = ?2 AND status = 'published' AND comment IS NOT NULL`
        )
        .bind(itemId, reviewer.uid)
        .first<{ item_type: ItemType; parent_id: string | null }>()
    : null;
  if (!reviewer || !review || reviewer.banned === 1) throw new ApiError("not_found", "No published comment there.");
  return { reviewer, itemType: review.item_type, parentId: review.parent_id };
}

/** PUT and DELETE /v1/votes/{itemId}/{reviewerId}: one helpful vote; idempotent. */
export async function putOrDeleteVote(ctx: Ctx): Promise<Reply> {
  const adding = ctx.request.method === "PUT";
  if (adding && !ctx.settings.postingEnabled) throw new ApiError("posting_off", "Posting is switched off.");
  if (adding && !ctx.settings.readingEnabled) throw new ApiError("reading_off", "Reading is switched off.");
  const caller = await requireUser(ctx.request, ctx.env);
  const itemId = decodeSegment(ctx.params[0]);
  const reviewerId = ctx.params[1];
  await checkAccountInForce(caller, ctx.env);

  if (!adding) {
    const reviewer = await reviewerByPublicId(ctx.db, reviewerId);
    if (!reviewer) return { body: { itemId, reviewerId, voted: false, helpfulCount: 0 } };
    const results = await ctx.db.batch([
      ctx.db
        .prepare("DELETE FROM votes WHERE item_id = ?1 AND review_uid = ?2 AND voter_uid = ?3")
        .bind(itemId, reviewer.uid, caller.uid),
      recomputeHelpful(ctx.db, itemId, reviewer.uid),
      ctx.db.prepare("SELECT helpful_count FROM reviews WHERE item_id = ?1 AND uid = ?2").bind(itemId, reviewer.uid),
    ]);
    const row = (results[2].results as { helpful_count: number }[])[0];
    logEvent("vote.removed", { user: await userTag(caller.uid) });
    return { body: { itemId, reviewerId, voted: false, helpfulCount: row?.helpful_count ?? 0 } };
  }

  const voter = await reviewerByUid(ctx.db, caller.uid);
  if (voter?.banned === 1) throw new ApiError("banned", "This reviewer is banned.");
  const target = await findTarget(ctx, itemId, reviewerId);
  if (target.reviewer.uid === caller.uid) throw new ApiError("own_review", "Cannot vote on one's own comment.");
  await refuseWhenReviewsOff(ctx, itemId, target);
  requireTotalGate(await readUserFacts(ctx.env, caller.uid, ctx.now), ctx.config);

  const already = await ctx.db
    .prepare("SELECT 1 FROM votes WHERE item_id = ?1 AND review_uid = ?2 AND voter_uid = ?3")
    .bind(itemId, target.reviewer.uid, caller.uid)
    .first();
  if (!already) await checkDailyLimit(ctx.db, caller.uid, "vote", ctx.config.dailyVotes, ctx.now);
  const statements = [
    ctx.db
      .prepare("INSERT OR IGNORE INTO votes (item_id, review_uid, voter_uid, created_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(itemId, target.reviewer.uid, caller.uid, ctx.now),
    recomputeHelpful(ctx.db, itemId, target.reviewer.uid),
  ];
  if (!already) statements.push(countDaily(ctx.db, caller.uid, "vote", ctx.now));
  statements.push(
    ctx.db.prepare("SELECT helpful_count FROM reviews WHERE item_id = ?1 AND uid = ?2").bind(itemId, target.reviewer.uid)
  );
  const results = await ctx.db.batch(statements);
  const row = (results[results.length - 1].results as { helpful_count: number }[])[0];
  logEvent("vote.added", { user: await userTag(caller.uid), repeat: Boolean(already) });
  return { body: { itemId, reviewerId, voted: true, helpfulCount: row.helpful_count } };
}

/** POST /v1/flags: one flag per user per comment; enough counted flags hide the comment. */
export async function postFlag(ctx: Ctx): Promise<Reply> {
  if (!ctx.settings.postingEnabled) throw new ApiError("posting_off", "Posting is switched off.");
  if (!ctx.settings.readingEnabled) throw new ApiError("reading_off", "Reading is switched off.");
  const caller = await requireUser(ctx.request, ctx.env);
  const body = await readJsonObject(ctx.request);
  for (const field of ["itemId", "reviewerId"] as const) {
    if (typeof body[field] !== "string" || body[field] === "") {
      throw new ApiError("invalid_request", `${field} is required.`, { field });
    }
  }
  if (!(FLAG_REASONS as readonly unknown[]).includes(body.reason)) {
    throw new ApiError("invalid_request", `reason must be one of ${FLAG_REASONS.join(", ")}.`, { field: "reason" });
  }
  const itemId = body.itemId as string;
  await checkAccountInForce(caller, ctx.env);
  const flagger = await reviewerByUid(ctx.db, caller.uid);
  if (flagger?.banned === 1) throw new ApiError("banned", "This reviewer is banned.");
  const target = await findTarget(ctx, itemId, body.reviewerId as string);
  if (target.reviewer.uid === caller.uid) throw new ApiError("own_review", "Cannot flag one's own comment.");
  await refuseWhenReviewsOff(ctx, itemId, target);
  requireTotalGate(await readUserFacts(ctx.env, caller.uid, ctx.now), ctx.config);

  const already = await ctx.db
    .prepare("SELECT 1 FROM flags WHERE item_id = ?1 AND review_uid = ?2 AND flagger_uid = ?3")
    .bind(itemId, target.reviewer.uid, caller.uid)
    .first();
  if (already) return { body: { flagged: true } };
  await checkDailyLimit(ctx.db, caller.uid, "flag", ctx.config.dailyFlags, ctx.now);
  const counted = (flagger?.rejected_flags ?? 0) < ctx.config.rejectedFlagsLimit ? 1 : 0;
  await ctx.db.batch([
    // The flagger's row holds their rejected-flag count.
    ensureReviewer(ctx.db, caller.uid, ctx.now),
    ctx.db
      .prepare(
        `INSERT OR IGNORE INTO flags (item_id, review_uid, flagger_uid, reason, counted, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
      )
      .bind(itemId, target.reviewer.uid, caller.uid, body.reason as string, counted, ctx.now),
    recomputeFlagCount(ctx.db, itemId, target.reviewer.uid),
    ctx.db
      .prepare(
        `UPDATE reviews SET status = 'hidden', hold_reason = 'flags', moderated = 1, updated_at = ?3
         WHERE item_id = ?1 AND uid = ?2 AND status = 'published' AND restored_by_admin = 0 AND flag_count >= ?4`
      )
      .bind(itemId, target.reviewer.uid, ctx.now, ctx.config.flagHideCount),
    countDaily(ctx.db, caller.uid, "flag", ctx.now),
    recomputeStats(ctx.db, { itemId, itemType: target.itemType, parentId: target.parentId }, ctx.now),
  ]);
  logEvent("flag.added", { user: await userTag(caller.uid), counted: counted === 1, reason: body.reason });
  return { body: { flagged: true } };
}
